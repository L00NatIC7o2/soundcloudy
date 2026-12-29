import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import { createHash } from "crypto";
import {
  getRequestSoundCloudAuthContext,
  refreshSoundCloudAuth,
  type SoundCloudAuthContext,
} from "../../src/server/auth/soundcloud";
import { getSoundCloudWebClientId } from "../../src/server/soundcloud/webClientId";

type Transcoding = {
  url?: string;
  preset?: string;
  quality?: string;
  snipped?: boolean;
  format?: { protocol?: string; mime_type?: string };
};

type V2Track = {
  access?: string;
  media?: { transcodings?: Transcoding[] };
  track_authorization?: string;
};

type ResolvedStream = {
  url: string;
  drmProtected: boolean;
  drmProtocol?: string;
  licenseAuthToken?: string;
};

const SOUNDCLOUD_DRM_LICENSE_BASE = "https://license.media-streaming.soundcloud.cloud/playback";
const STREAM_URL_TTL_MS = 45 * 1000;
const streamUrlCache = new Map<string, { stream: ResolvedStream; expiresAt: number }>();
const streamUrlRequests = new Map<string, Promise<ResolvedStream>>();

const prefersFairPlayCbc = (userAgent?: string, drmParam?: string | string[]) => {
  const requested = Array.isArray(drmParam) ? drmParam[0] : drmParam;
  if (requested === "cbc") return true;
  if (requested === "ctr") return false;
  if (!userAgent) return false;
  const isApplePlatform = /iPhone|iPad|iPod|Macintosh/i.test(userAgent);
  const isSafari =
    /Safari/i.test(userAgent) &&
    !/Chrome|Chromium|CriOS|Edg|EdgiOS|FxiOS|Firefox|OPR|Electron/i.test(userAgent);
  return isApplePlatform && isSafari;
};

