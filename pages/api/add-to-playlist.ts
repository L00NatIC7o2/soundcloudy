import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import {
  getRequestSoundCloudAuthContext,
  getStoredSoundCloudSession,
  refreshSoundCloudAuth,
  type SoundCloudAuthContext,
} from "../../src/server/auth/soundcloud";
import { invalidatePersonalDataCache } from "../../apps/backend/src/server/cache/personalData";
import {
  getSoundCloudV2Headers,
  getSoundCloudV2Params,
  resolveSoundCloudV2Credentials,
  type SoundCloudV2Credentials,
} from "../../src/server/soundcloud/v2Client";

const fetchPlaylist = async (
  playlistId: string | number,
  auth: SoundCloudAuthContext,
  creds: SoundCloudV2Credentials,
) => {
  return await axios.get(`https://api-v2.soundcloud.com/playlists/${playlistId}`, {
    headers: getSoundCloudV2Headers(auth.rawToken, creds),
    params: getSoundCloudV2Params(creds, { representation: "full" }),
    timeout: 10000,
  });
};

const updatePlaylist = async (
  playlistId: string | number,
  payload: any,
  auth: SoundCloudAuthContext,
  creds: SoundCloudV2Credentials,
) => {
  return await axios.put(
    `https://api-v2.soundcloud.com/playlists/${playlistId}`,
    payload,
    {
      headers: {
        ...getSoundCloudV2Headers(auth.rawToken, creds),
        "Content-Type": "application/json",
      },
      params: getSoundCloudV2Params(creds),
      timeout: 10000,
    },
  );
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { playlistId, trackId } = req.body;
  let auth = await getRequestSoundCloudAuthContext(req, res);

  console.log("/api/add-to-playlist called", { playlistId, trackId });

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
  }

  if (!auth) {
    console.warn("add-to-playlist: missing auth token");
    return res.status(401).json({ error: "Not authenticated" });
  }

  const sessionState = await getStoredSoundCloudSession(req, res);
  const currentUserId =
    sessionState?.session?.userId || sessionState?.tokens?.userId;

  const creds = await resolveSoundCloudV2Credentials(req, res);

  try {
    // Step 1: Get existing playlist to preserve existing tracks
    console.log("Fetching existing playlist tracks...");
    let getResp;
    try {
      getResp = await fetchPlaylist(playlistId, auth, creds);
    } catch (error: any) {
      if (error.response?.status === 401) {
        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
        });
        if (!refreshedAuth) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        auth = refreshedAuth;
        getResp = await fetchPlaylist(playlistId, refreshedAuth, creds);
      } else {
        throw error;
      }
    }

    const existingTracks = getResp.data.tracks || [];
    console.log("Existing tracks count:", existingTracks.length);

    // Step 2: Check if track already exists
    if (existingTracks.some((t: any) => Number(t.id) === Number(trackId))) {
      console.log("Track already in playlist");
      return res.status(400).json({ error: "Track already in playlist" });
    }

    // Step 3: Add new track to the list
    const updatedTracks = [
      ...existingTracks.map((t: any) => Number(t.id)),
      Number(trackId),
    ];

    // Step 4: Update playlist with PUT
    console.log("Updating playlist with PUT...");
    const payload = {
      playlist: {
        tracks: updatedTracks,
      },
    };
    console.log("Payload being sent:", JSON.stringify(payload));

    await updatePlaylist(playlistId, payload, auth, creds);

    console.log("add-to-playlist success");
    if (currentUserId) invalidatePersonalDataCache(currentUserId);
    res.json({ success: true });
  } catch (error: any) {
    console.error(
      "add-to-playlist error",
      error.response?.status,
      error.response?.data || error.message,
    );
    const status = error.response?.status || 500;
    const message =
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      "Unknown error";
    res.status(status).json({ error: message });
  }
}
