import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import {
  getRequestSoundCloudAuthContext,
  getStoredSoundCloudSession,
  refreshSoundCloudAuth,
  type SoundCloudAuthContext,
} from "../../src/server/auth/soundcloud";
import {
  getPersonalDataCache,
  setPersonalDataCache,
} from "../../apps/backend/src/server/cache/personalData";
import {
  getSoundCloudV2Headers,
  getSoundCloudV2Params,
  resolveSoundCloudV2Credentials,
  type SoundCloudV2Credentials,
} from "../../src/server/soundcloud/v2Client";

const PERSONAL_CACHE_TTL_MS = 2 * 60 * 1000;

const fetchLikesResponse = async (
  endpoint: string,
  auth: SoundCloudAuthContext,
  creds: SoundCloudV2Credentials,
  params?: Record<string, unknown>,
) => {
  return await axios.get(endpoint, {
    headers: getSoundCloudV2Headers(auth.rawToken, creds),
    params: {
      ...getSoundCloudV2Params(creds),
      ...(params || {}),
    },
    timeout: 10000,
  });
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { nextHref, limit = "50" } = req.query;
  let auth = await getRequestSoundCloudAuthContext(req, res);
  let sessionState = await getStoredSoundCloudSession(req, res);

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
    if (auth && !sessionState) {
      sessionState = await getStoredSoundCloudSession(req, res);
    }
  }

  if (!auth) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Not authenticated", likes: [] });
  }

  const currentUserId = Number(
    sessionState?.session?.userId || sessionState?.tokens?.userId || 0,
  );

  if (!currentUserId) {
    console.warn("Likes route missing userId, falling back to /me likes");
  }

  const limitNum = Math.min(parseInt(limit as string) || 50, 50);
  const cachePage =
    typeof nextHref === "string" && nextHref.length > 0
      ? nextHref
      : `first:${limitNum}`;
  const cachedLikes = currentUserId
    ? getPersonalDataCache<{
        likes: any[];
        hasMore: boolean;
        nextHref: string | null;
      }>(currentUserId, `likes:${cachePage}`)
    : undefined;
  if (cachedLikes) {
    return res.json(cachedLikes);
  }

  const creds = await resolveSoundCloudV2Credentials(req, res);

  try {
    const endpoint =
      typeof nextHref === "string" && nextHref.length > 0
        ? nextHref
        : currentUserId
          ? `https://api-v2.soundcloud.com/users/${currentUserId}/track_likes`
          : "https://api-v2.soundcloud.com/me/track_likes";
    const endpointParams =
      typeof nextHref === "string" && nextHref.length > 0
        ? undefined
        : {
            limit: limitNum,
            linked_partitioning: 1,
          };

    let response;
    try {
      response = await fetchLikesResponse(
        endpoint,
        auth,
        creds,
        endpointParams,
      );
    } catch (error: any) {
      const status = error.response?.status;
      if (status === 401 || status === 403) {
        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
          clearOnFailure: false,
        });
        if (!refreshedAuth) {
          res.setHeader("Cache-Control", "no-store");
          return res.status(200).json({
            likes: [],
            hasMore: false,
            nextHref: null,
            transientAuthError: status === 401,
            forbidden: status === 403,
          });
        }

        auth = refreshedAuth;
        const retryEndpoint =
          typeof nextHref === "string" && nextHref.length > 0
            ? endpoint
            : currentUserId
              ? endpoint
              : "https://api-v2.soundcloud.com/me/track_likes";
        try {
          response = await fetchLikesResponse(
            retryEndpoint,
            refreshedAuth,
            creds,
            endpointParams,
          );
        } catch (retryError: any) {
          const retryStatus = retryError.response?.status;
          if (retryStatus === 401 || retryStatus === 403) {
            res.setHeader("Cache-Control", "no-store");
            return res.status(200).json({
              likes: [],
              hasMore: false,
              nextHref: null,
              transientAuthError: retryStatus === 401,
              forbidden: retryStatus === 403,
            });
          }

          throw retryError;
        }
      } else if (typeof nextHref !== "string" && [404, 405].includes(status)) {
        response = await fetchLikesResponse(
          "https://api-v2.soundcloud.com/me/track_likes",
          auth,
          creds,
          {
            limit: limitNum,
            linked_partitioning: 1,
          },
        );
      } else {
        throw error;
      }
    }

    const rawLikes = Array.isArray(response.data)
      ? response.data
      : response.data?.collection || [];
    const likes = rawLikes
      .map((item: any) => item?.track || item)
      .filter((item: any) => item && item.id)
      .map((track: any) => ({
        ...track,
        isLiked: true,
      }));

    const next =
      typeof response.data?.next_href === "string" && response.data.next_href
        ? response.data.next_href
        : null;

    const result = { likes, hasMore: Boolean(next), nextHref: next };
    if (currentUserId) {
      setPersonalDataCache(
        currentUserId,
        `likes:${cachePage}`,
        result,
        PERSONAL_CACHE_TTL_MS,
      );
    }
    res.json(result);
  } catch (error: any) {
    console.error(
      "Likes error:",
      error.response?.status,
      "clientId:",
      creds.clientId,
      error.response?.data || error.message,
    );

    res.setHeader("Cache-Control", "no-store");
    if (error.response?.status === 401 || error.response?.status === 403) {
      return res.status(200).json({
        likes: [],
        hasMore: false,
        nextHref: null,
        transientAuthError: error.response?.status === 401,
        forbidden: error.response?.status === 403,
      });
    }

    res.status(error.response?.status || 500).json({ likes: [] });
  }
}
