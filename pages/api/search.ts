import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import { fetchMixedSelectionsAlbums } from "../../src/server/soundcloud/mixedSelectionsAlbums";
import { requireSoundCloudAccessToken } from "../../src/server/auth/soundcloud";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { q, nextHref, limit, suggest } = req.query;
  const token = await requireSoundCloudAccessToken(req, res);

  if (!q && !nextHref) {
    return res.status(400).json({
      collection: [],
      hasMore: false,
      nextHref: null,
      artists: [],
      albums: [],
      playlists: [],
    });
  }

  if (!token) {
    return res.status(401).json({
      error: "Not authenticated",
      collection: [],
      hasMore: false,
      nextHref: null,
      artists: [],
      albums: [],
      playlists: [],
    });
  }

  try {
    console.log("Ã°Å¸â€Â Searching:", q, "using nextHref:", !!nextHref);

    const isSuggest =
      suggest === "1" ||
      suggest === "true" ||
      suggest === "yes" ||
      suggest === "on";
    const requestedLimit = Number(limit);
    const trackLimit = Math.min(
      Number.isFinite(requestedLimit)
        ? Math.max(1, requestedLimit)
        : isSuggest
          ? 8
          : 200,
      200,
    );
    const sectionLimit = isSuggest ? Math.min(trackLimit, 10) : 50;

    let collection = [];
    let responseNextHref = null;
    let artists: any[] = [];
    let albums: any[] = [];
    let playlists: any[] = [];

    if (nextHref && typeof nextHref === "string") {
      console.log("Ã°Å¸â€œÂ Following next_href pagination...");
      const response = await axios.get(nextHref, {
        headers: {
          Authorization: `OAuth ${token}`,
        },
        timeout: 10000,
      });

      collection = Array.isArray(response.data)
        ? response.data
        : response.data?.collection || [];
      responseNextHref = response.data?.next_href || null;
    } else {
      console.log("Ã°Å¸â€Â Starting new search for:", q);

      const [trackResult, userResult, playlistResult] = await Promise.allSettled(
        [
          axios.get("https://api.soundcloud.com/tracks", {
            headers: {
              Authorization: `OAuth ${token}`,
            },
            params: {
              q,
              limit: trackLimit,
              linked_partitioning: 1,
              access: "playable,preview,blocked",
            },
            timeout: 10000,
          }),
          axios.get("https://api.soundcloud.com/users", {
            headers: {
              Authorization: `OAuth ${token}`,
            },
            params: {
              q,
              limit: sectionLimit,
            },
            timeout: 10000,
          }),
          axios.get("https://api.soundcloud.com/playlists", {
            headers: {
              Authorization: `OAuth ${token}`,
            },
            params: {
              q,
              limit: sectionLimit,
              linked_partitioning: 1,
            },
            timeout: 10000,
          }),
        ],
      );

      const trackResponse =
        trackResult.status === "fulfilled" ? trackResult.value : null;
      const userResponse =
        userResult.status === "fulfilled" ? userResult.value : null;
      const playlistResponse =
        playlistResult.status === "fulfilled" ? playlistResult.value : null;

      collection = trackResponse
        ? Array.isArray(trackResponse.data)
          ? trackResponse.data
          : trackResponse.data?.collection || []
        : [];
      responseNextHref = trackResponse?.data?.next_href || null;

      if (collection.length === 0 && trackResult.status === "rejected") {
        try {
          const fallbackClientId =
            process.env.SOUNDCLOUD_V2_CLIENT_ID ||
            process.env.SOUNDCLOUD_CLIENT_ID ||
            "";
          if (fallbackClientId) {
            const v2Search = await axios.get(
              "https://api-v2.soundcloud.com/search/tracks",
              {
                headers: {
                  Authorization: `OAuth ${token}`,
                  "X-Client-Id": fallbackClientId,
                  Origin: "https://soundcloud.com",
                  Referer: "https://soundcloud.com/",
                },
                params: {
                  q,
                  limit: trackLimit,
                  client_id: fallbackClientId,
                },
                timeout: 10000,
              },
            );
            collection = Array.isArray(v2Search.data?.collection)
              ? v2Search.data.collection
              : [];
            responseNextHref = v2Search.data?.next_href || null;
          }
        } catch {
          // Keep empty collection if v2 fallback also fails
        }
      }

      const userCollection = userResponse
        ? Array.isArray(userResponse.data)
          ? userResponse.data
          : userResponse.data?.collection || []
        : [];
      artists = [...userCollection].sort(
        (a: any, b: any) => (b.followers_count || 0) - (a.followers_count || 0),
      );

      const setCollection = playlistResponse
        ? Array.isArray(playlistResponse.data)
          ? playlistResponse.data
          : playlistResponse.data?.collection || []
        : [];
      const sortedSets = [...setCollection].sort((a: any, b: any) => {
        const aScore =
          (a.likes_count || a.favoritings_count || 0) * 10 +
          (a.playback_count || 0);
        const bScore =
          (b.likes_count || b.favoritings_count || 0) * 10 +
          (b.playback_count || 0);
        return bScore - aScore;
      });

      const isAlbumSet = (set: any) =>
        Boolean(
          set?.is_album ||
          set?.kind === "album" ||
          set?.release_title ||
          ["album", "ep", "single", "compilation"].includes(
            String(set?.set_type || set?.release_type || "").toLowerCase(),
          ),
        );
      albums = sortedSets.filter((set: any) => isAlbumSet(set));
      playlists = sortedSets.filter((set: any) => !isAlbumSet(set));
      try {
        const qRaw = Array.isArray(req.query.q) ? req.query.q[0] : req.query.q;
        const qLower = String(qRaw || "").toLowerCase();
        const msAlbums = token ? await fetchMixedSelectionsAlbums(req, res, token) : [];
        const matched = msAlbums.filter((item: any) => {
          const title = String(item?.title || "").toLowerCase();
          const artist = String(item?.user?.username || "").toLowerCase();
          return title.includes(qLower) || artist.includes(qLower);
        });
        const seenAlbumIds = new Set(albums.map((a: any) => String(a?.id)));
        for (const m of matched) {
          const key = String(m?.id);
          if (!seenAlbumIds.has(key)) {
            seenAlbumIds.add(key);
            albums.push(m);
          }
        }
      } catch (err: any) {
        console.warn("[search] mixed-selections albums merge failed:", err?.response?.status || err?.message || err);
      }
    }

    console.log(
      "Ã¢Å“â€¦ Results:",
      collection.length,
      "hasMore:",
      !!responseNextHref,
    );
    if (collection.length > 1 && q) {
      const scoreByRecencyLikes = (track: any, query: string) => {
        const createdAt = track.created_at ? Date.parse(track.created_at) : 0;
        const ageMs = createdAt > 0 ? Date.now() - createdAt : 0;

        // Primary: newest first
        let baseScore = -ageMs;

        // Boost if artist name matches query
        const artistName = (track.user?.username || "").toLowerCase();
        const queryLower = query.toLowerCase();
        if (
          artistName.includes(queryLower) ||
          queryLower.includes(artistName)
        ) {
          baseScore += 1e15;
        }

        // Secondary: likes as tiebreaker
        const likes =
          Number(track.favoritings_count ?? track.likes_count ?? 0) || 0;
        baseScore += likes;

        return baseScore;
      };

      collection = [...collection].sort(
        (a: any, b: any) =>
          scoreByRecencyLikes(b, q as string) -
          scoreByRecencyLikes(a, q as string),
      );
    }

    return res.json({
      collection,
      hasMore: !!responseNextHref,
      nextHref: responseNextHref,
      artists,
      albums,
      playlists,
    });
  } catch (error: any) {
    console.error(
      "Search error:",
      error.response?.status,
      error.response?.data || error.message,
    );

    if (error.response?.status === 401) {
      return res.status(401).json({
        error: "Not authenticated",
        collection: [],
        hasMore: false,
        nextHref: null,
        artists: [],
        albums: [],
        playlists: [],
      });
    }

    return res.status(error.response?.status || 500).json({
      collection: [],
      hasMore: false,
      nextHref: null,
      artists: [],
      albums: [],
      playlists: [],
    });
  }
}

