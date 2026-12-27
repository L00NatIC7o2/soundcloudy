import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import type { TrackLyrics } from "../../src/lib/lyrics";

type LyricsResponse = TrackLyrics | { error: string };

type ProviderFailure = {
  provider: string;
  status?: number;
  message: string;
  retryAfter?: string;
};

const readQueryValue = (
  value: string | string[] | undefined,
): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const normalizeLyrics = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : null;

const providerFailure = (
  provider: string,
  error: unknown,
): ProviderFailure => {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const retryAfter = error.response?.headers?.["retry-after"];
    if (provider === "Better Lyrics" && status === 401) {
      return {
        provider,
        status,
        message:
          "Better Lyrics has no cached match for these track details. Uncached lookups require an API key, which the service is not currently issuing; confirm the album metadata or let Better Lyrics cache the song.",
      };
    }
    return {
      provider,
      status,
      message: status
        ? `${provider} returned HTTP ${status}.`
        : `${provider} could not be reached.`,
      retryAfter: typeof retryAfter === "string" ? retryAfter : undefined,
    };
  }
  return {
    provider,
    message: `${provider} request failed unexpectedly.`,
  };
};

const wait = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const LYRICS_CACHE_TTL_MS = 15 * 60 * 1000;
const LYRICS_CACHE_MAX_ENTRIES = 200;
const serverLyricsCache = new Map<
  string,
  { expiresAt: number; payload: TrackLyrics }
>();

const setServerCache = (key: string, payload: TrackLyrics) => {
  if (!serverLyricsCache.has(key) && serverLyricsCache.size >= LYRICS_CACHE_MAX_ENTRIES) {
    const oldestKey = serverLyricsCache.keys().next().value;
    if (oldestKey) serverLyricsCache.delete(oldestKey);
  }
  serverLyricsCache.set(key, {
    expiresAt: Date.now() + LYRICS_CACHE_TTL_MS,
    payload,
  });
};

const cleanArtistName = (rawArtist: string) =>
  rawArtist
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s+(?:VEVO|Official)$/i, "")
    .trim() || rawArtist;

const cleanTrackTitle = (rawTitle: string, rawArtist: string) => {
  let cleaned = rawTitle
    .replace(/\s*[\(\[](?:feat\.?|ft\.?|featuring|prod\.?|official\s*(?:audio|video|lyric\s*video|visualizer)|explicit|clean|audio|lyrics?)[^\)\]]*[\)\]]/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const escapedArtist = rawArtist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (escapedArtist) {
    cleaned = cleaned.replace(new RegExp(`^${escapedArtist}\\s*[-–—:]\\s*`, "i"), "").trim();
  }
  return cleaned || rawTitle;
};

const splitArtistFromTitle = (rawTitle: string) => {
  const cleaned = cleanTrackTitle(rawTitle, "");
  const match = cleaned.match(/^(.{2,80}?)\s+[-–—]\s+(.{2,200})$/);
  if (!match) return null;
  return {
    artist: cleanArtistName(match[1].trim()),
    title: match[2].trim(),
  };
};

const pickBestLrcMatch = (candidates: any[], duration: number, maxDiffSeconds = 5) =>
  candidates
    .filter((item) => {
      const itemDuration = Number(item?.duration);
      return Number.isFinite(itemDuration) && Math.abs(itemDuration - duration) <= maxDiffSeconds;
    })
    .sort((a, b) => {
      const aSynced = normalizeLyrics(a?.syncedLyrics) ? 0 : 1;
      const bSynced = normalizeLyrics(b?.syncedLyrics) ? 0 : 1;
      if (aSynced !== bSynced) return aSynced - bSynced;
      return Math.abs(Number(a.duration) - duration) - Math.abs(Number(b.duration) - duration);
    })[0] || null;

