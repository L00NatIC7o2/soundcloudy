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

const getOAuthClientId = (token) => {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims.client_id === "string" ? claims.client_id : null;
  } catch (_error) {
    return null;
  }
};

const getCredentialFingerprint = (token) =>
  createHash("sha256").update(token).digest("hex").slice(0, 12);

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

const reportPlayViaWebSession = async (trackId) => {
  if (!/^\d+$/.test(String(trackId || ""))) {
    return { success: false, error: "A valid track ID is required" };
  }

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
  const credentials = getSoundCloudWebApiCredentials();
  if (!webTokenCookie?.value) {
    return { success: false, error: "The SoundCloud web session is not signed in." };
  }
  if (!credentials) {
    return {
      success: false,
      error:
        "SoundCloud web API configuration is not available yet. Open Discover and retry.",
    };
  }

  const url = new URL("https://api-v2.soundcloud.com/me/play-history");
  url.search = new URLSearchParams({
    client_id: credentials.clientId,
    app_version: credentials.appVersion,
    app_locale: credentials.appLocale || "en",
  }).toString();

  try {
    const appToken = await getLocalAuthToken();
    const identityChecks = await Promise.all([
      appToken
        ? fetch("https://api.soundcloud.com/me", {
            headers: { Authorization: `OAuth ${appToken}` },
            signal: AbortSignal.timeout(8000),
          })
            .then(async (response) => ({
              status: response.status,
              user: response.ok ? await response.json() : null,
            }))
            .catch(() => ({ status: null, user: null }))
        : Promise.resolve({ status: null, user: null }),
      fetch(
        new URL(
          `https://api-v2.soundcloud.com/me?client_id=${encodeURIComponent(credentials.clientId)}&app_version=${encodeURIComponent(credentials.appVersion)}`,
        ),
        {
          headers: {
            Authorization: `OAuth ${webTokenCookie.value}`,
            "X-Client-Id": credentials.clientId,
            ...(credentials.dataDomeClientId
              ? { "X-Datadome-ClientId": credentials.dataDomeClientId }
              : {}),
          },
          signal: AbortSignal.timeout(8000),
        },
      )
        .then(async (response) => ({
          status: response.status,
          user: response.ok ? await response.json() : null,
        }))
        .catch(() => ({ status: null, user: null })),
    ]);
    const appUserId = identityChecks[0].user?.id ?? null;
    const webUserId = identityChecks[1].user?.id ?? null;
    console.info("[SoundCloud] Play report account check", {
      appUserId,
      webUserId,
      appLookupStatus: identityChecks[0].status,
      webLookupStatus: identityChecks[1].status,
      accountsMatch:
        appUserId !== null && webUserId !== null
          ? String(appUserId) === String(webUserId)
          : null,
    });

    const requestHeaders = {
      Authorization: `OAuth ${webTokenCookie.value}`,
      Accept: "application/json, text/javascript, */*; q=0.1",
      "Content-Type": "application/json",
      "X-Client-Id": credentials.clientId,
      "Accept-Language": "en-US,en;q=0.9",
      "Device-Locale": credentials.appLocale || "en",
      Origin: "https://soundcloud.com",
      Referer: "https://soundcloud.com/",
      ...(credentials.dataDomeClientId
        ? { "X-Datadome-ClientId": credentials.dataDomeClientId }
        : {}),
    };
    const requestBody = JSON.stringify({
      track_urn: `soundcloud:tracks:${trackId}`,
    });
    const response = await session.fetch(url.toString(), {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: requestHeaders,
      body: requestBody,
      signal: AbortSignal.timeout(15000),
    });
    const requestId =
      response.headers.get("x-request-id") ||
      response.headers.get("x-amz-cf-id") ||
      null;
    if (!response.ok) {
      const errorBody = await response.text();
      return {
        success: false,
        status: response.status,
        error: errorBody || `SoundCloud rejected the play report (${response.status})`,
        ...(response.status === 429
          ? {
              rateLimit: {
                limit: null,
                remaining: null,
                reset: null,
                retryAfter: null,
              },
            }
          : {}),
      };
    }

    console.info("[SoundCloud] Play report accepted", {
      trackId,
      status: response.status,
      appUserId,
      webUserId,
      appVersion: credentials.appVersion,
      requestId,
    });
    return { success: true, status: response.status };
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
