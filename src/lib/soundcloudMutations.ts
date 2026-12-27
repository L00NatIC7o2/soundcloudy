export type MutationResponse = {
  ok: boolean;
  status: number;
  data: Record<string, any>;
};

const getElectronAPI = () =>
  typeof window !== "undefined" ? (window as any).electronAPI : undefined;

export async function toggleTrackLikeRequest(
  trackId: number | string,
  like: boolean,
): Promise<MutationResponse> {
  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.toggleLikeViaWeb === "function") {
    const result = await electronAPI.toggleLikeViaWeb(trackId, like);
    if (result?.success) {
      return {
        ok: true,
        status: result.status || 200,
        data: { success: true },
      };
    }
    if (!result?.missingSession) {
      return {
        ok: false,
        status: result?.status || 502,
        data: { error: result?.error || "Failed to update like" },
      };
    }
  }

  const response = await fetch("/api/like", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trackId, like }),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

export async function updatePlaylistTrackRequest(
  playlistId: number | string,
  trackId: number | string,
  action: "add" | "remove",
): Promise<MutationResponse> {
  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.updatePlaylistTrackViaWeb === "function") {
    const result = await electronAPI.updatePlaylistTrackViaWeb(
      playlistId,
      trackId,
      action,
    );
    if (result?.success) {
      return {
        ok: true,
        status: result.status || 200,
        data: { success: true },
      };
    }
    if (!result?.missingSession) {
      return {
        ok: false,
        status: result?.status || 502,
        data: {
          error:
            result?.error ||
            (action === "add"
              ? "Failed to add to playlist"
              : "Failed to remove from playlist"),
        },
      };
    }
  }

  const endpoint =
    action === "add" ? "/api/add-to-playlist" : "/api/remove-from-playlist";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ playlistId, trackId }),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

export async function fetchOwnedPlaylistsRequest(): Promise<{
  playlists: any[];
}> {
  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.fetchPlaylistsViaWeb === "function") {
    try {
      const result = await electronAPI.fetchPlaylistsViaWeb();
      if (Array.isArray(result?.playlists) && !result?.error) {
        return { playlists: result.playlists };
      }
    } catch {
      // Fall back to /api/playlists below.
    }
  }

  const response = await fetch("/api/playlists", { credentials: "include" });
  const data = await response.json().catch(() => ({}));
  return { playlists: Array.isArray(data?.playlists) ? data.playlists : [] };
}
export type LikesResponse = {
  likes: any[];
  hasMore: boolean;
  nextHref: string | null;
  forbidden?: boolean;
  transientAuthError?: boolean;
  error?: string;
  status?: number;
};

export type CheckLikesResponse = {
  likes: Record<number, boolean>;
  forbidden?: boolean;
  error?: string;
  status?: number;
};

export async function fetchLikesRequest(url: string): Promise<LikesResponse> {
  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.fetchLikesViaWeb === "function") {
    try {
      const result = await electronAPI.fetchLikesViaWeb(url);
      if (result && !result.error && Array.isArray(result.likes)) {
        return {
          likes: result.likes,
          hasMore: Boolean(result.hasMore),
          nextHref:
            typeof result.nextHref === "string" ? result.nextHref : null,
          status:
            typeof result.status === "number" ? result.status : undefined,
        };
      }
    } catch {
      // Fall back to /api/likes below.
    }
  }

  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  return {
    likes: Array.isArray(data?.likes) ? data.likes : [],
    hasMore: Boolean(data?.hasMore),
    nextHref: typeof data?.nextHref === "string" ? data.nextHref : null,
    forbidden: Boolean(data?.forbidden) || response.status === 403,
    transientAuthError: Boolean(data?.transientAuthError),
    error: typeof data?.error === "string" ? data.error : undefined,
    status: response.status,
  };
}

