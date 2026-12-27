export type TrackLyrics = {
  found: boolean;
  lyrics?: string;
  format?: "lrc" | "ttml" | "plain";
  provider?: "LRCLIB" | "Better Lyrics";
  message?: string;
};

type TrackLyricsInput = {
  id?: number | string;
  title?: string;
  duration?: number;
  full_duration?: number;
  user?: { username?: string };
  artist?: { username?: string } | string;
  publisher_metadata?: {
    artist?: string;
    album_title?: string;
    release_title?: string;
  };
  album?: { title?: string };
};

type CacheEntry = {
  expiresAt: number;
  result?: TrackLyrics;
  request?: Promise<TrackLyrics>;
};

const lyricsCache = new Map<string, CacheEntry>();
const CACHE_DURATION_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;

const cacheEntry = (key: string, entry: CacheEntry) => {
  if (!lyricsCache.has(key) && lyricsCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = lyricsCache.keys().next().value;
    if (oldestKey) lyricsCache.delete(oldestKey);
  }
  lyricsCache.set(key, entry);
};

const getTrackDetails = (
  track: TrackLyricsInput,
  fallbackDurationSeconds = 0,
) => {
  const artist =
    track.publisher_metadata?.artist ||
    (typeof track.artist === "string" ? track.artist : track.artist?.username) ||
    track.user?.username ||
    "";
  const title = track.title?.trim() || "";
  const album =
    track.publisher_metadata?.album_title ||
    track.publisher_metadata?.release_title ||
    track.album?.title ||
    title;
  const fullDurationMs = Number(track.full_duration);
  const trackDurationMs = Number(track.duration);
  const liveDurationSeconds =
    Number.isFinite(fallbackDurationSeconds) && fallbackDurationSeconds > 0
      ? Math.round(fallbackDurationSeconds)
      : 0;
  const fullDurationSeconds =
    Number.isFinite(fullDurationMs) && fullDurationMs > 0
      ? Math.round(fullDurationMs / 1000)
      : 0;
  const trackDurationSeconds =
    Number.isFinite(trackDurationMs) && trackDurationMs > 0
      ? Math.round(trackDurationMs / 1000)
      : 0;
  // SoundCloud sets `duration` to 30000ms on snipped tracks; prefer `full_duration`
  // or the live <audio> duration whenever available.
  const duration =
    fullDurationSeconds ||
    (liveDurationSeconds > 0 &&
    (trackDurationSeconds === 30 ||
      trackDurationSeconds === 0 ||
      Math.abs(liveDurationSeconds - trackDurationSeconds) > 5)
      ? liveDurationSeconds
      : trackDurationSeconds || liveDurationSeconds);

  return { title, artist: artist.trim(), album: album.trim(), duration };
};

export async function getTrackLyrics(
  track: TrackLyricsInput,
  fallbackDurationSeconds = 0,
): Promise<TrackLyrics> {
  const details = getTrackDetails(track, fallbackDurationSeconds);
  if (!details.title || !details.artist || details.duration < 1) {
    return {
      found: false,
      message: "Track title, artist, and duration are required for lyrics lookup.",
    };
  }

  const key = JSON.stringify([
    details.title.toLowerCase(),
    details.artist.toLowerCase(),
    details.album.toLowerCase(),
    details.duration,
  ]);
  const cached = lyricsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.result) return cached.result;
    if (cached.request) return cached.request;
  }

  const params = new URLSearchParams({
    title: details.title,
    artist: details.artist,
    album: details.album,
    duration: String(details.duration),
  });

  const request = fetch(`/api/lyrics?${params.toString()}`)
    .then(async (response) => {
      const body = (await response.json()) as TrackLyrics & { error?: string };
      if (!response.ok) {
        throw new Error(body.error || `Lyrics request failed (${response.status}).`);
      }
      return body;
    })
    .then((result) => {
      cacheEntry(key, {
        expiresAt: Date.now() + CACHE_DURATION_MS,
        result,
      });
      return result;
    })
    .catch((error: unknown) => {
      lyricsCache.delete(key);
      throw error;
    });

  cacheEntry(key, {
    expiresAt: Date.now() + CACHE_DURATION_MS,
    request,
  });
  return request;
}
