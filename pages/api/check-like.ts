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

const fetchLikeState = async (
  trackId: string,
  auth: SoundCloudAuthContext,
  currentUserId: number,
  creds: SoundCloudV2Credentials,
) => {
  const trackIdNum = parseInt(trackId, 10);
  const headers = getSoundCloudV2Headers(auth.rawToken, creds);

  try {
    const idsResp = await axios.get("https://api-v2.soundcloud.com/me/track_likes/ids", {
      headers,
      params: getSoundCloudV2Params(creds, { limit: 5000 }),
      timeout: 5000,
    });
    const ids = Array.isArray(idsResp.data?.collection) ? idsResp.data.collection : [];
    if (ids.length > 0) {
      return ids.some((id: any) => Number(id) === trackIdNum);
    }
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

  const data = response.data;
  const collection = Array.isArray(data)
    ? data
    : Array.isArray(data?.collection)
      ? data.collection
      : [];

  return collection.some((item: any) => {
    const id = item?.track?.id ?? item?.id;
    return Number(id) === trackIdNum;
  });
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { trackId } = req.query;
  let auth = await getRequestSoundCloudAuthContext(req, res);
  let sessionState = await getStoredSoundCloudSession(req, res);

  if (!trackId || typeof trackId !== "string") {
    res.setHeader("Cache-Control", "no-store");
    return res.status(400).json({ error: "Missing trackId" });
  }

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
    if (auth && !sessionState) {
      sessionState = await getStoredSoundCloudSession(req, res);
    }
  }

  if (!auth) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const currentUserId = Number(
    sessionState?.session?.userId || sessionState?.tokens?.userId || 0,
  );

  if (!currentUserId) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const creds = await resolveSoundCloudV2Credentials(req, res);

  try {
    const isLiked = await fetchLikeState(trackId, auth, currentUserId, creds);
    return res.json({ isLiked });
  } catch (error: any) {
    if ([401, 403].includes(error.response?.status)) {
      try {
        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
        });
        if (refreshedAuth) {
          const isLiked = await fetchLikeState(
            trackId,
            refreshedAuth,
            currentUserId,
            creds,
          );
          return res.json({ isLiked });
        }
      } catch (refreshError: any) {
        console.error(
          "Check like refresh error:",
          refreshError.response?.data || refreshError.message,
        );
      }
      res.setHeader("Cache-Control", "no-store");
      console.error("Check like error:", error.message);
      return res.status(200).json({
        isLiked: false,
        forbidden: error.response?.status === 403,
        transientAuthError: error.response?.status === 401,
      });
    }

    res.setHeader("Cache-Control", "no-store");
    console.error("Check like error:", error.message);
    return res.json({ isLiked: false });
  }
}
