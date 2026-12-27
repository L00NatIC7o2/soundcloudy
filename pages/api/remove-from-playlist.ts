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
  tracks: any[],
  auth: SoundCloudAuthContext,
  creds: SoundCloudV2Credentials,
) => {
  return await axios.put(
    `https://api-v2.soundcloud.com/playlists/${playlistId}`,
    {
      playlist: {
        tracks: tracks.map((track: any) => Number(track.id)),
      },
    },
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

  if (!playlistId || !trackId) {
    return res.status(400).json({ error: "Missing playlistId or trackId" });
  }

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
  }

  if (!auth) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  const sessionState = await getStoredSoundCloudSession(req, res);
  const currentUserId =
    sessionState?.session?.userId || sessionState?.tokens?.userId;

  const creds = await resolveSoundCloudV2Credentials(req, res);

  try {
    let playlistResponse;
    try {
      playlistResponse = await fetchPlaylist(playlistId, auth, creds);
    } catch (error: any) {
      if (error.response?.status === 401) {
        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
        });
        if (!refreshedAuth) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        auth = refreshedAuth;
        playlistResponse = await fetchPlaylist(playlistId, refreshedAuth, creds);
      } else {
        throw error;
      }
    }

    const tracks = Array.isArray(playlistResponse.data?.tracks)
      ? playlistResponse.data.tracks
      : [];
    const filteredTracks = tracks.filter(
      (track: any) => Number(track?.id) !== Number(trackId),
    );

    await updatePlaylist(playlistId, filteredTracks, auth, creds);

    if (currentUserId) invalidatePersonalDataCache(currentUserId);
    res.json({ success: true });
  } catch (error: any) {
    res.status(error.response?.status || 500).json({
      error: error.response?.data?.message || error.message,
    });
  }
}
