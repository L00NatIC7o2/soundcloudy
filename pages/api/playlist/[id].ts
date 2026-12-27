import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
const browserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

import {
  getRequestSoundCloudAuthContext,
  getStoredSoundCloudSession,
  refreshSoundCloudAuth,
  type SoundCloudAuthContext,
} from "../../../src/server/auth/soundcloud";
import {
  getPersonalDataCache,
  setPersonalDataCache,
} from "../../../apps/backend/src/server/cache/personalData";

async function hydrateAlbumFromUserAlbums(params: {
  userId: string;
  albumId: string;
  authHeader: string;
  clientId: string;
  appVersion?: string;
  appLocale: string;
  secretToken?: string;
}): Promise<any[]> {
  const { userId, albumId, authHeader, clientId, appVersion, appLocale, secretToken } = params;
  if (!userId || !clientId) return [];

  let nextUrl: string | null = `https://api-v2.soundcloud.com/users/${encodeURIComponent(userId)}/albums`;
  let matchedTracks: any[] | null = null;
  let pages = 0;

  while (nextUrl && pages < 5) {
    pages += 1;
    const baseHeaders: Record<string, string> = {
      Accept: "application/json, text/javascript, */*; q=0.01",
      Origin: "https://soundcloud.com",
      Referer: "https://soundcloud.com/",
      "X-Client-Id": clientId,
    };
    const requestParams: Record<string, any> | undefined = nextUrl.includes("?")
      ? undefined
      : {
          client_id: clientId,
          ...(appVersion ? { app_version: appVersion } : {}),
          app_locale: appLocale,
          limit: 20,
        };

    let res;
    const browserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    try {
      res = await axios.get(nextUrl, {
        headers: { ...baseHeaders, Authorization: authHeader },
        params: requestParams,
        timeout: 10000,
      });
    } catch (err: any) {
      const status = err?.response?.status;
      if (status !== 401 && status !== 403) throw err;
      const retryUrl: string = nextUrl.includes("client_id=")
        ? nextUrl
        : nextUrl + (nextUrl.includes("?") ? "&" : "?") + "client_id=" + encodeURIComponent(clientId);
      res = await axios.get(retryUrl, {
        headers: baseHeaders,
        params: nextUrl.includes("?")
          ? undefined
          : {
              client_id: clientId,
              ...(appVersion ? { app_version: appVersion } : {}),
              app_locale: appLocale,
              limit: 20,
            },
        timeout: 10000,
      });
    }

    const collection = Array.isArray(res.data?.collection) ? res.data.collection : [];
    const hit = collection.find((item: any) => String(item?.id) === String(albumId));
    if (hit && Array.isArray(hit.tracks)) {
      matchedTracks = hit.tracks;
      break;
    }
    nextUrl = typeof res.data?.next_href === "string" ? res.data.next_href : null;
  }

  if (!matchedTracks || matchedTracks.length === 0) return [];

  const stubIds = matchedTracks
    .filter((t: any) => t && (!t.title || !t.media) && (t.id || t.urn))
    .map((t: any) => String(t.id ?? String(t.urn).split(":").pop()));

  const hydratedMap = new Map<string, any>();
  for (let i = 0; i < stubIds.length; i += 50) {
    const chunk = stubIds.slice(i, i + 50);
    try {
      const trackHeaders: Record<string, string> = {
        Accept: "application/json, text/javascript, */*; q=0.01",
        Origin: "https://soundcloud.com",
        Referer: "https://soundcloud.com/",
        "X-Client-Id": clientId,
      };
      const trackParams = {
        ids: chunk.join(","),
        client_id: clientId,
        ...(appVersion ? { app_version: appVersion } : {}),
        app_locale: appLocale,
        ...(secretToken ? { secret_token: secretToken } : {}),
      };
      let trackRes;
      try {
        trackRes = await axios.get("https://api-v2.soundcloud.com/tracks", {
          headers: { ...trackHeaders, Authorization: authHeader },
          params: trackParams,
          timeout: 10000,
        });
      } catch (err: any) {
        const status = err?.response?.status;
        if (status !== 401 && status !== 403) throw err;
        trackRes = await axios.get("https://api-v2.soundcloud.com/tracks", {
          headers: trackHeaders,
          params: trackParams,
          timeout: 10000,
        });
      }
      const rows = Array.isArray(trackRes.data) ? trackRes.data : [];
      for (const row of rows) {
        if (row?.id !== undefined) hydratedMap.set(String(row.id), row);
      }
    } catch {
      // Keep stubs if batch hydration fails
    }
  }

  return matchedTracks.map((t: any) => {
    const key = String(t?.id ?? "");
    return hydratedMap.has(key) ? { ...t, ...hydratedMap.get(key) } : t;
  });
}

