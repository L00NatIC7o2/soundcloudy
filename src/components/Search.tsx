// Or wherever your search is implemented

import { useState, useCallback, useRef, useEffect } from "react";
import { extractSoundCloudUrl } from "../utils/soundcloudUrl";

export default function Search() {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const observerTarget = useRef<HTMLDivElement>(null);

  const playSoundCloudUrl = useCallback(async (rawUrl: string) => {
    setLoading(true);
    setIsSearching(true);
    setStatusMessage("Resolving link...");

    try {
      const res = await fetch(`/api/resolve-url?url=${encodeURIComponent(rawUrl)}`);
      const data = res.ok ? await res.json() : { url: rawUrl };
      const resolvedUrl = data.url || rawUrl;

      window.dispatchEvent(
        new CustomEvent("soundcloudy:play-url", {
          detail: { url: resolvedUrl, autoplay: true },
        }),
      );

      setResults([]);
      setHasMore(false);
      setStatusMessage(null);
      return true;
    } catch {
      setStatusMessage(null);
      return false;
    } finally {
      setLoading(false);
    }
  }, []);

  const handleSearch = useCallback(
    async (searchQuery: string) => {
      const trimmed = searchQuery.trim();
      if (!trimmed) {
        setResults([]);
        setHasMore(false);
        setStatusMessage(null);
        return;
      }

      const detectedUrl = extractSoundCloudUrl(trimmed);
      if (detectedUrl) {
        const played = await playSoundCloudUrl(detectedUrl);
        if (played) return;
      }

      setLoading(true);
      setIsSearching(true);
      setStatusMessage(null);

      try {
        const response = await fetch(
          `/api/search?q=${encodeURIComponent(trimmed)}&offset=0&limit=20`,
        );
        const data = await response.json();
        setResults(data.collection || []);
        setHasMore(data.hasMore);
        setNextOffset(20);
      } catch (error) {
        console.error("Search failed:", error);
        setResults([]);
      } finally {
        setLoading(false);
      }
    },
    [playSoundCloudUrl],
  );

  const loadMore = useCallback(async () => {
    if (!query.trim() || loading || !hasMore) return;

    setLoading(true);

    try {
      const response = await fetch(
        `/api/search?q=${encodeURIComponent(query)}&offset=${nextOffset}&limit=20`,
      );
      const data = await response.json();

      setResults((prev) => [...prev, ...(data.collection || [])]);
      setHasMore(data.hasMore);
      setNextOffset((prev) => prev + 20);
    } catch (error) {
      console.error("Load more failed:", error);
    } finally {
      setLoading(false);
    }
  }, [query, nextOffset, hasMore, loading]);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasMore && !loading && isSearching) {
          loadMore();
        }
      },
      { threshold: 0.1 },
    );

    if (observerTarget.current) {
      observer.observe(observerTarget.current);
    }

    return () => observer.disconnect();
  }, [loadMore, hasMore, loading, isSearching]);

  const handleSearchInput = (value: string) => {
    setQuery(value);
    if (extractSoundCloudUrl(value)) {
      return;
    }
    if (value.trim()) {
      handleSearch(value);
    } else {
      setResults([]);
      setIsSearching(false);
      setStatusMessage(null);
    }
  };

  const router = require("next/router").useRouter();

  return (
    <div className="search-container">
      <input
        type="text"
        className="search-input"
        placeholder="Search tracks or paste SoundCloud link..."
        value={query}
        onChange={(e) => handleSearchInput(e.target.value)}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text");
          const url = extractSoundCloudUrl(pasted);
          if (url) {
            e.preventDefault();
            setQuery(url);
            void playSoundCloudUrl(url);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void handleSearch(query);
          }
        }}
      />

      {statusMessage && <div className="loading">{statusMessage}</div>}
      {loading && results.length === 0 && !statusMessage && (
        <div className="loading">Loading results...</div>
      )}

      <div className="search-results">
        {results.map((track) => (
          <div key={track.id} className="track-item">
            <a
              href={`/track/${track.id}`}
              onClick={(e) => {
                e.preventDefault();
                router.push(`/track/${track.id}`);
              }}
              style={{
                color: "#fff",
                textDecoration: "underline",
                cursor: "pointer",
              }}
            >
              {track.title}
            </a>
          </div>
        ))}
      </div>

      <div ref={observerTarget} />
    </div>
  );
}