const resolveV2Stream = async (
  trackId: string,
  auth: SoundCloudAuthContext,
  preferCbc: boolean,
): Promise<ResolvedStream> => {
  const clientId = await getSoundCloudWebClientId();
  const userAgent =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0";
  const trackUrl = `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(trackId)}`;
  const baseParams = { client_id: clientId, app_locale: "en" };
  const baseHeaders = {
    Accept: "application/json, text/plain, */*",
    "User-Agent": userAgent,
  };
  // Try authenticated lookups first so user entitlements (e.g. Go+ / non-snipped)
  // are reflected in the returned transcodings before falling back to public lookup.
  const trackAttempts = [
    {
      params: baseParams,
      headers: { ...baseHeaders, Authorization: `OAuth ${auth.queryValue}` },
    },
    { params: { ...baseParams, oauth_token: auth.queryValue }, headers: baseHeaders },
    { params: baseParams, headers: baseHeaders },
  ];
  let trackResponse;
  let lastTrackError: any;
  for (const attempt of trackAttempts) {
    try {
      trackResponse = await axios.get<V2Track>(trackUrl, {
        ...attempt,
        timeout: 12000,
      });
      break;
    } catch (error: any) {
      lastTrackError = error;
      if (![401, 403].includes(error.response?.status)) throw error;
    }
  }
  if (!trackResponse) {
    const error: any = new Error(
      lastTrackError?.response?.data?.message ||
        lastTrackError?.response?.data?.error ||
        lastTrackError?.message ||
        "SoundCloud v2 track lookup failed",
    );
    error.status = lastTrackError?.response?.status || 502;
    error.response = lastTrackError?.response;
    throw error;
  }

  const track = trackResponse.data;
  const isPreviewOrBlockedAccess = Boolean(
    track.access && !["playable", "preview", "blocked"].includes(track.access),
  );
  if (isPreviewOrBlockedAccess) {
    const error: any = new Error(`Track access is ${track.access}`);
    error.status = 403;
    throw error;
  }

  const transcodings = (track.media?.transcodings || []).filter((item) => item.url);
  const protocol = (item: Transcoding) => item.format?.protocol?.toLowerCase();
  const isEncryptedProtocol = (value?: string) =>
    Boolean(value && /(?:cbc|ctr|encrypted)-.*hls/.test(value));

  const playableTranscodings = transcodings.filter((item) =>
    ["hls", "progressive"].includes(protocol(item) || ""),
  );
  // Prefer full length streams, but some tracks only expose a snipped
  // transcoding. Keep that as a last resort so those tracks can still play.
  const fullLengthTranscodings = playableTranscodings.filter((item) => !item.snipped);
  const selectUnencryptedTranscoding = (items: Transcoding[]) =>
    items.find(
      (item) =>
        protocol(item) === "hls" &&
        /aac/i.test(`${item.preset || ""} ${item.format?.mime_type || ""}`),
    ) ||
    items.find((item) => protocol(item) === "hls") ||
    items.find((item) => protocol(item) === "progressive");

  const encryptedTranscodings = transcodings.filter((item) =>
    isEncryptedProtocol(protocol(item)),
  );
  const fullLengthEncrypted = encryptedTranscodings.filter((item) => !item.snipped);
  const selectEncryptedTranscoding = (items: Transcoding[]) => {
    const preferredOrder = preferCbc
      ? ["cbc-encrypted-hls", "ctr-encrypted-hls", "encrypted-hls"]
      : ["ctr-encrypted-hls", "cbc-encrypted-hls", "encrypted-hls"];
    for (const targetProtocol of preferredOrder) {
      const aacMatch = items.find(
        (item) =>
          protocol(item) === targetProtocol &&
          /aac/i.test(`${item.preset || ""} ${item.format?.mime_type || ""}`),
      );
      if (aacMatch) return aacMatch;
      const anyMatch = items.find((item) => protocol(item) === targetProtocol);
      if (anyMatch) return anyMatch;
    }
    return items[0];
  };

  const selectedUnencrypted =
    selectUnencryptedTranscoding(fullLengthTranscodings) ||
    selectUnencryptedTranscoding(playableTranscodings);
  const selectedEncrypted = !selectedUnencrypted
    ? selectEncryptedTranscoding(fullLengthEncrypted) ||
      selectEncryptedTranscoding(encryptedTranscodings)
    : undefined;
  const selected = selectedUnencrypted || selectedEncrypted;
  const isDrmSelected = Boolean(selected && isEncryptedProtocol(protocol(selected)));

  if (!selected?.url) {
    const availableProtocols = [...new Set(transcodings.map((item) => protocol(item) || "unknown"))];
    const error: any = new Error(
      availableProtocols.length
        ? `SoundCloud returned no supported stream format (${availableProtocols.join(", ")})`
        : "SoundCloud returned no stream transcodings for this track",
    );
    error.status = 404;
    throw error;
  }
  if (!track.track_authorization) {
    const error: any = new Error("SoundCloud did not provide track authorization");
    error.status = 403;
    throw error;
  }

  const transcodingUrl = new URL(selected.url);
  transcodingUrl.searchParams.set("client_id", clientId);
  transcodingUrl.searchParams.set("track_authorization", track.track_authorization);

  let resolved;
  let lastResolveError: any;
  for (const headers of [
    { "User-Agent": userAgent, Authorization: `OAuth ${auth.queryValue}` },
    { "User-Agent": userAgent },
  ]) {
    try {
      resolved = await axios.get(transcodingUrl.toString(), {
        responseType: "stream",
        headers,
        maxRedirects: 5,
        timeout: 20000,
      });
      break;
    } catch (error: any) {
      lastResolveError = error;
      if (![401, 403].includes(error.response?.status)) throw error;
    }
  }
  if (!resolved) {
    const error: any = new Error(
      lastResolveError?.response?.data?.message ||
        lastResolveError?.response?.data?.error ||
        lastResolveError?.message ||
        "SoundCloud transcoding resolution failed",
    );
    error.status = lastResolveError?.response?.status || 502;
    error.response = lastResolveError?.response;
    throw error;
  }
  const resolvedUrl =
    resolved.request?.res?.responseUrl || resolved.config.url || transcodingUrl.toString();

  if (/json/i.test(String(resolved.headers["content-type"] || ""))) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of resolved.data as AsyncIterable<Buffer | string>) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 128 * 1024) {
        resolved.data.destroy?.();
        throw new Error("SoundCloud transcoding response was unexpectedly large");
      }
      chunks.push(buffer);
    }

    let body: any;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("SoundCloud returned invalid JSON while resolving the transcoding");
    }
    const mediaUrl = typeof body?.url === "string"
      ? new URL(body.url, resolvedUrl).toString()
      : typeof body?.location === "string"
        ? new URL(body.location, resolvedUrl).toString()
        : null;
    if (!mediaUrl || !isAllowedSoundCloudMediaUrl(mediaUrl)) {
      throw new Error("SoundCloud transcoding response did not contain a supported media URL");
    }
    const licenseAuthToken =
      typeof body?.licenseAuthToken === "string" && body.licenseAuthToken
        ? body.licenseAuthToken
        : undefined;
    if (isDrmSelected && !licenseAuthToken) {
      const error: any = new Error(
        "SoundCloud did not provide a DRM license token for this track.",
      );
      error.status = 403;
      error.code = "DRM_LICENSE_UNAVAILABLE";
      throw error;
    }
    return {
      url: mediaUrl,
      drmProtected: isDrmSelected,
      ...(isDrmSelected ? { drmProtocol: protocol(selected) } : {}),
      ...(licenseAuthToken ? { licenseAuthToken } : {}),
    };
  }

  resolved.data.destroy?.();
  if (isDrmSelected) {
    const error: any = new Error(
      "SoundCloud did not return DRM license metadata for this encrypted stream.",
    );
    error.status = 403;
    error.code = "DRM_LICENSE_UNAVAILABLE";
    throw error;
  }
  return {
    url: resolvedUrl,
    drmProtected: false,
  };
};