export async function recordPlayHistoryRequest(
  trackId: number | string,
  contextUrn?: string,
): Promise<{
  success: boolean;
  status?: number;
  error?: string;
  missingSession?: boolean;
  rateLimit?: { reset?: number | null; retryAfter?: number | null };
}> {
  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.recordPlayHistoryViaWeb === "function") {
    try {
      const result = await electronAPI.recordPlayHistoryViaWeb(trackId, contextUrn);
      if (result && typeof result === "object") {
        return {
          success: Boolean(result.success),
          status: typeof result.status === "number" ? result.status : undefined,
          error: typeof result.error === "string" ? result.error : undefined,
          missingSession: Boolean(result.missingSession),
          rateLimit:
            result.rateLimit && typeof result.rateLimit === "object"
              ? {
                  reset:
                    typeof result.rateLimit.reset === "number"
                      ? result.rateLimit.reset
                      : null,
                  retryAfter:
                    typeof result.rateLimit.retryAfter === "number"
                      ? result.rateLimit.retryAfter
                      : null,
                }
              : undefined,
        };
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  try {
    const response = await fetch("/api/scrobble", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trackId: String(trackId) }),
      credentials: "include",
    });
    if (response.status === 204) {
      return { success: true, status: 204 };
    }
    const data = await response.json().catch(() => ({}));
    const reset = Number(data?.reset ?? data?.rateLimit?.reset);
    const retryAfterHeader = Number(response.headers.get("Retry-After"));
    return {
      success: Boolean(response.ok && data?.success !== false),
      status: response.status,
      error:
        typeof data?.error === "string"
          ? data.error
          : typeof data?.note === "string"
            ? data.note
            : undefined,
      rateLimit:
        response.status === 429
          ? {
              reset: Number.isFinite(reset) && reset > 0 ? reset : null,
              retryAfter:
                Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
                  ? retryAfterHeader
                  : null,
            }
          : undefined,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function checkLikesRequest(
  trackIds: number | string | Array<number | string>,
): Promise<CheckLikesResponse> {
  const raw = Array.isArray(trackIds) ? trackIds : [trackIds];
  const ids = Array.from(
    new Set(
      raw
        .map((value) => Number(value))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );

  if (ids.length === 0) {
    return { likes: {}, error: "Missing trackIds" };
  }

  const electronAPI = getElectronAPI();
  if (typeof electronAPI?.checkLikesViaWeb === "function") {
    try {
      const result = await electronAPI.checkLikesViaWeb(ids);
      if (result && !result.error && result.likes && typeof result.likes === "object") {
        const likes: Record<number, boolean> = {};
        for (const [id, isLiked] of Object.entries(result.likes)) {
          const numericId = Number(id);
          if (Number.isSafeInteger(numericId) && numericId > 0) {
            likes[numericId] = Boolean(isLiked);
          }
        }
        return {
          likes,
          status: typeof result.status === "number" ? result.status : undefined,
        };
      }
    } catch {
      // Fall back to web API below.
    }
  }

  if (ids.length === 1) {
    const response = await fetch(`/api/check-like?trackId=${ids[0]}`, {
      credentials: "include",
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    return {
      likes: { [ids[0]]: Boolean(data?.isLiked) },
      forbidden: Boolean(data?.forbidden) || response.status === 403,
      error: typeof data?.error === "string" ? data.error : undefined,
      status: response.status,
    };
  }

  const response = await fetch(`/api/check-likes?trackIds=${ids.join(",")}`, {
    credentials: "include",
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  const likes: Record<number, boolean> = {};
  const source =
    data?.likes && typeof data.likes === "object" ? data.likes : {};
  for (const [id, isLiked] of Object.entries(source)) {
    const numericId = Number(id);
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      likes[numericId] = Boolean(isLiked);
    }
  }
  return {
    likes,
    forbidden: Boolean(data?.forbidden) || response.status === 403,
    error: typeof data?.error === "string" ? data.error : undefined,
    status: response.status,
  };
}
