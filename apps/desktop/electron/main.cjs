const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  dialog,
  globalShortcut,
  nativeImage,
  ipcMain,
  shell,
} = require("electron");
const fs = require("fs");
const path = require("path");
const http = require("http");
const os = require("os");
const { spawn } = require("child_process");
const { createHash } = require("crypto");
const { autoUpdater } = require("electron-updater");

let mainWindow = null;
let soundCloudLoginWindow = null;
let tray = null;
let isQuitting = false;
let serverProcess = null;
let updatePreferences = { checkOnStartup: true, automaticUpdates: true };
let latestUpdateEvent = { status: "idle" };
let updateCheckSource = "startup";
let availableUpdateInfo = null;
const PROTOCOL = "soundcloudy";
const HISTORY_COOKIE_FILENAME = "soundcloud-history-cookies.json";
const UPDATE_PREFERENCES_FILENAME = "update-preferences.json";

const PORT = 3000;
const DEV_URL = "http://localhost:3000";
const REMOTE_API_URL =
  process.env.NEXT_PUBLIC_API_URL || "https://soundcloudy-app.onrender.com";
const REMOTE_SOCKET_URL =
  process.env.NEXT_PUBLIC_SOCKET_URL || REMOTE_API_URL;
let soundCloudWebRequestQueue = Promise.resolve();
let cachedSoundCloudWebApiCredentials = null;
const SOUNDCLOUD_WEB_CREDENTIALS_FILENAME = "sc-credentials.json";

const withSoundCloudWebRequestLock = (operation) => {
  const currentOperation = soundCloudWebRequestQueue.then(
    operation,
    operation,
  );
  soundCloudWebRequestQueue = currentOperation.then(
    () => undefined,
    () => undefined,
  );
  return currentOperation;
};

const getSoundCloudWebApiCredentials = () => {
  if (cachedSoundCloudWebApiCredentials) {
    return cachedSoundCloudWebApiCredentials;
  }
  try {
    const credentialsPath = path.join(
      app.getPath("userData"),
      SOUNDCLOUD_WEB_CREDENTIALS_FILENAME,
    );
    const saved = JSON.parse(fs.readFileSync(credentialsPath, "utf8"));
    if (
      typeof saved?.clientId === "string" &&
      typeof saved?.appVersion === "string" &&
      typeof saved?.timestamp === "number" &&
      Date.now() - saved.timestamp < 7 * 86400000
    ) {
      cachedSoundCloudWebApiCredentials = {
        clientId: saved.clientId,
        appVersion: saved.appVersion,
        appLocale:
          typeof saved.appLocale === "string" ? saved.appLocale : "en",
        dataDomeClientId:
          typeof saved.dataDomeClientId === "string"
            ? saved.dataDomeClientId
            : null,
        userAgent:
          typeof saved.userAgent === "string" ? saved.userAgent : null,
      };
      return cachedSoundCloudWebApiCredentials;
    }
  } catch (_error) {
    // The credentials are refreshed from the live Discover request.
  }
  return null;
};

const saveSoundCloudWebApiCredentials = (credentials) => {
  cachedSoundCloudWebApiCredentials = credentials;
  try {
    const credentialsPath = path.join(
      app.getPath("userData"),
      SOUNDCLOUD_WEB_CREDENTIALS_FILENAME,
    );
    fs.writeFileSync(
      credentialsPath,
      JSON.stringify({ ...credentials, timestamp: Date.now() }),
      "utf8",
    );
  } catch (error) {
    console.warn("Could not persist SoundCloud web API configuration", {
      message: error instanceof Error ? error.message : String(error),
    });
  }
};

const getHistoryCookiePath = () =>
  path.join(app.getPath("userData"), HISTORY_COOKIE_FILENAME);

const sendPlayerToggle = () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(
    "window.dispatchEvent(new CustomEvent('player-toggle'))",
  );
};

const getLocalAuthBaseUrl = () =>
  app.isPackaged ? `http://127.0.0.1:${PORT}` : DEV_URL;

const getLocalAuthToken = async () => {
  try {
    const cookies =
      await require("electron").session.defaultSession.cookies.get({
        name: "soundcloud_token",
        url: getLocalAuthBaseUrl(),
      });
    return cookies?.[0]?.value || null;
  } catch (_error) {
    return null;
  }
};

const decodeJwtPayload = (token) => {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (_error) {
    return null;
  }
};

const getOAuthClientId = (token) => {
  const claims = decodeJwtPayload(token);
  return typeof claims?.client_id === "string" ? claims.client_id : null;
};

const getCredentialFingerprint = (token) =>
  createHash("sha256").update(token).digest("hex").slice(0, 12);

const getTokenDebugInfo = (token) => {
  const claims = decodeJwtPayload(token);
  return {
    fingerprint: typeof token === "string" && token ? getCredentialFingerprint(token) : null,
    jti: typeof claims?.jti === "string" ? claims.jti : null,
    clientId: typeof claims?.client_id === "string" ? claims.client_id : null,
    userUrn: typeof claims?.user_urn === "string" ? claims.user_urn : null,
    exp: typeof claims?.exp === "number" ? claims.exp : null,
  };
};

const fetchPlayHistoryFromWebsiteApi = async (
  webToken,
  credentials,
  requestedLimit,
) => {
  const limit = Math.max(
    1,
    Math.min(1000, Math.floor(Number(requestedLimit) || 100)),
  );
  const firstPage = new URL(
    "https://api-v2.soundcloud.com/me/play-history/tracks",
  );
  firstPage.search = new URLSearchParams({
    client_id: credentials.clientId,
    limit: "25",
    offset: "0",
    linked_partitioning: "1",
    app_version: credentials.appVersion,
    app_locale: credentials.appLocale || "en",
  }).toString();

  const headers = {
    Authorization: `OAuth ${webToken}`,
    "X-Client-Id": credentials.clientId,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Device-Locale": credentials.appLocale || "en",
    "Cache-Control": "no-cache, no-store",
    Origin: "https://soundcloud.com",
    Referer: "https://soundcloud.com/you/history",
    ...(credentials.dataDomeClientId
      ? { "X-Datadome-ClientId": credentials.dataDomeClientId }
      : {}),
    "User-Agent":
      credentials.userAgent ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
  };
  const items = [];
  const visitedUrls = new Set();
  let nextUrl = firstPage.toString();
  let pageCount = 0;

  while (nextUrl && items.length < limit && pageCount < 40) {
    const pageUrl = new URL(nextUrl, firstPage);
    if (
      pageUrl.origin !== firstPage.origin ||
      pageUrl.pathname !== firstPage.pathname ||
      visitedUrls.has(pageUrl.toString())
    ) {
      throw new Error("SoundCloud returned an unexpected history page URL");
    }
    visitedUrls.add(pageUrl.toString());
    pageCount += 1;

    const response = await fetch(pageUrl, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        data?.message || `SoundCloud history request failed (${response.status})`,
      );
    }
    if (!Array.isArray(data?.collection)) {
      throw new Error("SoundCloud returned an unexpected play-history response");
    }
    for (const entry of data.collection) {
      const track = entry?.track;
      if (!track?.id || !track?.title) continue;
      items.push({ ...track, played_at: entry.played_at ?? null });
      if (items.length >= limit) break;
    }
    nextUrl =
      typeof data.next_href === "string" && data.next_href
        ? data.next_href
        : null;
  }

  console.info("[SoundCloud] Loaded listening history from website endpoint", {
    count: items.length,
    requestedLimit: limit,
    pageCount,
    canLoadMore: Boolean(nextUrl),
  });
  return {
    items,
    source: "play-history",
    canLoadMore: Boolean(nextUrl),
    status: 200,
  };
};