const getStreamUrl = async (
  trackId: string,
  auth: SoundCloudAuthContext,
  preferCbc: boolean,
) => {
  const tokenKey = createHash("sha256")
    .update(auth.queryValue)
    .digest("hex")
    .slice(0, 16);
  const cacheKey = `${tokenKey}:${trackId}:${preferCbc ? "cbc" : "ctr"}`;
  const cached = streamUrlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.stream;
  if (cached) streamUrlCache.delete(cacheKey);

  const pending = streamUrlRequests.get(cacheKey);
  if (pending) return pending;

  const request = resolveV2Stream(trackId, auth, preferCbc)
    .then((stream) => {
      streamUrlCache.set(cacheKey, {
        stream,
        expiresAt: Date.now() + STREAM_URL_TTL_MS,
      });
      return stream;
    })
    .finally(() => streamUrlRequests.delete(cacheKey));
  streamUrlRequests.set(cacheKey, request);
  return request;
};

const isAllowedSoundCloudMediaUrl = (value: string) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;

  const hostname = url.hostname.toLowerCase();
  if (hostname === "api-v2.soundcloud.com") {
    return url.pathname.startsWith("/media/");
  }
  return (
    hostname === "sndcdn.com" ||
    hostname.endsWith(".sndcdn.com") ||
    hostname === "soundcloud.cloud" ||
    hostname.endsWith(".soundcloud.cloud")
  );
};

const makeMediaProxyUrl = (upstreamUrl: string) =>
  `/api/stream?url=${encodeURIComponent(upstreamUrl)}`;

const rewriteHlsManifest = (manifest: string, baseUrl: string) => {
  const proxyUri = (uri: string) => {
    if (!uri || uri.startsWith("data:")) return uri;
    try {
      const absoluteUrl = new URL(uri, baseUrl).toString();
      return isAllowedSoundCloudMediaUrl(absoluteUrl)
        ? makeMediaProxyUrl(absoluteUrl)
        : uri;
    } catch {
      return uri;
    }
  };

  return manifest
    .split(/\r?\n/)
    .map((line) => {
      if (!line) return line;
      if (!line.startsWith("#")) return proxyUri(line.trim());
      return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${proxyUri(uri)}"`);
    })
    .join("\n");
};

