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
  const album = readQueryValue(req.query.album);
  const durationValue = readQueryValue(req.query.duration);
  const duration = durationValue === null ? null : Number(durationValue);

  if (!title || !artist || title.length > 300 || artist.length > 300) {
    return res.status(400).json({
      error: "A track title and artist (up to 300 characters each) are required.",
    });
  }
  if (
    durationValue !== null &&
    (duration === null ||
      !Number.isFinite(duration) ||
      duration < 1 ||
      duration > 3600)
  ) {
    return res.status(400).json({ error: "Duration must be between 1 and 3600 seconds." });
  }
  if (album && album.length > 300) {
    return res.status(400).json({ error: "Album name must be 300 characters or fewer." });
  }

  const failures: ProviderFailure[] = [];
  let plainLyrics: string | null = null;
  let lrclibRateLimited = false;
  let lrclibRetryAfter: string | undefined;

  try {
    const response = await axios.get("https://lrclib.net/api/get", {
      params: {
        track_name: title,
        artist_name: artist,
        ...(album ? { album_name: album } : {}),
        ...(duration ? { duration } : {}),
      },
      headers: {
        "User-Agent":
          "Soundcloudy/1.0 (https://github.com/L00NatIC7o2/soundcloudy)",
      },
      timeout: 8000,
    });

    const syncedLyrics = normalizeLyrics(response.data?.syncedLyrics);
    plainLyrics = normalizeLyrics(response.data?.plainLyrics);
    if (syncedLyrics) {
      return res.status(200).json({
        found: true,
        lyrics: syncedLyrics,
        format: "lrc",
        provider: "LRCLIB",
      });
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

  if (duration) {
    await wait(250);
    try {
      const response = await axios.get(
        "https://api.betterlyrics.org/getLyrics",
        {
          params: { s: title, a: artist, al: album || title, d: duration },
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
        return res.status(200).json({
          found: true,
          lyrics: ttml,
          format: "ttml",
          provider: "Better Lyrics",
        });
      }
    } catch (error) {
      const failure = providerFailure("Better Lyrics", error);
      if (failure.status !== 404) failures.push(failure);
    }
  }

  if (plainLyrics) {
    return res.status(200).json({
      found: true,
      lyrics: plainLyrics,
      format: "plain",
      provider: "LRCLIB",
      message: [
        "These lyrics are not synchronized to playback.",
        ...failures.map((failure) => failure.message),
      ].join(" "),
    });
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

  return res.status(200).json({
    found: false,
    message: duration
      ? "No lyrics were found from LRCLIB or Better Lyrics."
      : "No lyrics were found. Better Lyrics requires track duration metadata.",
  });
}