const fetchPlayHistoryViaWebSessionUnlocked = async (requestedLimit = 100) => {
  const session = require("electron").session.fromPartition(
    DISCOVER_SESSION_PARTITION,
  );
  const cookieSets = await Promise.all([
    session.cookies.get({ url: "https://soundcloud.com/" }),
    session.cookies.get({ url: "https://api-v2.soundcloud.com/" }),
  ]);
  const webTokenCookie = cookieSets
    .flat()
    .find(
      (cookie) =>
        cookie.name === "oauth_token" &&
        cookie.value &&
        (!cookie.expirationDate || cookie.expirationDate > Date.now() / 1000),
    );

  const savedCredentials = getSoundCloudWebApiCredentials();
  if (!webTokenCookie?.value) {
    return { error: "The SoundCloud web session is not signed in." };
  }
  if (!savedCredentials) {
    return {
      error:
        "SoundCloud web API configuration is not available yet. Open Discover and retry.",
    };
  }

  console.info("[SoundCloud] fetchPlayHistoryViaWebSessionUnlocked auth", {
    ...getTokenDebugInfo(webTokenCookie.value),
    credentialClientId: savedCredentials.clientId || null,
    hasDataDomeClientId: Boolean(savedCredentials.dataDomeClientId),
    appVersion: savedCredentials.appVersion || null,
  });

  try {
    return await fetchPlayHistoryFromWebsiteApi(
      webTokenCookie.value,
      savedCredentials,
      requestedLimit,
    );
  } catch (error) {
    return {
      error: "Failed to fetch SoundCloud listening history",
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

const fetchPlayHistoryViaWebSession = (requestedLimit = 100) =>
  withSoundCloudWebRequestLock(() =>
    fetchPlayHistoryViaWebSessionUnlocked(requestedLimit),
  );

const recordPlayHistoryViaWebSession = async (trackId, contextUrn) => {
  const normalizedTrackId = String(trackId || "").trim();
  if (!/^\d+$/.test(normalizedTrackId)) {
    return { success: false, error: "A valid track ID is required" };
  }

  const ctx = await getWebSessionContext();
  if (ctx.error) return { success: false, error: ctx.error, missingSession: true };

  const makeUrl = (pathname) => {
    const url = new URL(pathname);
    url.search = new URLSearchParams({
      client_id: ctx.credentials.clientId,
      app_version: ctx.credentials.appVersion,
      app_locale: ctx.credentials.appLocale || "en",
    }).toString();
    return url.toString();
  };

  const postPlayHistory = async (pathname, body) => {
    const requestUrl = makeUrl(pathname);
    const response = await ctx.session.fetch(requestUrl, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        ...ctx.baseHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const responseBody = await response.text().catch(() => "");
    const debugHeaders =
      isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")
        ? {
            "x-dd-b": response.headers.get("x-dd-b"),
            "x-datadome-clientid": response.headers.get("x-datadome-clientid"),
            "set-cookie": response.headers.get("set-cookie"),
          }
        : undefined;
    return {
      requestUrl,
      status: response.status,
      ok: response.ok,
      responseBody,
      responseBodyTruncated:
        responseBody.length > 1000
          ? `${responseBody.slice(0, 1000)}...[truncated]`
          : responseBody,
      debugHeaders,
    };
  };

  let requestUrl = null;
  try {
    const body = {
      track_urn: `soundcloud:tracks:${normalizedTrackId}`,
    };
    if (typeof contextUrn === "string" && contextUrn.trim()) {
      body.context_urn = contextUrn.trim();
    }

    const authDebug = {
      ...getTokenDebugInfo(ctx.token),
      credentialClientId: ctx.credentials?.clientId || null,
      appVersion: ctx.credentials?.appVersion || null,
      hasDataDomeClientId: Boolean(ctx.credentials?.dataDomeClientId),
      hasDataDomeHeader: Boolean(ctx.baseHeaders?.["X-Datadome-ClientId"]),
      headerNames: Object.keys(ctx.baseHeaders || {}),
    };
    console.info("[SoundCloud] recordPlayHistoryViaWebSession auth", authDebug);

    // Required by SoundCloud web flow (see patrickkfkan/soundcloud-fetch addToPlayHistory):
    // send a "play" event first (needs web-session cookies), then POST /me/play-history.
    let playEventResult = null;
    try {
      playEventResult = await sendPlayEventViaWebSession(ctx, normalizedTrackId, contextUrn);
      if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
        console.info("[SoundCloud] recordPlayHistory play-event result", {
          trackId: normalizedTrackId,
          contextUrn: contextUrn || null,
          ...playEventResult,
        });
      } else if (!playEventResult?.ok) {
        console.warn("[SoundCloud] recordPlayHistory play-event failed", {
          trackId: normalizedTrackId,
          status: playEventResult?.status,
          step: playEventResult?.step,
          error: playEventResult?.error,
        });
      }
    } catch (playEventError) {
      const message = playEventError instanceof Error ? playEventError.message : String(playEventError);
      playEventResult = { ok: false, step: "exception", error: message };
      if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
        console.warn("[SoundCloud] recordPlayHistory play-event exception", {
          trackId: normalizedTrackId,
          contextUrn: contextUrn || null,
          message,
        });
      } else {
        console.warn("[SoundCloud] recordPlayHistory play-event exception", {
          trackId: normalizedTrackId,
          message,
        });
      }
    }

    requestUrl = makeUrl("https://api-v2.soundcloud.com/me/play-history");
    const webContentsLookup = getSoundCloudWebContentsForFetch(ctx.session);
    const soundCloudWebContents = webContentsLookup.webContents;
    console.info("[SoundCloud] recordPlayHistory webContents candidates", {
      trackId: normalizedTrackId,
      ...webContentsLookup.debug,
    });

    let primary;
    let transport = "session.fetch";
    let webContentsSource = "session.fetch";

    if (soundCloudWebContents) {
      transport = "webContents";
      webContentsSource = "existing";
      try {
        const payload = {
          url: requestUrl,
          body,
          headers: {
            Authorization: ctx.baseHeaders.Authorization,
            Accept: ctx.baseHeaders.Accept,
            "Content-Type": "application/json",
            "X-Client-Id": ctx.baseHeaders["X-Client-Id"],
            "Accept-Language": ctx.baseHeaders["Accept-Language"],
            "Device-Locale": ctx.baseHeaders["Device-Locale"],
            ...(ctx.baseHeaders["X-Datadome-ClientId"]
              ? { "X-Datadome-ClientId": ctx.baseHeaders["X-Datadome-ClientId"] }
              : {}),
          },
        };
        const result = await soundCloudWebContents.executeJavaScript(
          `(async () => {
            const payload = ${JSON.stringify(payload)};
            const debug = ${isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY") ? "true" : "false"};
            const response = await fetch(payload.url, {
              method: "POST",
              credentials: "include",
              cache: "no-store",
              headers: payload.headers,
              body: JSON.stringify(payload.body),
            });
            const responseBody = await response.text().catch(() => "");
            return {
              ok: response.ok,
              status: response.status,
              responseBody,
              debugHeaders: debug ? {
                "x-dd-b": response.headers.get("x-dd-b"),
                "x-datadome-clientid": response.headers.get("x-datadome-clientid"),
                "set-cookie": response.headers.get("set-cookie"),
              } : undefined,
            };
          })()`,
          true,
        );
        primary = {
          requestUrl,
          status: Number(result?.status) || 0,
          ok: Boolean(result?.ok),
          responseBody: typeof result?.responseBody === "string" ? result.responseBody : "",
          responseBodyTruncated:
            typeof result?.responseBody === "string" && result.responseBody.length > 1000
              ? `${result.responseBody.slice(0, 1000)}...[truncated]`
              : typeof result?.responseBody === "string"
                ? result.responseBody
                : "",
          debugHeaders: result?.debugHeaders || undefined,
        };
      } catch (webContentsError) {
        console.warn("[SoundCloud] recordPlayHistory webContents fetch failed, falling back to session.fetch", {
          trackId: normalizedTrackId,
          message:
            webContentsError instanceof Error
              ? webContentsError.message
              : String(webContentsError),
        });
        primary = await postPlayHistory("https://api-v2.soundcloud.com/me/play-history", body);
        transport = "session.fetch";
        webContentsSource = "session.fetch-fallback";
      }
    } else {
      primary = await postPlayHistory("https://api-v2.soundcloud.com/me/play-history", body);
    }

    console.info("[SoundCloud] recordPlayHistory transport", {
      trackId: normalizedTrackId,
      transport,
      webContentsSource,
      status: primary.status,
      selectedWebContentsUrl: soundCloudWebContents?.getURL?.() || null,
    });

    if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
      console.info("[SoundCloud] recordPlayHistory response headers", {
        trackId: normalizedTrackId,
        transport,
        status: primary.status,
        headers: primary.debugHeaders || null,
      });
    }

    const logPayload = {
      trackId: normalizedTrackId,
      url: primary.requestUrl,
      status: primary.status,
      transport,
      webContentsSource,
      requestBody: body,
      responseBody: primary.responseBodyTruncated,
      auth: authDebug,
    };

    if (!primary.ok) {
      console.warn("[SoundCloud] recordPlayHistoryViaWebSession failed", logPayload);
      return {
        success: false,
        status: primary.status,
        error:
          primary.responseBody ||
          `SoundCloud rejected the play report (${primary.status})`,
      };
    }

    console.info("[SoundCloud] recordPlayHistoryViaWebSession ok", logPayload);

    // Debug-only read-after-write verification (enable with SOUNDCLOUDY_DEBUG_PLAY_HISTORY=1).
    if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
      try {
        const userId = await getWebSessionUserId(ctx).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn("[SoundCloud] recordPlayHistory read-after-write userId lookup failed", {
            trackId: normalizedTrackId,
            message,
          });
          return null;
        });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const readUrl = makeUrl("https://api-v2.soundcloud.com/me/play-history/tracks");
        const readResponse = await ctx.session.fetch(readUrl, {
          method: "GET",
          credentials: "include",
          cache: "no-store",
          headers: ctx.baseHeaders,
          signal: AbortSignal.timeout(15000),
        });
        const readBodyText = await readResponse.text().catch(() => "");
        let readBody = null;
        try {
          readBody = readBodyText ? JSON.parse(readBodyText) : null;
        } catch {
          readBody = null;
        }
        const collection = Array.isArray(readBody?.collection) ? readBody.collection : [];
        console.info("[SoundCloud] recordPlayHistory read-after-write", {
          trackId: normalizedTrackId,
          userId,
          readStatus: readResponse.status,
          topTrackIds: collection
            .slice(0, 5)
            .map((entry) => entry?.track?.id ?? entry?.track_id ?? entry?.id ?? null),
          topPlayedAts: collection.slice(0, 5).map((entry) => entry?.played_at ?? null),
          readBodyPreview: readBody == null ? readBodyText.slice(0, 500) : undefined,
        });
      } catch (readError) {
        console.warn("[SoundCloud] recordPlayHistory read-after-write error", {
          trackId: normalizedTrackId,
          message: readError instanceof Error ? readError.message : String(readError),
        });
      }
    }

    return { success: true, status: primary.status };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn("[SoundCloud] recordPlayHistoryViaWebSession error", {
      trackId: normalizedTrackId,
      url: requestUrl,
      message,
    });
    return {
      success: false,
      error: message,
    };
  }
};

const reportPlayViaWebSession = async (trackId) =>
  recordPlayHistoryViaWebSession(trackId);

let cachedWebUserId = { token: null, userId: null };
let cachedWebEventContext = { token: null, value: null, expiresAt: 0 };

const isDebugEnabled = (flagName) =>
  process.env.SOUNDCLOUDY_DEBUG_ALL === "1" || process.env[flagName] === "1";

const getCookieValue = async (session, name, urls) => {
  for (const url of urls) {
    const cookies = await session.cookies.get({ name, url }).catch(() => []);
    const match = (cookies || []).find(
      (cookie) =>
        typeof cookie?.value === "string" &&
        cookie.value &&
        (!cookie.expirationDate || cookie.expirationDate > Date.now() / 1000),
    );
    if (match?.value) return match.value;
  }
  return null;
};