const proxyMediaRequest = async (
  req: NextApiRequest,
  res: NextApiResponse,
  upstreamUrl: string,
) => {
  if (!isAllowedSoundCloudMediaUrl(upstreamUrl)) {
    return res.status(400).json({ error: "Unsupported SoundCloud media URL" });
  }

  const upstream = await axios.get(upstreamUrl, {
    responseType: "stream",
    headers: req.headers.range ? { Range: req.headers.range } : undefined,
    maxRedirects: 5,
    timeout: 20000,
    validateStatus: (status) => status >= 200 && status < 500,
  });

  const resolvedUrl =
    upstream.request?.res?.responseUrl || upstream.config.url || upstreamUrl;
  if (!isAllowedSoundCloudMediaUrl(resolvedUrl)) {
    upstream.data.destroy?.();
    return res.status(502).json({ error: "SoundCloud redirected to an unsupported media host" });
  }
  if (upstream.status >= 400) {
    const upstreamStatus = upstream.status;
    const upstreamContentType = upstream.headers["content-type"] || null;
    upstream.data.destroy?.();
    return res.status(upstreamStatus).json({
      error: "SoundCloud media request failed",
      stage: "upstream-media-response",
      upstreamStatus,
      contentType: upstreamContentType,
    });
  }

  const contentType = String(upstream.headers["content-type"] || "");
  const isManifest =
    /mpegurl/i.test(contentType) ||
    /\.m3u8(?:$|\?)/i.test(resolvedUrl) ||
    new URL(resolvedUrl).pathname.endsWith("/stream/hls");

  if (isManifest) {
    const chunks: Buffer[] = [];
    let size = 0;
    const maxManifestBytes = 2 * 1024 * 1024;
    for await (const chunk of upstream.data as AsyncIterable<Buffer | string>) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxManifestBytes) {
        upstream.data.destroy?.();
        return res.status(502).json({ error: "SoundCloud playlist is unexpectedly large" });
      }
      chunks.push(buffer);
    }
    const rawManifest = Buffer.concat(chunks)
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimStart();
    if (!rawManifest.startsWith("#EXTM3U")) {
      const preview = rawManifest.slice(0, 180).replace(/https?:\/\/[^\s"']+/g, "[upstream-url]");
      console.error("SoundCloud HLS endpoint returned a non-manifest response:", {
        host: new URL(resolvedUrl).hostname,
        contentType,
        preview,
      });
      return res.status(502).json({
        error: "SoundCloud returned a non-HLS response for this track",
        contentType: contentType || null,
        preview,
      });
    }
    const body = rewriteHlsManifest(rawManifest, resolvedUrl);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(body);
  }

  for (const header of ["content-type", "content-length", "accept-ranges", "content-range"]) {
    const value = upstream.headers[header];
    if (value) res.setHeader(header, value);
  }
  res.setHeader("Cache-Control", "no-store");
  res.status(upstream.status);
  upstream.data.on("error", (error: Error) => {
    console.error("SoundCloud media proxy error:", error.message);
    if (!res.headersSent) res.status(502);
    res.end();
  });
  upstream.data.pipe(res);
};

const ALLOWED_LICENSE_SYSTEMS = new Set(["widevine", "playready", "fairplay"]);

const readRawBody = async (req: NextApiRequest, maxBytes = 512 * 1024): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      throw new Error("DRM license request body exceeded maximum size");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
};

