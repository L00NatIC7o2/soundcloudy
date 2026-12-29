export type NavScreen = "discover" | "playlist" | "search" | "track" | "profile" | "likes" | "other";

export interface NavHistoryEntry {
  id: string;
  label: string;
  url: string;
  screen: NavScreen;
  playlistId?: string | number | null;
  timestamp: number;
}

const STORAGE_KEY = "soundcloudy_nav_history_v1";

export function resolvePlaylistArtwork(playlist: any): string | null {
  const candidates = [
    playlist?.artwork_url,
    playlist?.cover_url,
    playlist?.tracks?.[0]?.artwork_url,
    playlist?.tracks?.[0]?.track?.artwork_url,
    playlist?.tracks?.[0]?.user?.avatar_url,
    playlist?.user?.avatar_url,
  ];

  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const trimmed = raw.trim();
    if (
      trimmed.includes("default_avatar") ||
      trimmed.includes("sndcdn.com/assets/images/default")
    ) {
      continue;
    }
    return trimmed
      .replace(/^http:\/\//i, "https://")
      .replace(/-(?:large|badge|t67x67|t120x120)\.(jpg|png|webp)/i, "-t500x500.$1");
  }

  return null;
}

export function loadNavHistory(): { entries: NavHistoryEntry[]; index: number } {
  if (typeof window === "undefined") return { entries: [], index: -1 };
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return { entries: [], index: -1 };
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.entries) && typeof parsed?.index === "number") {
      return parsed;
    }
  } catch {}
  return { entries: [], index: -1 };
}

export function saveNavHistory(entries: NavHistoryEntry[], index: number) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ entries: entries.slice(-40), index }),
    );
  } catch {}
}