const getWebSessionEventContext = async (ctx) => {
  const now = Date.now();
  if (
    cachedWebEventContext.token === ctx.token &&
    cachedWebEventContext.value &&
    cachedWebEventContext.expiresAt > now
  ) {
    return cachedWebEventContext.value;
  }

  const normalizeWebSessionValue = (value) => {
    if (typeof value !== "string") return null;
    let v = value.trim();
    if (!v) return null;
    for (let i = 0; i < 2; i++) {
      if (!/%[0-9A-Fa-f]{2}/.test(v) && !(v.startsWith('"') && v.endsWith('"'))) break;
      let changed = false;
      if (v.startsWith('"') && v.endsWith('"')) {
        v = v.slice(1, -1);
        changed = true;
      }
      if (/%[0-9A-Fa-f]{2}/.test(v)) {
        try {
          const decoded = decodeURIComponent(v);
          if (decoded !== v) {
            v = decoded;
            changed = true;
          }
        } catch (_error) {
          // keep current value
        }
      }
      if (!changed) break;
    }
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    v = v.trim();
    return v || null;
  };

  const urls = ["https://soundcloud.com/", "https://api-v2.soundcloud.com/"];
  let [anonymousId, trackingUserIdRaw, sessionCookie] = await Promise.all([
    getCookieValue(ctx.session, "sc_anonymous_id", urls),
    getCookieValue(ctx.session, "sc_tracking_user_id", urls),
    getCookieValue(ctx.session, "sc_session", urls),
  ]);
  anonymousId = normalizeWebSessionValue(anonymousId);

  const parseSessionId = (value) => {
    if (typeof value !== "string" || !value) return { id: null, reason: "empty" };
    const candidates = [];
    const pushCandidate = (v) => {
      if (typeof v === "string" && v && !candidates.includes(v)) candidates.push(v);
    };
    pushCandidate(value);
    try { pushCandidate(decodeURIComponent(value)); } catch (_e) {}
    // Some cookie stores wrap JSON in quotes.
    if (value.startsWith('"') && value.endsWith('"')) {
      pushCandidate(value.slice(1, -1));
      try { pushCandidate(decodeURIComponent(value.slice(1, -1))); } catch (_e) {}
    }

    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed.id === "string" && parsed.id) {
          return { id: parsed.id, reason: "json.id" };
        }
        // Rare case: cookie is a JSON string containing the id itself.
        if (typeof parsed === "string" && parsed) {
          return { id: parsed, reason: "json-string" };
        }
      } catch (_error) {
        // ignore
      }
      // Last resort: extract id field from a JSON-like blob without full parse.
      const m = candidate.match(/"id"\s*:\s*"([^"]+)"/);
      if (m && m[1]) return { id: m[1], reason: "regex-id" };
    }
    return { id: null, reason: "unparsed", candidateCount: candidates.length };
  };

  let sessionIdParse = parseSessionId(sessionCookie);

  if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
    const cookieNameSets = await Promise.all(
      urls.map(async (url) => {
        const cookies = await ctx.session.cookies.get({ url }).catch(() => []);
        return {
          url,
          names: Array.from(new Set((cookies || []).map((c) => c.name).filter(Boolean))).sort(),
        };
      }),
    );
    console.info("[SoundCloud] recordPlayHistory web-session cookie names", {
      cookieNameSets,
      hasAnonymousId: Boolean(anonymousId),
      hasTrackingUserId: Boolean(trackingUserIdRaw),
      hasSessionCookie: Boolean(sessionCookie),
      scSessionParse: sessionIdParse.id ? { ok: true, reason: sessionIdParse.reason } : sessionIdParse,
    });
  }

  let sessionId = normalizeWebSessionValue(sessionIdParse.id);

  let user = normalizeWebSessionValue(trackingUserIdRaw);

  let analyticsId = null;
  try {
    const pageResponse = await ctx.session.fetch("https://soundcloud.com/", {
      credentials: "include",
      cache: "no-store",
      headers: {
        "User-Agent":
          ctx.credentials?.userAgent ||
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      signal: AbortSignal.timeout(10000),
    });
    const pageHtml = await pageResponse.text().catch(() => "");
    const match = pageHtml.match(/"analytics_id":"([^"]+)"/);
    if (match && match[1]) analyticsId = normalizeWebSessionValue(match[1]);
  } catch (_error) {
    analyticsId = null;
  }

  // Some sessions don't expose sc_session cookie to Electron cookie API; re-check after homepage fetch.
  if (!sessionId) {
    sessionCookie = await getCookieValue(ctx.session, "sc_session", urls);
    sessionIdParse = parseSessionId(sessionCookie);
    sessionId = normalizeWebSessionValue(sessionIdParse.id);
  }

  // Fallbacks: OAuth JWT sid claim, then a generated session id.
  let sessionIdSource = sessionId ? "cookie" : null;
  if (!sessionId) {
    const claims = decodeJwtPayload(ctx.token);
    const sid = typeof claims?.sid === "string" ? claims.sid : null;
    if (sid) {
      sessionId = sid;
      sessionIdSource = "oauth-jwt-sid";
    }
  }
  if (!sessionId) {
    sessionId = `scy-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    sessionIdSource = "generated";
  }

  if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
    console.info("[SoundCloud] recordPlayHistory event context resolved", {
      hasAnonymousId: Boolean(anonymousId),
      hasTrackingUserId: Boolean(user),
      hasAnalyticsId: Boolean(analyticsId),
      sessionIdSource,
      sessionIdLength: sessionId ? sessionId.length : 0,
      scSessionParse: sessionIdParse.id ? { ok: true, reason: sessionIdParse.reason } : sessionIdParse,
    });
  }

  const missing = [];
  if (!ctx.token) missing.push("authToken");
  if (!anonymousId) missing.push("anonymousId");
  if (!user) missing.push("user");
  if (!analyticsId) missing.push("analyticsId");
  if (missing.length > 0) {
    throw new Error(`Missing SoundCloud web play-event context: ${missing.join(", ")}`);
  }

  const value = {
    authToken: ctx.token,
    anonymousId,
    clientId: 46941,
    sessionId,
    user,
    analyticsId,
  };
  cachedWebEventContext = { token: ctx.token, value, expiresAt: now + 5 * 60 * 1000 };
  return value;
};

const sendPlayEventViaWebSession = async (ctx, trackId, contextUrn) => {
  const normalizedTrackId = String(trackId || "").trim();
  if (!/^\d+$/.test(normalizedTrackId)) {
    return { ok: false, status: 0, step: "validate-track", error: "A valid track ID is required" };
  }
  const trackUrl = new URL(`https://api-v2.soundcloud.com/tracks/${encodeURIComponent(normalizedTrackId)}`);
  trackUrl.search = new URLSearchParams({
    client_id: ctx.credentials.clientId,
    app_version: ctx.credentials.appVersion,
    app_locale: ctx.credentials.appLocale || "en",
  }).toString();

  const trackResponse = await ctx.session.fetch(trackUrl.toString(), {
    credentials: "include",
    cache: "no-store",
    headers: ctx.baseHeaders,
    signal: AbortSignal.timeout(15000),
  });
  const trackBodyText = await trackResponse.text().catch(() => "");
  let track = null;
  try {
    track = trackBodyText ? JSON.parse(trackBodyText) : null;
  } catch (_error) {
    track = null;
  }
  if (!trackResponse.ok || !track) {
    return {
      ok: false,
      status: trackResponse.status,
      step: "fetch-track",
      responseBody: trackBodyText.slice(0, 500),
    };
  }

  const eventContext = await getWebSessionEventContext(ctx);
  const transcoding = Array.isArray(track?.media?.transcodings)
    ? track.media.transcodings[0] || null
    : null;
  const trackUrn = track?.urn || `soundcloud:tracks:${trackId}`;
  const trackAuthorization = track?.track_authorization || track?.media?.track_authorization || null;
  const trackOwner = track?.user?.urn || null;
  if (!trackUrn || !trackAuthorization || !trackOwner) {
    return {
      ok: false,
      status: 0,
      step: "build-event",
      error: "Incomplete track data for play event",
      details: {
        hasTrackUrn: Boolean(trackUrn),
        hasTrackAuthorization: Boolean(trackAuthorization),
        hasTrackOwner: Boolean(trackOwner),
      },
    };
  }

  const ts = Date.now();
  const payload = {
    events: [
      {
        event: "audio_performance",
        version: "v0.0.0",
        payload: {
          type: "play",
          latency: 300 + Math.floor(Math.random() * 700),
          protocol: transcoding?.format?.protocol || undefined,
          preloaded: "no",
          app_state: "foreground",
          track_urn: trackUrn,
          preset: transcoding?.preset || undefined,
          quality: transcoding?.quality || undefined,
          entity_type: "soundcloud",
          anonymous_id: eventContext.anonymousId,
          ts,
          session_id: eventContext.sessionId,
          analytics_id: eventContext.analyticsId,
          app_version: ctx.credentials.appVersion || "0",
          user: eventContext.user,
        },
      },
      {
        event: "audio",
        version: "v1.27.17",
        payload: {
          track_length: typeof transcoding?.duration === "number" ? transcoding.duration : undefined,
          track_authorization: trackAuthorization,
          player_type: "MaestroHLSMSE",
          preset: transcoding?.preset || undefined,
          quality: transcoding?.quality || undefined,
          app_state: "foreground",
          action: "play",
          trigger: "manual",
          track: trackUrn,
          track_owner: trackOwner,
          playhead_position: 0,
          anonymous_id: eventContext.anonymousId,
          client_id: eventContext.clientId,
          ts,
          session_id: eventContext.sessionId,
          analytics_id: eventContext.analyticsId,
          app_version: ctx.credentials.appVersion || "0",
          user: eventContext.user,
        },
      },
    ],
    auth_token: eventContext.authToken,
  };

  const eventUrl = new URL("https://api-v2.soundcloud.com/me");
  eventUrl.search = new URLSearchParams({
    client_id: ctx.credentials.clientId,
  }).toString();

  const eventHeaders = {
    ...ctx.baseHeaders,
    Accept: "*/*",
    // NOTE: soundcloud-fetch uses text/plain;charset=UTF-8; testing application/json per debug request.
    "Content-Type": "application/json",
  };

  if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")) {
    const redact = (obj) => {
      if (!obj || typeof obj !== "object") return obj;
      const out = Array.isArray(obj) ? [] : {};
      for (const [k, v] of Object.entries(obj)) {
        if (/token|authorization|cookie/i.test(k)) {
          out[k] = typeof v === "string" ? `<redacted len=${v.length}>` : "<redacted>";
        } else if (v && typeof v === "object") {
          out[k] = redact(v);
        } else {
          out[k] = v;
        }
      }
      return out;
    };
    const redactedPayload = redact(payload);
    console.info("[SoundCloud] recordPlayHistory play-event request", {
      trackId: normalizedTrackId,
      url: eventUrl.toString(),
      contentType: eventHeaders["Content-Type"],
      bodyShape: {
        keys: Object.keys(payload),
        auth_token_present: Boolean(payload.auth_token),
        eventCount: Array.isArray(payload.events) ? payload.events.length : 0,
        events: Array.isArray(payload.events)
          ? payload.events.map((e) => ({
              event: e?.event,
              version: e?.version,
              payloadKeys: e?.payload && typeof e.payload === "object" ? Object.keys(e.payload) : [],
            }))
          : [],
      },
      // Full redacted payload/events as JSON for debugging (no secrets).
      eventsRedactedJson: JSON.stringify(redactedPayload.events),
      bodyRedactedJson: JSON.stringify(redactedPayload),
    });
  }

  const eventResponse = await ctx.session.fetch(eventUrl.toString(), {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: eventHeaders,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const responseBody = await eventResponse.text().catch(() => "");
  const responseHeaders = isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY")
    ? {
        "content-type": eventResponse.headers.get("content-type"),
        "x-dd-b": eventResponse.headers.get("x-dd-b"),
        "x-datadome-clientid": eventResponse.headers.get("x-datadome-clientid"),
        "set-cookie": eventResponse.headers.get("set-cookie"),
      }
    : undefined;
  if (isDebugEnabled("SOUNDCLOUDY_DEBUG_PLAY_HISTORY") && eventResponse.status >= 400) {
    console.warn("[SoundCloud] recordPlayHistory play-event response headers (error)", {
      trackId: normalizedTrackId,
      status: eventResponse.status,
      headers: responseHeaders,
    });
  }
  return {
    ok: eventResponse.ok,
    status: eventResponse.status,
    step: "play-event",
    url: eventUrl.toString(),
    responseBody: responseBody.slice(0, 1000),
    ...(responseHeaders ? { responseHeaders } : {}),
  };
};

const getSoundCloudWebContentsForFetch = (session) => {
  const { webContents } = require("electron");
  const all = typeof webContents.getAllWebContents === "function"
    ? webContents.getAllWebContents()
    : [];
  const inspected = all.map((wc) => {
    let url = "";
    let destroyed = false;
    let sameSession = false;
    try {
      destroyed = !wc || wc.isDestroyed();
      sameSession = !destroyed && wc.session === session;
      url = !destroyed ? String(wc.getURL() || "") : "";
    } catch (error) {
      url = `<<getURL error: ${error instanceof Error ? error.message : String(error)}>>`;
    }
    return { url, destroyed, sameSession };
  });
  const candidates = inspected
    .filter(
      (entry) =>
        !entry.destroyed &&
        entry.sameSession &&
        /^https:\/\/([a-z0-9-]+\.)?soundcloud\.com\//i.test(entry.url),
    )
    .map((entry) => entry.url);

  const pick = (typeof webContents.getAllWebContents === "function"
    ? webContents.getAllWebContents()
    : []
  )
    .filter((wc) => {
      try {
        if (!wc || wc.isDestroyed()) return false;
        if (wc.session !== session) return false;
        const url = wc.getURL();
        return typeof url === "string" && /^https:\/\/([a-z0-9-]+\.)?soundcloud\.com\//i.test(url);
      } catch {
        return false;
      }
    })
    .sort((a, b) => {
      const score = (wc) => {
        const url = wc.getURL();
        if (url.startsWith("https://soundcloud.com/discover")) return 3;
        if (url.startsWith("https://soundcloud.com/")) return 2;
        return 1;
      };
      return score(b) - score(a);
    })[0] || null;

  return {
    webContents: pick,
    debug: {
      totalWebContents: inspected.length,
      sameSessionCount: inspected.filter((entry) => entry.sameSession && !entry.destroyed).length,
      soundCloudCandidateCount: candidates.length,
      soundCloudCandidateUrls: candidates.slice(0, 10),
      inspected: inspected.slice(0, 10),
    },
  };
};

const getWebSessionContext = async () => {
  const session = require("electron").session.fromPartition(
    DISCOVER_SESSION_PARTITION,
  );
  // Mirror Listening History: read oauth_token cookies directly from the
  // Discover/web session partition (no interactive login-window side effects).
  const cookieSets = await Promise.all([
    session.cookies.get({ url: "https://soundcloud.com/" }),
    session.cookies.get({ url: "https://api-v2.soundcloud.com/" }),
  ]);
  const webTokenCookie = cookieSets
    .flat()
    .find(
      (cookie) =>
        cookie.name === "oauth_token" &&
        cookie.value &&
        (!cookie.expirationDate || cookie.expirationDate > Date.now() / 1000),
    );
  let credentials = getSoundCloudWebApiCredentials();
  if (!webTokenCookie?.value) {
    return { error: "The SoundCloud web session is not signed in." };
  }
  if (!credentials) {
    return {
      error:
        "SoundCloud web API configuration is not available yet. Open Discover and retry.",
    };
  }

  let dataDomeClientId =
    typeof credentials.dataDomeClientId === "string" && credentials.dataDomeClientId
      ? credentials.dataDomeClientId
      : null;
  const dataDomeSource = dataDomeClientId ? "credentials" : "missing";
  if (!dataDomeClientId) {
    const dataDomeCookieSets = await Promise.all([
      session.cookies.get({ name: "datadome", url: "https://soundcloud.com/" }),
      session.cookies.get({
        name: "datadome",
        url: "https://api-v2.soundcloud.com/",
      }),
    ]);
    dataDomeClientId =
      dataDomeCookieSets
        .flat()
        .find(
          (cookie) =>
            typeof cookie?.value === "string" &&
            cookie.value &&
            (!cookie.expirationDate || cookie.expirationDate > Date.now() / 1000),
        )
        ?.value || null;
    if (dataDomeClientId) {
      // Use as an ephemeral fallback only; do not persist cookie-derived values.
      credentials = { ...credentials, dataDomeClientId };
      console.info("[SoundCloud] Using DataDome client id from web session cookie fallback (not persisted)", {
        length: dataDomeClientId.length,
      });
    } else {
      console.info("[SoundCloud] DataDome client id unavailable", {
        checkedCookieUrls: ["https://soundcloud.com/", "https://api-v2.soundcloud.com/"],
        credentialHasDataDomeClientId: Boolean(credentials?.dataDomeClientId),
      });
    }
  } else {
    console.info("[SoundCloud] Using saved DataDome client id from credentials", {
      source: dataDomeSource,
      length: dataDomeClientId.length,
    });
  }

  const baseHeaders = {
    Authorization: `OAuth ${webTokenCookie.value}`,
    Accept: "application/json, text/javascript, */*; q=0.1",
    "X-Client-Id": credentials.clientId,
    "Accept-Language": "en-US,en;q=0.9",
    "Device-Locale": credentials.appLocale || "en",
    Origin: "https://soundcloud.com",
    Referer: "https://soundcloud.com/",
    ...(dataDomeClientId ? { "X-Datadome-ClientId": dataDomeClientId } : {}),
  };
  return { session, token: webTokenCookie.value, credentials, baseHeaders };
};

const getWebSessionUserId = async (ctx) => {
  if (cachedWebUserId.token === ctx.token && cachedWebUserId.userId) {
    return cachedWebUserId.userId;
  }
  const url = new URL("https://api-v2.soundcloud.com/me");
  url.search = new URLSearchParams({
    client_id: ctx.credentials.clientId,
    app_version: ctx.credentials.appVersion,
    app_locale: ctx.credentials.appLocale || "en",
  }).toString();
  const response = await ctx.session.fetch(url.toString(), {
    credentials: "include",
    cache: "no-store",
    headers: ctx.baseHeaders,
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`SoundCloud web /me lookup failed (${response.status})`);
  }
  const user = await response.json();
  const userId = user?.id ? String(user.id) : null;
  if (!userId) throw new Error("SoundCloud web /me response omitted user id");
  cachedWebUserId = { token: ctx.token, userId };
  return userId;
};

const toggleLikeViaWebSession = async (trackId, like) => {
  const normalizedTrackId = String(trackId || "").trim();
  if (!/^\d+$/.test(normalizedTrackId)) {
    return { success: false, error: "A valid track ID is required." };
  }
  const ctx = await getWebSessionContext();
  if (ctx.error) return { success: false, error: ctx.error, missingSession: true };

  try {
    const userId = await getWebSessionUserId(ctx);
    const url = new URL(
      `https://api-v2.soundcloud.com/users/${encodeURIComponent(userId)}/track_likes/${encodeURIComponent(normalizedTrackId)}`,
    );
    url.search = new URLSearchParams({
      client_id: ctx.credentials.clientId,
      app_version: ctx.credentials.appVersion,
      app_locale: ctx.credentials.appLocale || "en",
    }).toString();
    const response = await ctx.session.fetch(url.toString(), {
      method: like ? "PUT" : "DELETE",
      credentials: "include",
      cache: "no-store",
      headers: ctx.baseHeaders,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      return {
        success: false,
        status: response.status,
        error: errorBody || `SoundCloud rejected the like update (${response.status})`,
      };
    }
    return { success: true, status: response.status };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const checkLikesViaWebSession = async (trackIdsInput) => {
  const raw = Array.isArray(trackIdsInput) ? trackIdsInput : [trackIdsInput];
  const trackIds = Array.from(
    new Set(
      raw
        .map((value) => Number(value))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ).slice(0, 200);
  if (trackIds.length === 0) {
    return { error: "Missing trackIds", likes: {} };
  }

  const ctx = await getWebSessionContext();
  if (ctx.error) return { error: ctx.error, missingSession: true, likes: {} };

  try {
    let likedSet = null;

    try {
      const idsUrl = new URL("https://api-v2.soundcloud.com/me/track_likes/ids");
      idsUrl.search = new URLSearchParams({
        client_id: ctx.credentials.clientId,
        app_version: ctx.credentials.appVersion,
        app_locale: ctx.credentials.appLocale || "en",
        limit: "5000",
      }).toString();
      const response = await ctx.session.fetch(idsUrl.toString(), {
        credentials: "include",
        cache: "no-store",
        headers: ctx.baseHeaders,
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        const ids = Array.isArray(data?.collection) ? data.collection : [];
        likedSet = new Set(
          ids.map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0),
        );
      }
    } catch {
      // Fall back to user track_likes collection below.
    }

    if (!likedSet) {
      const userId = await getWebSessionUserId(ctx);
      likedSet = new Set();
      let nextUrl = new URL(
        `https://api-v2.soundcloud.com/users/${encodeURIComponent(userId)}/track_likes`,
      );
      nextUrl.search = new URLSearchParams({
        client_id: ctx.credentials.clientId,
        app_version: ctx.credentials.appVersion,
        app_locale: ctx.credentials.appLocale || "en",
        limit: "200",
        linked_partitioning: "1",
      }).toString();

      let pageCount = 0;
      while (nextUrl && pageCount < 10) {
        pageCount += 1;
        const response = await ctx.session.fetch(nextUrl.toString(), {
          credentials: "include",
          cache: "no-store",
          headers: ctx.baseHeaders,
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) break;
        const data = await response.json().catch(() => ({}));
        const collection = Array.isArray(data)
          ? data
          : Array.isArray(data?.collection)
            ? data.collection
            : [];
        for (const item of collection) {
          const id = Number(item?.track?.id ?? item?.id);
          if (Number.isSafeInteger(id) && id > 0) likedSet.add(id);
        }
        const nextHref =
          typeof data?.next_href === "string" && data.next_href
            ? data.next_href
            : null;
        nextUrl = nextHref ? new URL(nextHref) : null;
        if (trackIds.every((id) => likedSet.has(id))) break;
      }
    }

    const likes = {};
    for (const id of trackIds) {
      likes[id] = likedSet.has(id);
    }
    return { likes, status: 200 };
  } catch (error) {
    return {
      likes: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const fetchLikesViaWebSession = async (requestUrl) => {
  const ctx = await getWebSessionContext();
  if (ctx.error) return { error: ctx.error, missingSession: true };

  try {
    const parsed = new URL(String(requestUrl || ""), "https://local.invalid");
    const nextHref = parsed.searchParams.get("nextHref");
    const limit = Math.max(1, Math.min(200, parseInt(parsed.searchParams.get("limit") || "50", 10) || 50));
    const offset = Math.max(0, parseInt(parsed.searchParams.get("offset") || "0", 10) || 0);

    let endpoint;
    if (nextHref) {
      const nextUrl = new URL(nextHref);
      if (nextUrl.origin !== "https://api-v2.soundcloud.com") {
        return { error: "Invalid likes nextHref origin." };
      }
      endpoint = nextUrl.toString();
    } else {
      const userId = await getWebSessionUserId(ctx);
      const url = new URL(
        `https://api-v2.soundcloud.com/users/${encodeURIComponent(userId)}/track_likes`,
      );
      const params = {
        client_id: ctx.credentials.clientId,
        app_version: ctx.credentials.appVersion,
        app_locale: ctx.credentials.appLocale || "en",
        limit: String(limit),
        linked_partitioning: "1",
      };
      if (offset > 0) {
        params.offset = String(offset);
      }
      url.search = new URLSearchParams(params).toString();
      endpoint = url.toString();
    }

    const response = await ctx.session.fetch(endpoint, {
      credentials: "include",
      cache: "no-store",
      headers: ctx.baseHeaders,
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      return {
        likes: [],
        hasMore: false,
        nextHref: null,
        status: response.status,
        error:
          errorBody || `SoundCloud rejected likes lookup (${response.status})`,
      };
    }

    const data = await response.json().catch(() => ({}));
    const rawLikes = Array.isArray(data)
      ? data
      : Array.isArray(data?.collection)
        ? data.collection
        : [];
    const likes = rawLikes
      .map((item) => item?.track || item)
      .filter((item) => item && item.id)
      .map((track) => ({ ...track, isLiked: true }));
    const next =
      typeof data?.next_href === "string" && data.next_href
        ? data.next_href
        : null;

    return { likes, hasMore: Boolean(next), nextHref: next, status: response.status };
  } catch (error) {
    return {
      likes: [],
      hasMore: false,
      nextHref: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const fetchPlaylistsViaWebSession = async () => {
  const ctx = await getWebSessionContext();
  if (ctx.error) return { playlists: [], error: ctx.error, missingSession: true };

  try {
    const userId = await getWebSessionUserId(ctx);
    const url = new URL(
      `https://api-v2.soundcloud.com/users/${encodeURIComponent(userId)}/playlists`,
    );
    url.search = new URLSearchParams({
      client_id: ctx.credentials.clientId,
      app_version: ctx.credentials.appVersion,
      app_locale: ctx.credentials.appLocale || "en",
      limit: "50",
      linked_partitioning: "1",
    }).toString();
    const response = await ctx.session.fetch(url.toString(), {
      credentials: "include",
      cache: "no-store",
      headers: ctx.baseHeaders,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      return {
        playlists: [],
        status: response.status,
        error: errorBody || `SoundCloud rejected playlists lookup (${response.status})`,
      };
    }
    const data = await response.json();
    const collection = Array.isArray(data?.collection)
      ? data.collection
      : Array.isArray(data)
        ? data
        : [];
    const playlists = collection.filter(
      (playlist) => Number(playlist?.user?.id) === Number(userId),
    );
    return { playlists, status: response.status };
  } catch (error) {
    return {
      playlists: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const updatePlaylistTrackViaWebSession = async (playlistId, trackId, action) => {
  const normalizedPlaylistId = String(playlistId || "").trim();
  const normalizedTrackId = String(trackId || "").trim();
  if (!/^\d+$/.test(normalizedPlaylistId) || !/^\d+$/.test(normalizedTrackId)) {
    return { success: false, error: "Valid playlist and track IDs are required." };
  }
  if (action !== "add" && action !== "remove") {
    return { success: false, error: "Action must be add or remove." };
  }
  const ctx = await getWebSessionContext();
  if (ctx.error) return { success: false, error: ctx.error, missingSession: true };

  try {
    const getUrl = new URL(
      `https://api-v2.soundcloud.com/playlists/${encodeURIComponent(normalizedPlaylistId)}`,
    );
    getUrl.search = new URLSearchParams({
      representation: "full",
      client_id: ctx.credentials.clientId,
      app_version: ctx.credentials.appVersion,
      app_locale: ctx.credentials.appLocale || "en",
    }).toString();
    const getResp = await ctx.session.fetch(getUrl.toString(), {
      credentials: "include",
      cache: "no-store",
      headers: ctx.baseHeaders,
      signal: AbortSignal.timeout(15000),
    });
    if (!getResp.ok) {
      const errorBody = await getResp.text().catch(() => "");
      return {
        success: false,
        status: getResp.status,
        error: errorBody || `SoundCloud rejected playlist lookup (${getResp.status})`,
      };
    }
    const playlist = await getResp.json();
    const existingTracks = Array.isArray(playlist?.tracks) ? playlist.tracks : [];
    const targetIdNum = Number(normalizedTrackId);
    let nextTrackIds;
    if (action === "add") {
      if (existingTracks.some((track) => Number(track?.id) === targetIdNum)) {
        return { success: false, status: 400, error: "Track already in playlist" };
      }
      nextTrackIds = [
        ...existingTracks.map((track) => Number(track?.id)).filter(Number.isFinite),
        targetIdNum,
      ];
    } else {
      nextTrackIds = existingTracks
        .map((track) => Number(track?.id))
        .filter((id) => Number.isFinite(id) && id !== targetIdNum);
    }

    const putUrl = new URL(
      `https://api-v2.soundcloud.com/playlists/${encodeURIComponent(normalizedPlaylistId)}`,
    );
    putUrl.search = new URLSearchParams({
      client_id: ctx.credentials.clientId,
      app_version: ctx.credentials.appVersion,
      app_locale: ctx.credentials.appLocale || "en",
    }).toString();
    const putResp = await ctx.session.fetch(putUrl.toString(), {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: {
        ...ctx.baseHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ playlist: { tracks: nextTrackIds } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!putResp.ok) {
      const errorBody = await putResp.text().catch(() => "");
      return {
        success: false,
        status: putResp.status,
        error: errorBody || `SoundCloud rejected playlist update (${putResp.status})`,
      };
    }
    return { success: true, status: putResp.status };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

const DISCOVER_SESSION_PARTITION = "persist:soundcloud-discover";
let discoverLoginWindow = null;
let discoverLoginPromise = null;

const getDiscoverWebToken = async () => {
  const soundcloudSession = require("electron").session.fromPartition(
    DISCOVER_SESSION_PARTITION,
  );
  const getCookieToken = async () => {
    const cookieSets = await Promise.all([
      soundcloudSession.cookies.get({ url: "https://soundcloud.com/" }),
      soundcloudSession.cookies.get({ url: "https://api-v2.soundcloud.com/" }),
    ]);
    const tokenCookie = cookieSets
      .flat()
      .find(
        (cookie) =>
          cookie.name === "oauth_token" &&
          cookie.value &&
          (!cookie.expirationDate ||
            cookie.expirationDate > Date.now() / 1000),
      );
    return tokenCookie?.value || null;
  };
  const currentToken = await getCookieToken();
  if (currentToken) return currentToken;
  if (discoverLoginPromise) return await discoverLoginPromise;

  discoverLoginPromise = new Promise((resolve) => {
    let settled = false;
    let loginTimeout;
    const finish = (token) => {
      if (settled) return;
      settled = true;
      clearTimeout(loginTimeout);
      soundcloudSession.cookies.removeListener("changed", onCookieChanged);
      if (token && discoverLoginWindow && !discoverLoginWindow.isDestroyed()) {
        discoverLoginWindow.close();
      }
      resolve(token);
    };
    const onCookieChanged = (_event, cookie, _cause, removed) => {
      if (
        !removed &&
        cookie.name === "oauth_token" &&
        cookie.domain.endsWith("soundcloud.com") &&
        cookie.value
      ) {
        finish(cookie.value);
      }
    };
    soundcloudSession.cookies.on("changed", onCookieChanged);

    if (!discoverLoginWindow || discoverLoginWindow.isDestroyed()) {
      discoverLoginWindow = new BrowserWindow({
        width: 1100,
        height: 800,
        show: true,
        autoHideMenuBar: true,
        webPreferences: {
          partition: DISCOVER_SESSION_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      discoverLoginWindow.once("closed", () => {
        discoverLoginWindow = null;
        finish(null);
      });
      discoverLoginWindow
        .loadURL("https://soundcloud.com/discover")
        .catch(() => finish(null));
    } else {
      discoverLoginWindow.show();
      discoverLoginWindow.focus();
    }

    loginTimeout = setTimeout(() => finish(null), 180_000);
  });
  try {
    return await discoverLoginPromise;
  } finally {
    discoverLoginPromise = null;
  }
};

const fetchDiscoverSelectionsViaWebSessionUnlocked = async (
  webLoginRetry = false,
) => {
  const appToken = await getLocalAuthToken();
  if (!appToken) return { error: "Not authenticated" };
  const authToken = await getDiscoverWebToken();
  if (!authToken) {
    return {
      error:
        "A separate SoundCloud web sign-in is required for Discover. Sign in in the opened SoundCloud window, then retry.",
    };
  }

  const discoverWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      partition: DISCOVER_SESSION_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  let discoverSession = null;
  let discoverRequestFilter = null;
  let discoverHeadersFilter = null;
  let discoverResponseFilter = null;
  let retryWithFreshWebLogin = false;
  let output;

  try {
    const session = discoverWindow.webContents.session;
    discoverSession = session;
    const webContents = discoverWindow.webContents;
    const tokenFingerprint = getCredentialFingerprint(authToken);
    const appTokenFingerprint = getCredentialFingerprint(appToken);
    const requestFilter = {
      urls: ["https://api-v2.soundcloud.com/mixed-selections*"],
    };
    discoverRequestFilter = requestFilter;
    const headersFilter = {
      urls: ["https://api-v2.soundcloud.com/mixed-selections*"],
    };
    discoverHeadersFilter = headersFilter;
    const responseFilter = {
      urls: ["https://api-v2.soundcloud.com/mixed-selections*"],
    };
    discoverResponseFilter = responseFilter;
    const capturedDiscoverRequest = {
      requestId: null,
      url: null,
      clientId: null,
      appVersion: null,
      headers: {},
      status: null,
      networkError: null,
    };
    let resolveDiscoverRequest;
    const discoverRequestObserved = new Promise((resolve) => {
      resolveDiscoverRequest = resolve;
    });
    let resolveDiscoverHeaders;
    const discoverHeadersObserved = new Promise((resolve) => {
      resolveDiscoverHeaders = resolve;
    });
    let resolveDiscoverResponse;
    const discoverResponseObserved = new Promise((resolve) => {
      resolveDiscoverResponse = resolve;
    });
    console.info("[SoundCloud] Discover using separate SoundCloud web session", {
      webTokenFingerprint: tokenFingerprint,
      appTokenFingerprint,
      tokenSource: "soundcloud_web_session",
      tokenClientId: getOAuthClientId(authToken),
    });
    session.webRequest.onBeforeRequest(
      requestFilter,
      (details, callback) => {
        const requestUrl = new URL(details.url);
        const clientId = requestUrl.searchParams.get("client_id");
        const appVersion = requestUrl.searchParams.get("app_version");
        if (
          details.method === "GET" &&
          !capturedDiscoverRequest.requestId &&
          clientId &&
          appVersion
        ) {
          capturedDiscoverRequest.requestId = details.id;
          capturedDiscoverRequest.url = details.url;
          capturedDiscoverRequest.clientId = clientId;
          capturedDiscoverRequest.appVersion = appVersion;
          saveSoundCloudWebApiCredentials({
            clientId,
            appVersion,
            appLocale: requestUrl.searchParams.get("app_locale") || "en",
          });
          resolveDiscoverRequest();
        }
        callback({});
      },
    );
    session.webRequest.onBeforeSendHeaders(
      headersFilter,
      (details, callback) => {
        if (details.id !== capturedDiscoverRequest.requestId) {
          callback({ requestHeaders: details.requestHeaders });
          return;
        }
        const requestHeaders = details.requestHeaders || {};
        for (const [name, value] of Object.entries(requestHeaders)) {
          if (
            [
              "authorization",
              "x-client-id",
              "x-datadome-clientid",
              "user-agent",
              "accept",
              "accept-language",
              "origin",
              "referer",
              "device-locale",
            ].includes(
              name.toLowerCase(),
            ) &&
            typeof value === "string"
          ) {
            capturedDiscoverRequest.headers[name] = value;
          }
        }
        const getHeaderValue = (headerName) =>
          Object.entries(requestHeaders).find(
            ([name]) => name.toLowerCase() === headerName,
          )?.[1];
        const dataDomeClientId = getHeaderValue("x-datadome-clientid");
        const userAgent = getHeaderValue("user-agent");
        saveSoundCloudWebApiCredentials({
          clientId: capturedDiscoverRequest.clientId,
          appVersion: capturedDiscoverRequest.appVersion,
          appLocale:
            new URL(capturedDiscoverRequest.url).searchParams.get(
              "app_locale",
            ) || "en",
          ...(typeof dataDomeClientId === "string"
            ? { dataDomeClientId }
            : {}),
          ...(typeof userAgent === "string" ? { userAgent } : {}),
        });
        resolveDiscoverHeaders();
        callback({ requestHeaders });
      },
    );
    session.webRequest.onCompleted(responseFilter, (details) => {
      if (details.id !== capturedDiscoverRequest.requestId) return;
      capturedDiscoverRequest.status = details.statusCode;
      resolveDiscoverResponse();
    });
    session.webRequest.onErrorOccurred(responseFilter, (details) => {
      if (details.id !== capturedDiscoverRequest.requestId) return;
      capturedDiscoverRequest.networkError = details.error;
      resolveDiscoverResponse();
    });
    let resolveFinalLoad;
    let rejectFinalLoad;
    let finalLoadSettled = false;
    const finalLoad = new Promise((resolve, reject) => {
      resolveFinalLoad = resolve;
      rejectFinalLoad = reject;
    });
    finalLoad.catch(() => {});
    const settleFinalLoad = (callback, value) => {
      if (finalLoadSettled) return;
      finalLoadSettled = true;
      callback(value);
    };
    const onDidFinishLoad = () => settleFinalLoad(resolveFinalLoad);
    const onDidFailLoad = (
      _event,
      errorCode,
      errorDescription,
      validatedURL,
      isMainFrame,
    ) => {
      if (!isMainFrame || errorCode === -3) return;
      settleFinalLoad(
        rejectFinalLoad,
        new Error(
          `Discover page failed to load: ${errorDescription} (${errorCode}) at ${validatedURL}`,
        ),
      );
    };
    webContents.on("did-finish-load", onDidFinishLoad);
    webContents.on("did-fail-load", onDidFailLoad);
    let loadTimeout;
    try {
      await discoverWindow.loadURL("https://soundcloud.com/discover", {
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const wasAborted =
        error?.code === "ERR_ABORTED" ||
        error?.errno === -3 ||
        /ERR_ABORTED\s*\(-3\)/.test(message);
      if (!wasAborted) throw error;

      console.info(
        "[SoundCloud] Discover navigation was interrupted; waiting for its final page load",
      );
      await Promise.race([
        finalLoad,
        new Promise((_, reject) => {
          loadTimeout = setTimeout(
            () =>
              reject(
                new Error(
                  "Discover page did not finish loading after navigation was interrupted",
                ),
              ),
            15000,
          );
        }),
      ]);
    } finally {
      clearTimeout(loadTimeout);
      webContents.removeListener("did-finish-load", onDidFinishLoad);
      webContents.removeListener("did-fail-load", onDidFailLoad);
    }

    let discoverRequestTimeout;
    try {
      await Promise.race([
        discoverRequestObserved,
        new Promise((resolve) => {
          discoverRequestTimeout = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      clearTimeout(discoverRequestTimeout);
    }
    if (capturedDiscoverRequest.url) {
      let responseTimeout;
      try {
        await Promise.race([
          discoverHeadersObserved,
          new Promise((resolve) => {
            responseTimeout = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        clearTimeout(responseTimeout);
      }
      let completionTimeout;
      try {
        await Promise.race([
          discoverResponseObserved,
          new Promise((resolve) => {
            completionTimeout = setTimeout(resolve, 5000);
          }),
        ]);
      } finally {
        clearTimeout(completionTimeout);
      }
    }

    let result;
    if (!capturedDiscoverRequest.url) {
      result = {
        error: "No mixed-selections request was observed while loading Discover",
        clientId: capturedDiscoverRequest.clientId,
        appVersion: capturedDiscoverRequest.appVersion,
      };
    } else if (
      !capturedDiscoverRequest.clientId ||
      !capturedDiscoverRequest.appVersion
    ) {
      result = {
        error: "Could not capture Discover client credentials from the web session",
        clientId: capturedDiscoverRequest.clientId,
        appVersion: capturedDiscoverRequest.appVersion,
      };
    } else {
      const response = await fetch(capturedDiscoverRequest.url, {
        headers: capturedDiscoverRequest.headers,
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (_error) {
        data = null;
      }

      if (!response.ok) {
        result = {
          error:
            data?.message ||
            data?.error_description ||
            data?.errors?.[0]?.error_message ||
            "SoundCloud rejected Discover request",
          status: response.status,
          clientId: capturedDiscoverRequest.clientId,
          appVersion: capturedDiscoverRequest.appVersion,
        };
      } else {
        const sections = (data?.collection || [])
          .map((selection) => ({
            title: selection.title || selection.name || "For You",
            items: Array.isArray(selection.items?.collection)
              ? selection.items.collection
              : Array.isArray(selection.items)
                ? selection.items
                : [],
          }))
          .filter((section) => section.items.length);
        result = {
          sections,
          clientId: capturedDiscoverRequest.clientId,
          appVersion: capturedDiscoverRequest.appVersion,
        };
      }
    }
    const pageAuthorization = Object.entries(
      capturedDiscoverRequest.headers,
    ).find(([name]) => name.toLowerCase() === "authorization")?.[1];
    const pageAuthorizationToken = pageAuthorization?.replace(
      /^(?:OAuth|Bearer)\s+/i,
      "",
    );
    const pageAuthorizationFingerprint = pageAuthorizationToken
      ? getCredentialFingerprint(pageAuthorizationToken)
      : null;
    if (result?.error) {
      console.warn("[SoundCloud] Discover request rejected:", {
        status: result.status || null,
        pageRequestStatus: capturedDiscoverRequest.status,
        pageRequestNetworkError: capturedDiscoverRequest.networkError,
        authorizationHeaderPresent: Boolean(
          capturedDiscoverRequest.headers.Authorization ||
            capturedDiscoverRequest.headers.authorization,
        ),
        authorizationScheme:
          pageAuthorization?.split(/\s+/, 1)[0] || null,
        pageAuthorizationFingerprint,
        pageAuthorizationMatchesWebToken:
          pageAuthorizationFingerprint === tokenFingerprint,
        pageAuthorizationMatchesAppToken:
          pageAuthorizationFingerprint === appTokenFingerprint,
        clientId: result.clientId,
        appVersion: result.appVersion,
        webTokenFingerprint: tokenFingerprint,
        error: result.error,
      });
      if (result.status === 401 && !webLoginRetry) {
        const cookies = await session.cookies.get({
          name: "oauth_token",
          domain: ".soundcloud.com",
        });
        for (const cookie of cookies) {
          const domain = cookie.domain.replace(/^\./, "");
          await session.cookies.remove(
            `https://${domain}${cookie.path || "/"}`,
            cookie.name,
          );
        }
        retryWithFreshWebLogin = true;
      }
    } else {
      console.info("[SoundCloud] Discover request used active session configuration", {
        clientId: result?.clientId,
        appVersion: result?.appVersion,
        webTokenFingerprint: tokenFingerprint,
        pageRequestStatus: capturedDiscoverRequest.status,
        pageRequestNetworkError: capturedDiscoverRequest.networkError,
        authorizationHeaderPresent: Boolean(pageAuthorization),
        pageAuthorizationFingerprint,
        pageAuthorizationMatchesWebToken:
          pageAuthorizationFingerprint === tokenFingerprint,
        pageAuthorizationMatchesAppToken:
          pageAuthorizationFingerprint === appTokenFingerprint,
      });
    }
    output = result && Array.isArray(result.sections)
      ? result
      : {
          error: result?.error || "SoundCloud returned no Discover selections",
          status: result?.status || null,
          credentialsCaptured: Boolean(result?.credentialsCaptured),
        };
  } finally {
    if (discoverSession && discoverRequestFilter) {
      discoverSession.webRequest.onBeforeRequest(
        discoverRequestFilter,
        null,
      );
    }
    if (discoverSession && discoverHeadersFilter) {
      discoverSession.webRequest.onBeforeSendHeaders(
        discoverHeadersFilter,
        null,
      );
    }
    if (discoverSession && discoverResponseFilter) {
      discoverSession.webRequest.onCompleted(discoverResponseFilter, null);
      discoverSession.webRequest.onErrorOccurred(discoverResponseFilter, null);
    }
    discoverWindow.destroy();
  }

  if (retryWithFreshWebLogin) {
    return await fetchDiscoverSelectionsViaWebSessionUnlocked(true);
  }
  return output;
};

const fetchDiscoverSelectionsViaWebSession = (webLoginRetry = false) =>
  withSoundCloudWebRequestLock(() =>
    fetchDiscoverSelectionsViaWebSessionUnlocked(webLoginRetry),
  );

const openHistoryLoginWindow = async () => {
  let loginWindow = null;
  let resolved = false;

  const finalize = (payload) => {
    if (resolved) return;
    resolved = true;
    if (loginWindow && !loginWindow.isDestroyed()) {
      loginWindow.close();
    }
    return payload;
  };

  loginWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const session = loginWindow.webContents.session;

  const checkForWebToken = async () => {
    try {
      const cookies = await session.cookies.get({
        name: "oauth_token",
        domain: ".soundcloud.com",
      });
      return Boolean(cookies?.[0]?.value);
    } catch (_error) {
      return false;
    }
  };

  return new Promise((resolve) => {
    const maybeResolve = async () => {
      const hasToken = await checkForWebToken();
      if (hasToken) {
        resolve(finalize({ ok: true }));
      }
    };

    loginWindow.on("closed", () => {
      if (!resolved) {
        resolve(finalize({ ok: false, error: "Login window closed" }));
      }
    });

    loginWindow.webContents.on("did-finish-load", () => {
      void maybeResolve();
    });

    loginWindow.webContents.on("did-navigate", () => {
      void maybeResolve();
    });

    loginWindow
      .loadURL("https://soundcloud.com/you/history", {
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      })
      .catch(() => {
        resolve(finalize({ ok: false, error: "Failed to load login page" }));
      });
  });
};

const waitForServer = (url, timeoutMs = 15000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const tryOnce = () => {
      http
        .get(url, (res) => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 500) {
            res.resume();
            resolve();
            return;
          }
          res.resume();
          retry();
        })
        .on("error", retry);
    };

    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error("Timed out waiting for Next server"));
        return;
      }
      setTimeout(tryOnce, 250);
    };

    tryOnce();
  });

const resolveElectronExecPath = () => {
  const candidates = [];
  const appExe = app.getPath("exe");
  if (appExe) candidates.push(appExe);
  if (process.execPath) candidates.push(process.execPath);
  const exeName = path.basename(
    appExe || process.execPath || "Soundcloudy.exe",
  );
  candidates.push(path.join(process.resourcesPath, "..", exeName));
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
};

const startNextServer = () => {
  if (!app.isPackaged) return Promise.resolve();
  const serverDir = path.join(process.resourcesPath, "standalone");
  const serverPath = path.join(serverDir, "server.js");

  if (!fs.existsSync(serverPath)) {
    return Promise.reject(new Error(`Missing server bundle at ${serverPath}`));
  }

  const logPath = path.join(app.getPath("userData"), "next-server.log");
  const logStream = fs.createWriteStream(logPath, { flags: "a" });
  const writeLog = (chunk) => {
    const text = chunk?.toString?.() ?? String(chunk);
    logStream.write(text);
  };

  const execPath = resolveElectronExecPath();
  if (!execPath) {
    return Promise.reject(
      new Error("Unable to locate the Electron executable."),
    );
  }

  serverProcess = spawn(execPath, [serverPath], {
    cwd: process.resourcesPath,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(PORT),
      HOSTNAME: "127.0.0.1",
      NEXT_PUBLIC_API_URL: REMOTE_API_URL,
      NEXT_PUBLIC_SOCKET_URL: REMOTE_SOCKET_URL,
      SOUNDCLOUDY_DATA_DIR: path.join(app.getPath("userData"), "data"),
      SOUNDCLOUD_HISTORY_COOKIE_PATH: getHistoryCookiePath(),
      ELECTRON_RUN_AS_NODE: "1",
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  serverProcess.stdout?.on("data", writeLog);
  serverProcess.stderr?.on("data", writeLog);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    serverProcess.on("error", (error) => {
      finish(error);
    });

    serverProcess.on("exit", (code, signal) => {
      serverProcess = null;
      const reason = signal ? `signal ${signal}` : `code ${code}`;
      finish(new Error(`Next server exited with ${reason}. See ${logPath}`));
    });

    waitForServer(`http://127.0.0.1:${PORT}`)
      .then(() => finish())
      .catch((error) => {
        finish(
          new Error(
            `${error instanceof Error ? error.message : String(error)}. See ${logPath}`,
          ),
        );
      });
  });
};

const buildErrorPage = (title, message) => {
  const safeTitle = String(title || "Soundcloudy");
  const safeMessage = String(message || "Something went wrong.");
  return `data:text/html;charset=utf-8,${encodeURIComponent(`
    <html>
      <head><title>${safeTitle}</title></head>
      <body style="font-family: sans-serif; background: #0b0b0b; color: #fff; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0;">
        <div style="max-width: 560px; padding: 24px; background: rgba(255,255,255,0.06); border-radius: 12px; border: 1px solid rgba(255,255,255,0.12);">
          <h2 style="margin: 0 0 12px;">${safeTitle}</h2>
          <p style="margin: 0 0 12px; line-height: 1.4;">${safeMessage}</p>
          <p style="margin: 0; opacity: 0.7;">Try quitting and reopening the app.</p>
        </div>
      </body>
    </html>
  `)}`;
};

const captureHistorySession = async () => {
  const historyWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: "#0b0b0b",
    autoHideMenuBar: true,
    parent: mainWindow || undefined,
    modal: Boolean(mainWindow),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const targetUrl = "https://soundcloud.com/you/history";
  await historyWindow.loadURL(targetUrl);

  return new Promise((resolve) => {
    let resolved = false;
    const finalize = async () => {
      if (resolved) return;
      resolved = true;
      try {
        const cookies = await historyWindow.webContents.session.cookies.get({
          domain: ".soundcloud.com",
        });
        const cookiePath = getHistoryCookiePath();
        fs.writeFileSync(
          cookiePath,
          JSON.stringify(
            { capturedAt: new Date().toISOString(), cookies },
            null,
            2,
          ),
        );
        resolve({ saved: cookies.length > 0, count: cookies.length });
      } catch (error) {
        resolve({ saved: false, error: String(error) });
      }
    };

    historyWindow.on("close", async (event) => {
      event.preventDefault();
      await finalize();
      historyWindow.destroy();
    });

    historyWindow.on("closed", () => {
      if (!resolved) {
        resolve({ saved: false, error: "History window closed." });
      }
    });
  });
};

const scrapeHistoryUrls = async () => {
  const historyWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: "#0b0b0b",
    autoHideMenuBar: true,
    parent: mainWindow || undefined,
    modal: Boolean(mainWindow),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const targetUrl = "https://soundcloud.com/you/history";
  await historyWindow.loadURL(targetUrl);

  return new Promise((resolve) => {
    let resolved = false;
    const finalize = async () => {
      if (resolved) return;
      resolved = true;
      try {
        await historyWindow.webContents.executeJavaScript(`(() => {
          const waitFor = (predicate, timeout = 8000) => new Promise((resolve) => {
            const start = Date.now();
            const tick = () => {
              if (predicate()) return resolve(true);
              if (Date.now() - start > timeout) return resolve(false);
              setTimeout(tick, 300);
            };
            tick();
          });

          return waitFor(
            () => document.querySelector('.playHistory') || document.querySelector('.historicalPlays_item')
          ).then(() => {
            window.scrollTo(0, document.body.scrollHeight);
            return true;
          });
        })();`);

        const payload = await historyWindow.webContents
          .executeJavaScript(`(() => {
          const selectors = [
            '.playHistory .historicalPlays_item a[href]',
            '.historicalPlays_item a[href]',
            'a.soundTitle__title',
            'a.soundTitle__titleLink',
            'a.sound__title',
            'a.sound__titleLink',
            'a.sc-link-primary',
            'a.sc-link-dark'
          ];
          const links = new Set();
          const trackIds = new Set();

          const addTrackId = (value) => {
            const id = Number(value);
            if (Number.isFinite(id)) trackIds.add(id);
          };

          const findHistoryRoot = () => {
            const textMatch = (node) =>
              (node.textContent || '').toLowerCase().includes("tracks you've played");
            const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4'));
            const match = headings.find(textMatch);
            if (match) {
              return match.closest('section') || match.parentElement || document.body;
            }
            return document.body;
          };

          const root = findHistoryRoot();
          const historyItems = root.querySelectorAll('.historicalPlays_item');
          const historyLinks = root.querySelectorAll('.historicalPlays_item a[href]');
          const playHistoryRoot = document.querySelector('.playHistory');
          const docHistoryItems = document.querySelectorAll('.historicalPlays_item');
          const docHistoryLinks = document.querySelectorAll('.historicalPlays_item a[href]');
          const bodyTextSample = (document.body?.innerText || '').slice(0, 200);
          const sampleClasses = Array.from(document.querySelectorAll('section,main,div'))
            .slice(0, 60)
            .map((node) => node.className)
            .filter((value) => typeof value === 'string' && value.trim().length > 0)
            .slice(0, 12);

          for (const selector of selectors) {
            root.querySelectorAll(selector).forEach((node) => {
              if (node && node.href) links.add(node.href);
            });
          }

          root.querySelectorAll('a[href]').forEach((node) => {
            if (!node || !node.href) return;
            if (!/soundcloud\.com\//i.test(node.href)) return;
            if (/\/you\//i.test(node.href)) return;
            if (/\/settings\//i.test(node.href)) return;
            links.add(node.href);
          });

          root
            .querySelectorAll('[data-track-id],[data-sound-id],[data-id],[data-permalink-path]')
            .forEach((node) => {
              const el = node;
              if (el.dataset) {
                addTrackId(el.dataset.trackId);
                addTrackId(el.dataset.soundId);
                addTrackId(el.dataset.id);
                if (el.dataset.permalinkPath) {
                  links.add('https://soundcloud.com' + el.dataset.permalinkPath);
                }
              }
            });

          const resolveTrack = (node) => {
            if (!node || typeof node !== 'object') return null;
            if (node.kind === 'track' && node.id) return node;
            if (node.track && node.track.kind === 'track') return node.track;
            if (node.sound && node.sound.kind === 'track') return node.sound;
            if (node.entity && node.entity.kind === 'track') return node.entity;
            if (node.item && node.item.kind === 'track') return node.item;
            return null;
          };

          const walk = (node, visited) => {
            if (!node) return;
            if (visited.has(node)) return;
            if (Array.isArray(node)) {
              visited.add(node);
              node.forEach((item) => walk(item, visited));
              return;
            }
            if (typeof node !== 'object') return;
            visited.add(node);

            const track = resolveTrack(node);
            if (track) {
              addTrackId(track.id);
              if (track.permalink_url) links.add(track.permalink_url);
              if (track.permalink) links.add('https://soundcloud.com/' + track.permalink);
            }

            Object.values(node).forEach((value) => walk(value, visited));
          };

          if (Array.isArray(window.__sc_hydration)) {
            walk(window.__sc_hydration, new Set());
          }

          return {
            urls: Array.from(links),
            trackIds: Array.from(trackIds),
            debug: {
              rootText: (root?.textContent || '').slice(0, 180),
              historyItemCount: historyItems.length,
              historyLinkCount: historyLinks.length,
              playHistoryFound: Boolean(playHistoryRoot),
              docHistoryItemCount: docHistoryItems.length,
              docHistoryLinkCount: docHistoryLinks.length,
              sampleClasses,
              bodyTextSample
            }
          };
        })();`);
        resolve(payload);
      } catch (error) {
        resolve({ urls: [], trackIds: [], error: String(error) });
      }
    };

    historyWindow.on("close", async (event) => {
      event.preventDefault();
      await finalize();
      historyWindow.destroy();
    });

    historyWindow.on("closed", () => {
      if (!resolved) {
        resolve({ urls: [], trackIds: [], error: "History window closed." });
      }
    });
  });
};

const createWindow = async () => {
  let serverError = null;
  try {
    await startNextServer();
  } catch (error) {
    serverError = error;
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: "#0b0b0b",
    frame: false,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const startUrl = app.isPackaged ? `http://127.0.0.1:${PORT}` : DEV_URL;

  if (serverError) {
    const message =
      serverError instanceof Error ? serverError.message : String(serverError);
    await mainWindow.loadURL(
      buildErrorPage("Failed to start", `Server error: ${message}`),
    );
  } else {
    try {
      await mainWindow.loadURL(startUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await mainWindow.loadURL(
        buildErrorPage("Failed to load", `Load error: ${message}`),
      );
    }
  }

  mainWindow.once("ready-to-show", () => {
    mainWindow.maximize();
    mainWindow.show();
    mainWindow.webContents.send("window-maximized", mainWindow.isMaximized());
  });

  mainWindow.on("maximize", () => {
    mainWindow.webContents.send("window-maximized", true);
  });

  mainWindow.on("unmaximize", () => {
    mainWindow.webContents.send("window-maximized", false);
  });

  mainWindow.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
  });

  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription) => {
      mainWindow
        .loadURL(
          buildErrorPage(
            "Failed to load",
            `${errorDescription} (${errorCode})`,
          ),
        )
        .catch(() => {});
      mainWindow.show();
    },
  );
};

const handleAuthCallbackUrl = (url) => {
  try {
    const parsed = new URL(url);
    const nonce = parsed.searchParams.get("nonce");
    if (!nonce) return;
    const bridgeUrl = app.isPackaged
      ? `http://127.0.0.1:${PORT}/api/auth/bridge?nonce=${encodeURIComponent(
          nonce,
        )}`
      : `${DEV_URL}/api/auth/bridge?nonce=${encodeURIComponent(nonce)}`;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(bridgeUrl).catch(() => {});
      mainWindow.show();
    }
  } catch (_error) {
    // ignore invalid URLs
  }
};

const registerProtocol = () => {
  if (app.isPackaged) {
    app.setAsDefaultProtocolClient(PROTOCOL);
    return;
  }

  const execPath = process.execPath;
  const appPath = path.resolve(process.argv[1]);
  app.setAsDefaultProtocolClient(PROTOCOL, execPath, [appPath]);
};

const setupTray = () => {
  const iconCandidates = [
    app.isPackaged
      ? path.join(process.resourcesPath, "standalone", "public", "tray.ico")
      : path.join(app.getAppPath(), "public", "tray.ico"),
    app.isPackaged
      ? path.join(process.resourcesPath, "standalone", "public", "tray.png")
      : path.join(app.getAppPath(), "public", "tray.png"),
    app.isPackaged
      ? path.join(process.resourcesPath, "icon.ico")
      : path.join(app.getAppPath(), "icon.ico"),
  ];
  let icon = nativeImage.createEmpty();
  for (const candidate of iconCandidates) {
    const nextIcon = nativeImage.createFromPath(candidate);
    if (!nextIcon.isEmpty()) {
      icon = nextIcon;
      break;
    }
  }
  if (!icon.isEmpty()) {
    icon = icon.resize({ width: 16, height: 16 });
    icon.setTemplateImage(false);
  }
  tray = new Tray(icon);
  tray.setToolTip("Soundcloudy");

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Show",
      click: () => {
        if (mainWindow) mainWindow.show();
      },
    },
    {
      label: "Play/Pause",
      click: sendPlayerToggle,
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on("double-click", () => {
    if (mainWindow) mainWindow.show();
  });
};

const setupShortcuts = () => {
  globalShortcut.register("MediaPlayPause", sendPlayerToggle);
  globalShortcut.register("MediaNextTrack", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.executeJavaScript(
      "window.dispatchEvent(new CustomEvent('player-next'))",
    );
  });
  globalShortcut.register("MediaPreviousTrack", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.executeJavaScript(
      "window.dispatchEvent(new CustomEvent('player-prev'))",
    );
  });
};

const readUpdatePreferences = () => {
  const preferencesPath = path.join(
    app.getPath("userData"),
    UPDATE_PREFERENCES_FILENAME,
  );
  try {
    const stored = JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
    return {
      checkOnStartup:
        typeof stored.checkOnStartup === "boolean"
          ? stored.checkOnStartup
          : true,
      automaticUpdates:
        typeof stored.automaticUpdates === "boolean"
          ? stored.automaticUpdates
          : true,
    };
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("[updater] failed to read preferences", error);
    }
    return { checkOnStartup: true, automaticUpdates: true };
  }
};

const publishUpdateEvent = (event) => {
  latestUpdateEvent = event;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("updates:event", event);
  }
};

const setupAutoUpdater = () => {
  autoUpdater.autoDownload = updatePreferences.automaticUpdates;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    console.log("[updater] checking for update");
    publishUpdateEvent({ status: "checking", source: updateCheckSource });
  });

  autoUpdater.on("update-available", (info) => {
    console.log("[updater] update available", info?.version || null);
    availableUpdateInfo = info;
    publishUpdateEvent({
      status: "available",
      version: info?.version || "",
      source: updateCheckSource,
    });
    updateCheckSource = "startup";
  });

  autoUpdater.on("update-not-available", (info) => {
    console.log("[updater] update not available");
    availableUpdateInfo = null;
    publishUpdateEvent({
      status: "not-available",
      version: info?.version || app.getVersion(),
      source: updateCheckSource,
    });
    updateCheckSource = "startup";
  });

  autoUpdater.on("error", (error) => {
    console.error("[updater] error", error?.message || error);
    publishUpdateEvent({
      status: "error",
      message: error?.message || "Update check failed.",
      source: updateCheckSource,
    });
    updateCheckSource = "startup";
  });

  autoUpdater.on("download-progress", (progress) => {
    publishUpdateEvent({
      status: "downloading",
      percent: Math.round(progress?.percent || 0),
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log("[updater] update downloaded", info?.version || null);
    availableUpdateInfo = null;
    publishUpdateEvent({
      status: "downloaded",
      version: info?.version || "",
    });
  });
};

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const urlArg = argv.find((arg) => arg.startsWith(`${PROTOCOL}://`));
    if (urlArg) handleAuthCallbackUrl(urlArg);
    if (mainWindow) mainWindow.show();
  });
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleAuthCallbackUrl(url);
});

app.on("ready", async () => {
  registerProtocol();
  updatePreferences = readUpdatePreferences();
  await createWindow();
  setupTray();
  setupShortcuts();
  setupAutoUpdater();

  if (app.isPackaged && updatePreferences.checkOnStartup) {
    updateCheckSource = "startup";
    autoUpdater.checkForUpdates().catch((error) => {
      console.error("[updater] startup check failed", error);
    });
  }
});

ipcMain.handle("updates:get-state", () => ({
  preferences: updatePreferences,
  latestEvent: latestUpdateEvent,
}));

ipcMain.handle("updates:set-preferences", async (_event, preferences) => {
  if (
    !preferences ||
    typeof preferences.checkOnStartup !== "boolean" ||
    typeof preferences.automaticUpdates !== "boolean"
  ) {
    throw new TypeError("Invalid update preferences.");
  }
  const shouldStartDownload =
    preferences.automaticUpdates &&
    !updatePreferences.automaticUpdates &&
    Boolean(availableUpdateInfo);
  updatePreferences = {
    checkOnStartup: preferences.checkOnStartup,
    automaticUpdates: preferences.automaticUpdates,
  };
  autoUpdater.autoDownload = updatePreferences.automaticUpdates;
  fs.writeFileSync(
    path.join(app.getPath("userData"), UPDATE_PREFERENCES_FILENAME),
    JSON.stringify(updatePreferences, null, 2),
    "utf8",
  );
  if (shouldStartDownload) {
    await autoUpdater.downloadUpdate();
  }
  return updatePreferences;
});

ipcMain.handle("updates:check", async () => {
  if (!app.isPackaged) {
    return {
      status: "unavailable",
      message: "Update checks are available in the installed desktop app.",
    };
  }
  updateCheckSource = "manual";
  await autoUpdater.checkForUpdates();
  return { status: "checking" };
});

ipcMain.handle("updates:download", async () => {
  if (!app.isPackaged) return { status: "unavailable" };
  await autoUpdater.downloadUpdate();
  return { status: "downloading" };
});

ipcMain.handle("updates:install", () => {
  if (!app.isPackaged) return false;
  autoUpdater.quitAndInstall();
  return true;
});

ipcMain.handle("history-capture", async () => {
  try {
    return await captureHistorySession();
  } catch (error) {
    return { saved: false, error: String(error) };
  }
});

ipcMain.handle("history-scrape", async () => {
  try {
    return await scrapeHistoryUrls();
  } catch (error) {
    return { urls: [], error: String(error) };
  }
});

ipcMain.handle("history-play-history", async (_event, limit) => {
  try {
    return await fetchPlayHistoryViaWebSession(limit);
  } catch (error) {
    return { error: String(error) };
  }
});

ipcMain.handle("soundcloud-report-play", async (_event, trackId) => {
  try {
    return await reportPlayViaWebSession(trackId);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("soundcloud-record-play-history", async (_event, trackId, contextUrn) => {
  try {
    return await recordPlayHistoryViaWebSession(trackId, contextUrn);
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("soundcloud-toggle-like", async (_event, trackId, like) => {
  try {
    return await toggleLikeViaWebSession(trackId, Boolean(like));
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("soundcloud-fetch-likes", async (_event, url) => {
  try {
    return await fetchLikesViaWebSession(url);
  } catch (error) {
    return {
      likes: [],
      hasMore: false,
      nextHref: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("soundcloud-check-likes", async (_event, trackIds) => {
  try {
    return await checkLikesViaWebSession(trackIds);
  } catch (error) {
    return {
      likes: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("soundcloud-fetch-playlists", async () => {
  try {
    return await fetchPlaylistsViaWebSession();
  } catch (error) {
    return {
      playlists: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle(
  "soundcloud-update-playlist-track",
  async (_event, playlistId, trackId, action) => {
    try {
      return await updatePlaylistTrackViaWebSession(playlistId, trackId, action);
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
);

ipcMain.handle("discover-selections", async () => {
  try {
    return await fetchDiscoverSelectionsViaWebSession();
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("history-web-login", async () => {
  try {
    return await openHistoryLoginWindow();
  } catch (error) {
    console.error("History login failed:", error);
    return { ok: false, error: "History login failed" };
  }
});

app.on("before-quit", () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
});

app.on("activate", async () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    await createWindow();
  } else if (mainWindow) {
    mainWindow.show();
  }
});

ipcMain.on("player-toggle", sendPlayerToggle);

ipcMain.handle("window-minimize", () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle("window-maximize-toggle", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
});

ipcMain.handle("window-close", () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle("window-is-maximized", () => {
  if (!mainWindow) return false;
  return mainWindow.isMaximized();
});

ipcMain.handle("open-external", (_event, url) => {
  if (typeof url !== "string") return;
  shell.openExternal(url);
});

ipcMain.handle("soundcloud-login", async (_event, loginUrl) => {
  if (typeof loginUrl !== "string") {
    throw new Error("Invalid SoundCloud login URL");
  }

  const parsedUrl = new URL(loginUrl);
  const isLoopbackHost = ["localhost", "127.0.0.1", "::1"].includes(
    parsedUrl.hostname,
  );
  const configuredAuthHost = new URL(REMOTE_API_URL).hostname;
  if (
    parsedUrl.pathname !== "/api/auth/start" ||
    !parsedUrl.searchParams.has("connect_code") ||
    (parsedUrl.protocol !== "https:" &&
      !(parsedUrl.protocol === "http:" && isLoopbackHost)) ||
    (parsedUrl.hostname !== configuredAuthHost && !isLoopbackHost)
  ) {
    throw new Error("Untrusted SoundCloud login URL");
  }

  if (
    soundCloudLoginWindow &&
    !soundCloudLoginWindow.isDestroyed()
  ) {
    soundCloudLoginWindow.show();
    soundCloudLoginWindow.focus();
    return { ok: true };
  }

  const loginWindow = new BrowserWindow({
    width: 720,
    height: 760,
    minWidth: 560,
    minHeight: 640,
    show: true,
    center: true,
    autoHideMenuBar: true,
    parent:
      mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: Boolean(mainWindow && !mainWindow.isDestroyed()),
    webPreferences: {
      partition: DISCOVER_SESSION_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  soundCloudLoginWindow = loginWindow;
  loginWindow.once("closed", () => {
    if (soundCloudLoginWindow === loginWindow) {
      soundCloudLoginWindow = null;
    }
  });
  loginWindow.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    if (
      target.protocol === "https:" &&
      (target.hostname === "soundcloud.com" ||
        target.hostname.endsWith(".soundcloud.com"))
    ) {
      return { action: "allow" };
    }
    return { action: "deny" };
  });

  await loginWindow.loadURL(parsedUrl.toString());
  return { ok: true };
});

ipcMain.handle("close-soundcloud-login", (event) => {
  if (event.sender !== mainWindow?.webContents) {
    throw new Error("Only the app window can close the SoundCloud login");
  }
  if (soundCloudLoginWindow && !soundCloudLoginWindow.isDestroyed()) {
    soundCloudLoginWindow.close();
  }
});

ipcMain.handle("get-local-network-url", () => {
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (
        entry &&
        entry.family === "IPv4" &&
        !entry.internal &&
        !entry.address.startsWith("169.254.")
      ) {
        return `http://${entry.address}:3000`;
      }
    }
  }
  return "http://localhost:3000";
});
