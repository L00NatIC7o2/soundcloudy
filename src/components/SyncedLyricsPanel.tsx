import { useEffect, useMemo, useRef, useState } from "react";
import { getTrackLyrics, type TrackLyrics } from "../lib/lyrics";

type LyricLine = {
  time: number | null;
  text: string;
};

type Props = {
  track: any;
  currentTime: number;
  trackDuration?: number;
  collapsible?: boolean;
  className?: string;
};

function parseTime(value: string | null): number | null {
  if (!value) return null;
  const parts = value.split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function parseTtml(value: string): LyricLine[] {
  if (typeof DOMParser === "undefined") return [];
  const document = new DOMParser().parseFromString(value, "application/xml");
  if (document.querySelector("parsererror")) return [];
  return Array.from(document.getElementsByTagNameNS("*", "p"))
    .map((line) => ({
      time: parseTime(line.getAttribute("begin")),
      text: line.textContent?.replace(/\s+/g, " ").trim() || "",
    }))
    .filter((line) => line.text && line.time !== null)
    .sort((first, second) => (first.time ?? 0) - (second.time ?? 0));
}

function parseLyrics(value: unknown, format?: TrackLyrics["format"]): LyricLine[] {
  if (typeof value !== "string" || !value.trim()) return [];
  if (format === "ttml") return parseTtml(value);

  const lines: LyricLine[] = [];
  for (const rawLine of value.split(/\r?\n/)) {
    const timestamps = [
      ...rawLine.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g),
    ];
    if (timestamps.length) {
      const text = rawLine.replace(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g, "").trim();
      for (const match of timestamps) {
        const fraction = Number(`0.${match[3] || "0"}`);
        lines.push({
          time: Number(match[1]) * 60 + Number(match[2]) + fraction,
          text,
        });
      }
    } else if (/^\[[a-z]+:/i.test(rawLine.trim())) {
      continue;
    } else if (rawLine.trim()) {
      lines.push({ time: null, text: rawLine.trim() });
    }
  }
  return lines.sort((first, second) => {
    if (first.time === null) return second.time === null ? 0 : 1;
    if (second.time === null) return -1;
    return first.time - second.time;
  });
}

export default function SyncedLyricsPanel({
  currentTime,
  trackDuration = 0,
  collapsible = true,
  className = "",
  track,
}: Props) {
  const [isExpanded, setIsExpanded] = useState(!collapsible);
  const [lyrics, setLyrics] = useState<TrackLyrics | null>(null);
  const [lyricsError, setLyricsError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const activeLineElement = useRef<HTMLParagraphElement | null>(null);
  const fullDurationMs = Number(track?.full_duration);
  const trackDurationMs = Number(track?.duration);
  const resolvedDuration =
    fullDurationMs > 0
      ? fullDurationMs
      : trackDuration > 0 &&
          (trackDurationMs === 30000 ||
            trackDurationMs <= 0 ||
            Math.abs(trackDuration - trackDurationMs / 1000) > 5)
        ? Math.round(trackDuration * 1000)
        : trackDurationMs > 0
          ? trackDurationMs
          : 0;
  const trackKey = [
    track?.id ?? "",
    track?.title ?? "",
    track?.publisher_metadata?.artist ??
      track?.artist?.username ??
      track?.artist ??
      track?.user?.username ??
      "",
    track?.publisher_metadata?.album_title ??
      track?.publisher_metadata?.release_title ??
      track?.album?.title ??
      "",
    resolvedDuration,
  ].join("|");
  const lines = useMemo(
    () => parseLyrics(lyrics?.lyrics, lyrics?.format),
    [lyrics],
  );
  const activeLine = lines.reduce(
    (active, line, index) =>
      line.time !== null && line.time <= currentTime ? index : active,
    -1,
  );
  const isExpandedNow = collapsible ? isExpanded : true;

  useEffect(() => {
    if (activeLine >= 0 && isExpandedNow) {
      activeLineElement.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }
  }, [activeLine, isExpandedNow]);

  useEffect(() => {
    let cancelled = false;
    setLyrics(null);
    setLyricsError("");
    setIsLoading(true);
    getTrackLyrics(track, trackDuration)
      .then((result) => {
        if (!cancelled) setLyrics(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLyricsError(
            error instanceof Error ? error.message : "Lyrics request failed.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [trackKey]);

  return (
    <section className={`synced-lyrics ${className}`.trim()}>
      {collapsible ? (
        <button
          type="button"
          className="synced-lyrics-toggle"
          aria-expanded={isExpandedNow}
          onClick={() => setIsExpanded((expanded) => !expanded)}
        >
          <span>Lyrics</span>
          <span aria-hidden="true">{isExpandedNow ? "−" : "+"}</span>
        </button>
      ) : (
        <h2 className="synced-lyrics-title">Lyrics</h2>
      )}
      {isExpandedNow ? (
        isLoading ? (
          <p className="synced-lyrics-empty">Loading lyrics...</p>
        ) : lyricsError ? (
          <p className="synced-lyrics-empty">{lyricsError}</p>
        ) : lyrics?.found && lines.length ? (
          <div className="synced-lyrics-lines" aria-live="polite">
            {lines.map((line, index) => (
              <p
                key={`${index}-${line.time ?? "plain"}`}
                ref={index === activeLine ? activeLineElement : null}
                className={
                  index === activeLine && line.time !== null
                    ? "synced-lyrics-line active"
                    : "synced-lyrics-line"
                }
              >
                {line.text}
              </p>
            ))}
          </div>
        ) : lyrics?.found ? (
          <p className="synced-lyrics-empty">
            Lyrics were returned in a format that couldn't be displayed.
          </p>
        ) : (
          <p className="synced-lyrics-empty">
            {lyrics?.message || "Lyrics weren't found for this track."}
          </p>
        )
      ) : null}
      {isExpandedNow && lyrics?.found && lyrics.provider ? (
        <p className="synced-lyrics-attribution">
          Lyrics via{" "}
          <a
            href={
              lyrics.provider === "LRCLIB"
                ? "https://lrclib.net"
                : "https://better-lyrics.boidu.dev/"
            }
            target="_blank"
            rel="noreferrer"
          >
            {lyrics.provider}
          </a>
          {lyrics.message ? ` - ${lyrics.message}` : ""}
        </p>
      ) : null}
    </section>
  );
}
