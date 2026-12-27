import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import {
  getRequestSoundCloudAuthContext,
  getStoredSoundCloudSession,
  refreshSoundCloudAuth,
  type SoundCloudAuthContext,
} from "../../src/server/auth/soundcloud";
import {
  getSoundCloudV2Headers,
  getSoundCloudV2Params,
  resolveSoundCloudV2Credentials,
  type SoundCloudV2Credentials,
} from "../../src/server/soundcloud/v2Client";

type LikeStateCache = Map<string, { isLiked: boolean; expiresAt: number }>;

const CACHE_TTL_MS = 15_000;
const likeStateCache = new Map<string, LikeStateCache>();

async function fetchLikedIdsSet(
  auth: SoundCloudAuthContext,
  currentUserId: number,
  creds: SoundCloudV2Credentials,
): Promise<Set<number>> {
  const headers = getSoundCloudV2Headers(auth.rawToken, creds);
  const likedTrackIds = new Set<number>();

  try {
    const idsResp = await axios.get(
      "https://api-v2.soundcloud.com/me/track_likes/ids",
      {
        headers,
        params: getSoundCloudV2Params(creds, { limit: 5000 }),
        timeout: 5000,
      },
    );
    const ids = Array.isArray(idsResp.data?.collection)
      ? idsResp.data.collection
      : [];
    for (const rawId of ids) {
      const id = Number(rawId);
      if (Number.isSafeInteger(id) && id > 0) likedTrackIds.add(id);
    }
    if (likedTrackIds.size > 0) return likedTrackIds;
  } catch {
    // Fall back to user track_likes collection below.
  }

  const response = await axios.get(
    `https://api-v2.soundcloud.com/users/${currentUserId}/track_likes`,
    {
      headers,
      params: getSoundCloudV2Params(creds, { limit: 200 }),
      timeout: 5000,
    },
  );
  const collection = Array.isArray(response.data)
    ? response.data
    : Array.isArray(response.data?.collection)
      ? response.data.collection
      : [];
  for (const item of collection) {
    const id = Number(item?.track?.id ?? item?.id);
    if (Number.isSafeInteger(id) && id > 0) likedTrackIds.add(id);
  }
  return likedTrackIds;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const rawTrackIds =
    typeof req.query.trackIds === "string" ? req.query.trackIds : "";
  const trackIds = Array.from(
    new Set(
      rawTrackIds
        .split(",")
        .map((value) => Number(value.trim()))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ).slice(0, 50);

  if (!trackIds.length) {
    return res.status(400).json({ error: "Missing trackIds", likes: {} });
  }

  let auth = await getRequestSoundCloudAuthContext(req, res);
  let sessionState = await getStoredSoundCloudSession(req, res);
  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
    if (auth && !sessionState) {
      sessionState = await getStoredSoundCloudSession(req, res);
    }
  }

  const currentUserId = Number(
    sessionState?.session?.userId || sessionState?.tokens?.userId || 0,
  );

  if (!auth || !currentUserId) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Not authenticated", likes: {} });
  }

  const cacheKey = auth.rawToken.slice(0, 24);
  let userCache = likeStateCache.get(cacheKey);
  if (!userCache) {
    userCache = new Map();
    likeStateCache.set(cacheKey, userCache);
  }

  const now = Date.now();
  const likes: Record<number, boolean> = {};
  const uncachedTrackIds: number[] = [];

  for (const [trackId, cached] of userCache) {
    if (cached.expiresAt <= now) userCache.delete(trackId);
  }

  for (const trackId of trackIds) {
    const cached = userCache.get(String(trackId));
    if (cached && cached.expiresAt > now) {
      likes[trackId] = cached.isLiked;
    } else {
      userCache.delete(String(trackId));
      uncachedTrackIds.push(trackId);
    }
  }

  if (!uncachedTrackIds.length) {
    return res.json({ likes });
  }

  const creds = await resolveSoundCloudV2Credentials(req, res);

  try {
    let likedTrackIds: Set<number>;
    try {
      likedTrackIds = await fetchLikedIdsSet(auth, currentUserId, creds);
    } catch (error: any) {
      const status = error?.response?.status;
      if (status === 401 || status === 403) {
        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
          clearOnFailure: false,
        });
        if (!refreshedAuth) throw error;
        auth = refreshedAuth;
        likedTrackIds = await fetchLikedIdsSet(
          refreshedAuth,
          currentUserId,
          creds,
        );
      } else {
        throw error;
      }
    }

    const expiresAt = Date.now() + CACHE_TTL_MS;
    for (const trackId of uncachedTrackIds) {
      const isLiked = likedTrackIds.has(trackId);
      likes[trackId] = isLiked;
      userCache.set(String(trackId), { isLiked, expiresAt });
    }

    return res.json({ likes });
  } catch (error: any) {
    const status = error?.response?.status;
    console.error(
      "Batch check likes error:",
      status,
      "clientId:",
      creds.clientId,
      error?.response?.data || error?.message,
    );

    res.setHeader("Cache-Control", "no-store");
    if (status === 429) {
      const retryAfter = error.response.headers?.["retry-after"];
      if (retryAfter) res.setHeader("Retry-After", retryAfter);
      return res.status(429).json({ error: "Rate limited", likes: {} });
    }

    if (status === 403) {
      return res.status(200).json({
        likes: {},
        forbidden: true,
        error: error?.response?.data?.message || "Forbidden",
      });
    }

    return res.status(status || 500).json({
      error: error?.response?.data?.message || "Failed to check track likes",
      likes: {},
    });
  }
}