const searchLrcLib = async (
  params: Record<string, string>,
  duration: number,
  headers: Record<string, string>,
  maxDiffSeconds = 5,
) => {
  const searchResp = await axios.get("https://lrclib.net/api/search", {
    params,
    headers,
    timeout: 8000,
  });
  const candidates = Array.isArray(searchResp.data) ? searchResp.data : [];
  const best = pickBestLrcMatch(candidates, duration, maxDiffSeconds);
  return {
    synced: normalizeLyrics(best?.syncedLyrics),
    plain: normalizeLyrics(best?.plainLyrics),
  };
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse<LyricsResponse>,
) {
  res.setHeader("Cache-Control", "private, no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const title = readQueryValue(req.query.title);
  const artist = readQueryValue(req.query.artist);
  const album = readQueryValue(req.query.album) || title;
  const durationValue = readQueryValue(req.query.duration);
  const duration = durationValue === null ? null : Number(durationValue);

  if (!title || !artist || title.length > 300 || artist.length > 300) {
    return res.status(400).json({
      error: "A track title and artist (up to 300 characters each) are required.",
    });
  }
  if (
    duration === null ||
    !Number.isFinite(duration) ||
    duration < 1 ||
    duration > 3600
  ) {
    return res.status(400).json({
      error: "Track duration (between 1 and 3600 seconds) is required.",
    });
  }
  if (album && album.length > 300) {
    return res.status(400).json({ error: "Album name must be 300 characters or fewer." });
  }

  const cacheKey = JSON.stringify([
    title.toLowerCase(),
    artist.toLowerCase(),
    album!.toLowerCase(),
    duration,
  ]);
  const cached = serverLyricsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.status(200).json(cached.payload);
  }

  const failures: ProviderFailure[] = [];
  let plainLyrics: string | null = null;
  let lrclibRateLimited = false;
  let lrclibRetryAfter: string | undefined;

  const lrcHeaders = {
    "User-Agent": "Soundcloudy/1.0 (https://github.com/L00NatIC7o2/soundcloudy)",
  };

  try {
    const response = await axios.get("https://lrclib.net/api/get", {
      params: {
        track_name: title,
        artist_name: artist,
        album_name: album,
        duration,
      },
      headers: lrcHeaders,
      timeout: 8000,
    });

    const syncedLyrics = normalizeLyrics(response.data?.syncedLyrics);
    plainLyrics = normalizeLyrics(response.data?.plainLyrics);
    if (syncedLyrics) {
      const payload: TrackLyrics = {
        found: true,
        lyrics: syncedLyrics,
        format: "lrc",
        provider: "LRCLIB",
      };
      setServerCache(cacheKey, payload);
      return res.status(200).json(payload);
    }
  } catch (error) {
    const failure = providerFailure("LRCLIB", error);
    if (failure.status !== 404) {
      failures.push(failure);
      if (failure.status === 429) {
        lrclibRateLimited = true;
        lrclibRetryAfter = failure.retryAfter;
      }
    }
  }

  if (lrclibRateLimited) {
    if (lrclibRetryAfter) res.setHeader("Retry-After", lrclibRetryAfter);
    return res.status(429).json({
      error: "LRCLIB rate-limited the lyrics lookup. Please try again later.",
    });
  }

  const cleanedArtist = cleanArtistName(artist);
  const cleanedTitle = cleanTrackTitle(title, cleanedArtist);
  const splitFromTitle = splitArtistFromTitle(title);

  const lrcSearchAttempts: Array<{ params: Record<string, string>; maxDiff: number }> = [
    { params: { track_name: cleanedTitle, artist_name: cleanedArtist }, maxDiff: 5 },
    ...(splitFromTitle
      ? [{ params: { track_name: splitFromTitle.title, artist_name: splitFromTitle.artist }, maxDiff: 5 }]
      : []),
    { params: { q: splitFromTitle ? `${splitFromTitle.artist} ${splitFromTitle.title}` : cleanedTitle }, maxDiff: 3 },
  ];

  for (const attempt of lrcSearchAttempts) {
    try {
      const result = await searchLrcLib(attempt.params, duration, lrcHeaders, attempt.maxDiff);
      if (result.synced) {
        const payload: TrackLyrics = {
          found: true,
          lyrics: result.synced,
          format: "lrc",
          provider: "LRCLIB",
        };
        setServerCache(cacheKey, payload);
        return res.status(200).json(payload);
      }
      if (!plainLyrics && result.plain) {
        plainLyrics = result.plain;
      }
    } catch (error) {
      const failure = providerFailure("LRCLIB", error);
      if (failure.status !== 404) {
        failures.push(failure);
      }
    }
  }

  await wait(250);
  try {
    const cleanedTitle = cleanTrackTitle(title, artist);
    const response = await axios.get(
      "https://api.betterlyrics.org/getLyrics",
      {
        params: { s: cleanedTitle, a: artist, al: album, d: duration },
        ...(process.env.BETTER_LYRICS_API_KEY
          ? {
              headers: {
                "X-API-Key": process.env.BETTER_LYRICS_API_KEY,
              },
            }
          : {}),
        timeout: 8000,
      },
    );
    const ttml = normalizeLyrics(response.data?.ttml);
    if (ttml) {
      const payload: TrackLyrics = {
        found: true,
        lyrics: ttml,
        format: "ttml",
        provider: "Better Lyrics",
      };
      setServerCache(cacheKey, payload);
      return res.status(200).json(payload);
    }
  } catch (error) {
    const failure = providerFailure("Better Lyrics", error);
    // 401 on Better Lyrics means the track is not cached there without an API key;
    // treat it as a cacheable miss rather than a 502 server failure.
    if (failure.status !== 404 && failure.status !== 401) {
      failures.push(failure);
    }
  }

  if (plainLyrics) {
    const payload: TrackLyrics = {
      found: true,
      lyrics: plainLyrics,
      format: "plain",
      provider: "LRCLIB",
      message: [
        "These lyrics are not synchronized to playback.",
        ...failures.map((failure) => failure.message),
      ].join(" "),
    };
    setServerCache(cacheKey, payload);
    return res.status(200).json(payload);
  }

  if (failures.length) {
    console.warn("Lyrics providers failed:", failures);
    const retryAfter = failures.find((failure) => failure.retryAfter)?.retryAfter;
    if (retryAfter) res.setHeader("Retry-After", retryAfter);
    const status = failures.some((failure) => failure.status === 429) ? 429 : 502;
    return res.status(status).json({
      error: failures.map((failure) => failure.message).join(" "),
    });
  }

  const notFoundPayload: TrackLyrics = {
    found: false,
    message: "No lyrics were found from LRCLIB or Better Lyrics.",
  };
  setServerCache(cacheKey, notFoundPayload);
  return res.status(200).json(notFoundPayload);
}