const proxyDrmLicenseRequest = async (
  req: NextApiRequest,
  res: NextApiResponse,
  system: string,
  licenseToken?: string,
) => {
  if (!ALLOWED_LICENSE_SYSTEMS.has(system)) {
    return res.status(400).json({ error: "Unsupported DRM license system" });
  }
  if (req.method !== "POST" && !(req.method === "GET" && system === "fairplay")) {
    res.setHeader("Allow", system === "fairplay" ? "GET, POST" : "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const targetUrl = new URL(`${SOUNDCLOUD_DRM_LICENSE_BASE}/${system}`);
  if (licenseToken) {
    targetUrl.searchParams.set("license_token", licenseToken);
  }

  const requestBody = req.method === "POST" ? await readRawBody(req) : undefined;
  const contentType =
    typeof req.headers["content-type"] === "string"
      ? req.headers["content-type"]
      : "application/octet-stream";

  const upstream = await axios({
    method: req.method as "GET" | "POST",
    url: targetUrl.toString(),
    data: requestBody,
    responseType: "arraybuffer",
    headers: {
      ...(req.method === "POST" ? { "Content-Type": contentType } : {}),
      Origin: "https://soundcloud.com",
      Referer: "https://soundcloud.com/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    timeout: 15000,
    validateStatus: () => true,
  });

  if (upstream.status >= 400) {
    const preview = Buffer.from(upstream.data || []).toString("utf8").slice(0, 300);
    console.warn("[DRM] Upstream license server rejected request:", {
      system,
      status: upstream.status,
      preview,
    });
  }

  const upstreamType = upstream.headers["content-type"];
  if (upstreamType) {
    res.setHeader("Content-Type", String(upstreamType));
  }
  return res.status(upstream.status).send(Buffer.from(upstream.data || []));
};

export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");

  const { trackId, url, licenseSystem, license_token } = req.query;

  if (typeof licenseSystem === "string") {
    const auth = await getRequestSoundCloudAuthContext(req, res);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    try {
      return await proxyDrmLicenseRequest(
        req,
        res,
        licenseSystem,
        typeof license_token === "string" ? license_token : undefined,
      );
    } catch (error: any) {
      const status = error.response?.status || 502;
      console.error("SoundCloud DRM license proxy failed:", status, error.message);
      if (res.headersSent) return res.end();
      return res.status(status).send(error.message || "DRM license proxy failed");
    }
  }

  if (typeof url === "string") {
    const auth = await getRequestSoundCloudAuthContext(req, res);
    if (!auth) return res.status(401).json({ error: "Not authenticated" });
    try {
      return await proxyMediaRequest(req, res, url);
    } catch (error: any) {
      const status = error.response?.status || 502;
      console.error("SoundCloud media proxy request failed:", status, error.message);
      if (res.headersSent) return res.end();
      return res.status(status).json({
        error: "Unable to proxy SoundCloud media",
        stage: "proxy-upstream-request",
        upstreamStatus: error.response?.status || null,
        upstreamMessage:
          error.response?.data?.message || error.response?.data?.error || null,
      });
    }
  }

  if (!trackId || typeof trackId !== "string") {
    return res.status(400).json({ error: "Missing trackId" });
  }

  let auth = await getRequestSoundCloudAuthContext(req, res);
  if (!auth) auth = await refreshSoundCloudAuth(req, res);
  if (!auth) return res.status(401).json({ error: "Not authenticated" });

  const preferCbc = prefersFairPlayCbc(
    typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined,
    req.query.drm,
  );

  try {
    let resolvedStream: ResolvedStream;
    try {
      resolvedStream = await getStreamUrl(trackId, auth, preferCbc);
    } catch (error: any) {
      if (error.response?.status !== 401) throw error;
      const refreshedAuth = await refreshSoundCloudAuth(req, res, { force: true });
      if (!refreshedAuth) throw error;
      auth = refreshedAuth;
      resolvedStream = await getStreamUrl(trackId, auth, preferCbc);
    }

    if (process.env.NODE_ENV === "development" || process.env.SOUNDCLOUDY_DEBUG_PLAYBACK === "1" || process.env.SOUNDCLOUDY_DEBUG_ALL === "1") {
      console.info(
        `[SoundCloud] Resolved playback stream for track ${trackId}${resolvedStream.drmProtected ? ` (${resolvedStream.drmProtocol})` : ""}`,
      );
    }

    return res.status(200).json({
      streamUrl: makeMediaProxyUrl(resolvedStream.url),
      contentType: "application/vnd.apple.mpegurl",
      drmProtected: resolvedStream.drmProtected,
      ...(resolvedStream.drmProtected
        ? {
            drmProtocol: resolvedStream.drmProtocol,
            licenseAuthToken: resolvedStream.licenseAuthToken,
            drmSystems: {
              widevineLicenseUrl: "/api/stream?licenseSystem=widevine",
              playreadyLicenseUrl: "/api/stream?licenseSystem=playready",
              fairplayLicenseUrl: "/api/stream?licenseSystem=fairplay",
            },
          }
        : {}),
    });
  } catch (error: any) {
    const status = error.status || error.response?.status || 500;
    const providerMessage =
      error.response?.data?.message || error.response?.data?.error || error.message;
    console.error("SoundCloud v2 stream error:", status, providerMessage);
    if (res.headersSent) return res.end();
    return res.status(status).json({
      error: providerMessage || "Failed to get stream",
      ...(error.code ? { code: error.code } : {}),
      stage: error.response?.config?.url?.includes("api-v2.soundcloud.com/tracks/")
        ? "v2 track lookup"
        : "transcoding resolution",
    });
  }
}
