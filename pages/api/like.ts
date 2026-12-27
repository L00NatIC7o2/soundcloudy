import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import {
  getRequestSoundCloudAuthContext,
  getStoredSoundCloudSession,
  refreshSoundCloudAuth,
} from "../../src/server/auth/soundcloud";
import { invalidatePersonalDataCache } from "../../apps/backend/src/server/cache/personalData";
import {
  getSoundCloudV2Headers,
  getSoundCloudV2Params,
  resolveSoundCloudV2Credentials,
} from "../../src/server/soundcloud/v2Client";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { trackId, like } = req.body;
  let auth = await getRequestSoundCloudAuthContext(req, res);

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
  }

  if (!auth) {
    console.warn("/api/like called without token cookie");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const sessionState = await getStoredSoundCloudSession(req, res);
  const currentUserId =
    sessionState?.session?.userId || sessionState?.tokens?.userId;

  if (!trackId) {
    return res.status(400).json({ error: "Missing trackId" });
  }
  if (!currentUserId) {
    return res.status(401).json({ error: "Missing SoundCloud user ID" });
  }

  const creds = await resolveSoundCloudV2Credentials(req, res);

  const sendLikeRequest = async (activeAuth: typeof auth) => {
    if (!activeAuth) {
      throw new Error("Missing auth context");
    }

    const endpoint = `https://api-v2.soundcloud.com/users/${encodeURIComponent(
      String(currentUserId),
    )}/track_likes/${encodeURIComponent(String(trackId))}`;
    const config = {
      params: getSoundCloudV2Params(creds),
      headers: getSoundCloudV2Headers(activeAuth.rawToken, creds),
      timeout: 8000,
    };

    if (like) {
      return axios.put(endpoint, null, config);
    }

    return axios.delete(endpoint, config);
  };

  try {
    await sendLikeRequest(auth);
    if (currentUserId) invalidatePersonalDataCache(currentUserId);
    return res.json({ success: true });
  } catch (error: any) {
    if (error?.response?.status === 401) {
      const refreshedAuth = await refreshSoundCloudAuth(req, res, {
        force: true,
        clearOnFailure: false,
      });

      if (refreshedAuth) {
        try {
          await sendLikeRequest(refreshedAuth);
          if (currentUserId) invalidatePersonalDataCache(currentUserId);
          return res.json({ success: true });
        } catch (retryError: any) {
          error = retryError;
        }
      }
    }

    console.error(
      "Like error:",
      error?.response?.status,
      error?.response?.data,
      error.message,
    );

    let errorMsg = "Failed to update like";
    if (error?.response?.status === 401) errorMsg = "Not authenticated";
    if (error?.response?.status === 403) errorMsg = "Track not playable or forbidden";
    return res.status(error?.response?.status || 500).json({ error: errorMsg });
  }
}