const PERSONAL_CACHE_TTL_MS = 5 * 60 * 1000;

const fetchCurrentUser = async (auth: SoundCloudAuthContext) => {
  return await axios.get("https://api.soundcloud.com/me", {
    headers: {
      Authorization: auth?.headerValue ?? "",
    },
    timeout: 10000,
  });
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const { id, kind, urn, permalink, permalink_url } = req.query;
  const rawPermalink = Array.isArray(permalink_url)
    ? permalink_url[0]
    : permalink_url || (Array.isArray(permalink) ? permalink[0] : permalink);
  const albumPermalink =
    typeof rawPermalink === "string" && /^https?:\/\/(www\.|m\.)?soundcloud\.com\/.+/i.test(rawPermalink)
      ? rawPermalink
      : undefined;
  let auth = await getRequestSoundCloudAuthContext(req, res);

  if (!auth) {
    auth = await refreshSoundCloudAuth(req, res);
  }

  if (!auth) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  if (!id || typeof id !== "string") {
    return res.status(400).json({ error: "Missing playlist ID" });
  }

  const resourceKind = Array.isArray(kind) ? kind[0] : kind;
  const systemPlaylistUrn = Array.isArray(urn) ? urn[0] : urn;
  const isSystemPlaylist =
    resourceKind === "system-playlist" ||
    id.startsWith("soundcloud:system-playlists:") ||
    Boolean(systemPlaylistUrn?.startsWith("soundcloud:system-playlists:"));
  const providedUrn = systemPlaylistUrn || id;
  const resourceId = isSystemPlaylist
    ? providedUrn
    : providedUrn.startsWith("soundcloud:playlists:")
      ? providedUrn
      : `soundcloud:playlists:${providedUrn}`;

  const sessionState = await getStoredSoundCloudSession(req, res);
  const currentUserId =
    sessionState?.session?.userId || sessionState?.tokens?.userId;
  const cacheKey = `${isSystemPlaylist ? "system-playlist" : "playlist"}:${resourceId}`;
  const cachedPlaylist = currentUserId
    ? getPersonalDataCache<{ tracks: any[] }>(currentUserId, cacheKey)
    : undefined;
  if (cachedPlaylist) {
    return res.json(cachedPlaylist);
  }

  try {
    let response;
    const playlistUrl = isSystemPlaylist
      ? `https://api.soundcloud.com/system-playlists/${encodeURIComponent(resourceId)}`
      : `https://api.soundcloud.com/playlists/${encodeURIComponent(resourceId.replace(/^soundcloud:playlists:/, ""))}`;
    try {
      const rawQuerySecret = req?.query?.secret_token; const v1SecretToken = typeof rawQuerySecret === "string" ? rawQuerySecret : Array.isArray(rawQuerySecret) ? rawQuerySecret[0] : undefined;
      response = await axios.get(playlistUrl, {
        headers: {
          Authorization: auth?.headerValue ?? "",
          "User-Agent": browserUserAgent,
          ...(req.headers.cookie ? { Cookie: req.headers.cookie } : {}),
        },
        params: {
          ...(isSystemPlaylist ? { access: "playable,preview,blocked" } : {}),
          ...(v1SecretToken ? { secret_token: v1SecretToken } : {}),
        },
        timeout: 10000,
      });
    } catch (error: any) {
    console.warn("Playlist v1 failed:", {
      resourceId,
      status: error?.response?.status ?? null,
      message: error?.message ?? String(error),
    });
      if (error.response?.status === 401) {
        try {
          await fetchCurrentUser(auth);
          return res.status(200).json({
            tracks: [],
            inaccessible: true,
          });
        } catch (meError: any) {
          if (meError.response?.status !== 401) {
            throw meError;
          }
        }

        const refreshedAuth = await refreshSoundCloudAuth(req, res, {
          force: true,
        });
        if (!refreshedAuth) {
          return res
            .status(401)
            .json({ error: "Not authenticated", tracks: [] });
        }
        auth = refreshedAuth;
        try {
          const rawRetrySecret = req?.query?.secret_token; const retrySecretToken = typeof rawRetrySecret === "string" ? rawRetrySecret : Array.isArray(rawRetrySecret) ? rawRetrySecret[0] : undefined;
          response = await axios.get(playlistUrl, {
            headers: {
              Authorization: refreshedAuth.headerValue,
              "User-Agent": browserUserAgent,
              ...(req.headers.cookie ? { Cookie: req.headers.cookie } : {}),
            },
            params: {
              ...(isSystemPlaylist ? { access: "playable,preview,blocked" } : {}),
              ...(retrySecretToken ? { secret_token: retrySecretToken } : {}),
            },
            timeout: 10000,
          });
        } catch (retryError: any) {
          if (retryError.response?.status === 401) {
            try {
              await fetchCurrentUser(refreshedAuth);
              return res.status(200).json({
                tracks: [],
                inaccessible: true,
              });
            } catch {
              return res.status(401).json({
                error: "Not authenticated",
                tracks: [],
              });
            }
          }
          throw retryError;
        }
      } else {
        throw error;
      }
    }

    const result = {
      tracks: Array.isArray(response.data?.tracks)
        ? response.data.tracks
        : Array.isArray(response.data?.collection)
          ? response.data.collection
          : [],
    };
    if (currentUserId) {
      setPersonalDataCache(
        currentUserId,
        cacheKey,
        result,
        PERSONAL_CACHE_TTL_MS,
      );
    }
    res.json(result);
  } catch (error: any) {
    console.warn("Playlist v1 failed:", {
      resourceId,
      status: error?.response?.status ?? null,
      message: error?.message ?? String(error),
    });
    if (!isSystemPlaylist && [403, 404, 502, 503, 504].includes(error.response?.status)) {
      const numericId = resourceId.replace(/^soundcloud:playlists:/, "");
      const secretToken = Array.isArray(req.query.secret_token)
        ? req.query.secret_token[0]
        : req.query.secret_token;

      let effectiveClientId: string | undefined;
      let v2AppVersion: string | undefined;
      let v2AppLocale = "en";

      try {
        const sessionAny = sessionState as any;
        const webCreds =
          sessionAny?.webCredentials ||
          sessionAny?.session?.webCredentials ||
          sessionAny?.tokens?.webCredentials ||
          null;
        const v2ClientId =
          webCreds?.clientId ||
          sessionAny?.clientId ||
          process.env.SOUNDCLOUD_CLIENT_ID ||
          undefined;
        v2AppVersion = webCreds?.appVersion || undefined;
        v2AppLocale = webCreds?.appLocale || "en";

        const rawBearer = auth.headerValue.replace(/^Bearer\s+/i, "").trim();
        let tokenClientId: string | undefined;
        try {
          const payloadPart = rawBearer.split(".")[1];
          if (payloadPart) {
            const decoded = JSON.parse(
              Buffer.from(payloadPart, "base64url").toString("utf8"),
            );
            tokenClientId = decoded?.client_id || decoded?.cid;
          }
        } catch {
          // Ignore non-JWT tokens
        }
        effectiveClientId = v2ClientId || tokenClientId;

        const v2Response = await axios.get(
          `https://api-v2.soundcloud.com/playlists/${encodeURIComponent(numericId)}`,
          {
            headers: {
              Authorization: auth?.headerValue ?? "",
              "User-Agent": browserUserAgent,
              ...(req.headers.cookie ? { Cookie: req.headers.cookie } : {}),
              Accept: "application/json, text/javascript, */*; q=0.01",
              Origin: "https://soundcloud.com",
              Referer: "https://soundcloud.com/",
              ...(effectiveClientId
                ? { "X-Client-Id": effectiveClientId }
                : {}),
            },
            params: {
              representation: "full",
              ...(effectiveClientId ? { client_id: effectiveClientId } : {}),
              ...(v2AppVersion ? { app_version: v2AppVersion } : {}),
              app_locale: v2AppLocale,
              ...(secretToken ? { secret_token: secretToken } : {}),
            },
            timeout: 10000,
          },
        );

        let v2Tracks = Array.isArray(v2Response.data?.tracks)
          ? v2Response.data.tracks
          : [];

        if (v2Tracks.length === 0) {
          const userIdParam = Array.isArray(req.query.userId)
            ? req.query.userId[0]
            : Array.isArray(req.query.user_id)
              ? req.query.user_id[0]
              : (req.query.userId || req.query.user_id || "");

          if (userIdParam && effectiveClientId) {
            try {
              const hydratedTracks = await hydrateAlbumFromUserAlbums({
                userId: String(userIdParam),
                albumId: String(numericId),
                authHeader: auth.headerValue,
                clientId: effectiveClientId,
                appVersion: v2AppVersion,
                appLocale: v2AppLocale,
                secretToken: secretToken ? String(secretToken) : undefined,
              });
              if (hydratedTracks.length > 0) {
                v2Tracks = hydratedTracks;
              }
            } catch (albumErr: any) {
              console.warn("Album fallback after empty v2 failed:", albumErr?.message || albumErr);
            }
          }
        }

        const v2Result = { tracks: v2Tracks };
        if (currentUserId && v2Tracks.length > 0) {
          setPersonalDataCache(
            currentUserId,
            cacheKey,
            v2Result,
            PERSONAL_CACHE_TTL_MS,
          );
        }
        return res.status(200).json(v2Result);
      } catch (v2Error: any) {
        if (
          process.env.SOUNDCLOUDY_DEBUG_PLAYLISTS === "1" ||
          process.env.SOUNDCLOUDY_DEBUG_ALL === "1"
        ) {
          console.warn("Playlist v2 fallback failed:", {
            resourceId: numericId,
            status: v2Error.response?.status ?? null,
            message: v2Error.message,
          });
        }

        const userIdParam = Array.isArray(req.query.userId)
          ? req.query.userId[0]
          : Array.isArray(req.query.user_id)
            ? req.query.user_id[0]
            : (req.query.userId || req.query.user_id || "");

        if (userIdParam && effectiveClientId) {
          try {
            const hydratedTracks = await hydrateAlbumFromUserAlbums({
              userId: String(userIdParam),
              albumId: String(numericId),
              authHeader: auth.headerValue,
              clientId: effectiveClientId,
              appVersion: v2AppVersion,
              appLocale: v2AppLocale,
              secretToken: secretToken ? String(secretToken) : undefined,
            });
            if (hydratedTracks.length > 0) {
              const albumResult = { tracks: hydratedTracks };
              if (currentUserId) {
                setPersonalDataCache(currentUserId, cacheKey, albumResult, PERSONAL_CACHE_TTL_MS);
              }
              return res.status(200).json(albumResult);
            }
          } catch (albumErr: any) {
            console.warn("Album fallback in catch(v2Error) failed:", {
              status: albumErr?.response?.status ?? null,
              message: albumErr?.message ?? String(albumErr),
            });
          }
        }

        if (albumPermalink) {
          try {
            const resolveRes = await axios.get("https://api.soundcloud.com/resolve", {
              params: {
                url: albumPermalink,
                ...(secretToken ? { secret_token: secretToken } : {}),
              },
              headers: {
                Authorization: auth?.headerValue ?? "",
                "User-Agent": browserUserAgent,
                ...(req.headers.cookie ? { Cookie: req.headers.cookie } : {}),
              },
              timeout: 10000,
            });
            const resolved = resolveRes.data;
            const resolvedTracks = Array.isArray(resolved?.tracks) ? resolved.tracks : [];
            if (resolvedTracks.length > 0) {
              const resolvedResult = { tracks: resolvedTracks };
              if (currentUserId) {
                setPersonalDataCache(
                  currentUserId,
                  cacheKey,
                  resolvedResult,
                  PERSONAL_CACHE_TTL_MS,
                );
              }
              return res.status(200).json(resolvedResult);
            }
          } catch {
            // Fall through to inaccessible response
          }
        }

        if (albumPermalink) {
          try {
            const pageRes = await axios.get<string>(albumPermalink, {
              headers: {
                "User-Agent": browserUserAgent,
                Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                ...(req.headers.cookie ? { Cookie: req.headers.cookie } : {}),
              },
              responseType: "text",
              timeout: 10000,
            });

            const html = typeof pageRes.data === "string" ? pageRes.data : "";
            const hydrationMatch = html.match(
              /window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);\s*<\/script>/i,
            );

            if (hydrationMatch) {
              const hydration = JSON.parse(hydrationMatch[1]);
              const playlistEntry = Array.isArray(hydration)
                ? hydration.find((item: any) => item?.hydratable === "playlist")
                : null;
              const hydratedTracks = Array.isArray(playlistEntry?.data?.tracks)
                ? playlistEntry.data.tracks
                : [];

              const fullTracks: any[] = [];
              const stubUrls: string[] = [];
              const stubIds: Array<string | number> = [];
              const seenKeys = new Set<string | number>();

              for (const t of hydratedTracks) {
                const key = t?.urn ?? t?.id;
                if (key !== undefined && seenKeys.has(key)) continue;

                const hasPlayableShape =
                  Boolean(t?.title) &&
                  (Array.isArray(t?.media?.transcodings) || Boolean(t?.stream_url));

                if (hasPlayableShape) {
                  if (key !== undefined) seenKeys.add(key);
                  fullTracks.push(t);
                } else if (typeof t?.permalink_url === "string" && t.permalink_url) {
                  stubUrls.push(t.permalink_url);
                } else if (t?.id !== undefined && t?.id !== null) {
                  stubIds.push(t.id);
                }
              }

              if (stubIds.length > 0) {
                try {
                  const idsRes = await axios.get("https://api.soundcloud.com/tracks", {
                    params: { ids: stubIds.slice(0, 60).join(",") },
                    headers: {
                      Authorization: auth?.headerValue ?? "",
                      "User-Agent": browserUserAgent,
                    },
                    timeout: 8000,
                  });
                  const fetchedTracks = Array.isArray(idsRes.data) ? idsRes.data : [];
                  for (const trackData of fetchedTracks) {
                    if (trackData?.kind !== "track") continue;
                    const key = trackData.urn ?? trackData.id;
                    if (key !== undefined && seenKeys.has(key)) continue;
                    if (key !== undefined) seenKeys.add(key);
                    fullTracks.push(trackData);
                  }
                } catch {
                  // Continue with any fullTracks/stubUrls we have
                }
              }

              if (stubUrls.length > 0) {
                const concurrency = 4;
                for (let i = 0; i < Math.min(stubUrls.length, 60); i += concurrency) {
                  const batch = stubUrls.slice(i, i + concurrency);
                  const results = await Promise.allSettled(
                    batch.map((trackUrl) =>
                      axios.get("https://api.soundcloud.com/resolve", {
                        params: { url: trackUrl },
                        headers: {
                          Authorization: auth?.headerValue ?? "",
                          "User-Agent": browserUserAgent,
                        },
                        timeout: 8000,
                      }),
                    ),
                  );

                  for (const resItem of results) {
                    if (resItem.status !== "fulfilled") continue;
                    const trackData = resItem.value?.data;
                    if (trackData?.kind !== "track") continue;
                    const key = trackData.urn ?? trackData.id;
                    if (key !== undefined && seenKeys.has(key)) continue;
                    if (key !== undefined) seenKeys.add(key);
                    fullTracks.push(trackData);
                  }
                }
              }

              if (fullTracks.length > 0) {
                const hydratedResult = { tracks: fullTracks };
                if (currentUserId) {
                  setPersonalDataCache(
                    currentUserId,
                    cacheKey,
                    hydratedResult,
                    PERSONAL_CACHE_TTL_MS,
                  );
                }
                return res.status(200).json(hydratedResult);
              }
            }
          } catch {
            // Fall through to inaccessible response
          }
        }

        const fallbackResult = {
          tracks: [],
          inaccessible: true,
        };
        return res.status(200).json(fallbackResult);
      }
    }

    console.error(
      "Playlist error:",
      error.response?.status,
      error.response?.data,
      error.message,
      {
        resourceType: isSystemPlaylist ? "system-playlist" : "playlist",
        resourceId,
      },
    );

    res.status(error.response?.status || 500).json({
      error: "Failed to fetch playlist",
      tracks: [],
      resourceType: isSystemPlaylist ? "system-playlist" : "playlist",
      resourceUrn: resourceId,
    });
  }
}
