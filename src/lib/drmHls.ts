import Hls, { type ErrorData, type HlsConfig } from "hls.js";

export type SoundCloudStreamPayload = {
  streamUrl: string;
  contentType?: string;
  drmProtected?: boolean;
  drmProtocol?: string;
  licenseAuthToken?: string;
  drmSystems?: {
    widevineLicenseUrl?: string;
    playreadyLicenseUrl?: string;
    fairplayLicenseUrl?: string;
  };
};

const DEFAULT_LICENSE_BASE = "/api/stream?licenseSystem=";

const DRM_FATAL_ERROR_DETAILS = new Set<string>([
  "keySystemNoKeys",
  "keySystemNoAccess",
  "keySystemNoSession",
  "keySystemNoConfiguredLicense",
  "keySystemLicenseRequestFailed",
  "keySystemServerCertificateRequestFailed",
  "keySystemServerCertificateUpdateFailed",
  "keySystemSessionUpdateFailed",
  "keySystemStatusOutputRestricted",
  "keySystemStatusInternalError",
  "keySystemError",
]);

const encodeFairPlayPayload = (
  licenseChallenge: Uint8Array,
  decryptUri?: string,
) => {
  const binary = Array.from(licenseChallenge, (byte) =>
    String.fromCharCode(byte),
  ).join("");
  const assetId = String(decryptUri || "").replace(/^skd:\/\//i, "");
  return `spc=${btoa(binary)}&assetId=${encodeURIComponent(assetId)}`;
};

/**
 * Create an Hls instance configured for plain or EME DRM-protected SoundCloud
 * HLS streams.
 */
export const createSoundCloudHls = (
  streamData: SoundCloudStreamPayload,
  baseConfig: Partial<HlsConfig> = {},
): Hls => {
  if (!streamData.drmProtected) {
    return new Hls(baseConfig);
  }

  if (
    typeof window === "undefined" ||
    typeof window.MediaKeys === "undefined" ||
    !navigator.requestMediaKeySystemAccess
  ) {
    throw new Error(
      "DRM playback requires a browser with MediaKeys/EME support over HTTPS or localhost.",
    );
  }

  if (!streamData.licenseAuthToken) {
    throw new Error(
      "SoundCloud did not provide a DRM license token for this track.",
    );
  }

  const licenseAuthToken = streamData.licenseAuthToken;
  const widevineUrl =
    streamData.drmSystems?.widevineLicenseUrl ||
    `${DEFAULT_LICENSE_BASE}widevine`;
  const playreadyUrl =
    streamData.drmSystems?.playreadyLicenseUrl ||
    `${DEFAULT_LICENSE_BASE}playready`;
  const fairplayUrl =
    streamData.drmSystems?.fairplayLicenseUrl ||
    `${DEFAULT_LICENSE_BASE}fairplay`;

  const drmSystems: NonNullable<HlsConfig["drmSystems"]> = {
    ["com.widevine.alpha" as any]: { licenseUrl: widevineUrl },
    ["com.microsoft.playready" as any]: { licenseUrl: playreadyUrl },
    ["com.apple.fps" as any]: {
      licenseUrl: fairplayUrl,
      serverCertificateUrl: fairplayUrl,
    },
  };

  return new Hls({
    ...baseConfig,
    emeEnabled: true,
    drmSystems,
    licenseXhrSetup(xhr, url, keyContext, licenseChallenge) {
      const targetUrl = new URL(url, window.location.origin);
      targetUrl.searchParams.set("license_token", licenseAuthToken);
      xhr.open("POST", targetUrl.toString(), true);

      if (keyContext.keySystem === ("com.apple.fps" as any)) {
        xhr.setRequestHeader("Content-Type", "application/json");
        xhr.withCredentials = false;
        return encodeFairPlayPayload(
          licenseChallenge,
          keyContext.decryptdata?.uri,
        );
      }

      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      return licenseChallenge;
    },
    licenseResponseCallback(xhr, _url, keyContext) {
      const response = xhr.response;
      if (keyContext.keySystem === ("com.apple.fps" as any)) {
        const decoded = new TextDecoder().decode(response).trim();
        const binary = atob(decoded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
      }
      return response;
    },
  });
};

const readLicenseErrorBody = (networkDetails: unknown): string => {
  const xhr = networkDetails as XMLHttpRequest | undefined;
  const response = xhr?.response;
  if (!response) return "";
  try {
    if (typeof response === "string") return response.trim();
    if (response instanceof ArrayBuffer) {
      return new TextDecoder().decode(response).trim();
    }
    if (ArrayBuffer.isView(response)) {
      return new TextDecoder().decode(response).trim();
    }
  } catch {
    return "";
  }
  return "";
};

/**
 * Format fatal Hls.js errors with clearer diagnostics for DRM key-system failures.
 */
export const formatSoundCloudHlsError = (data: ErrorData): string => {
  const details = String(data.details || "HLS stream failed to load");
  const reason = typeof data.reason === "string" && data.reason ? `: ${data.reason}` : "";

  if (details === "keySystemNoAccess") {
    return "DRM playback is unavailable in this app/browser (no Widevine, PlayReady, or FairPlay CDM access). Try opening Soundcloudy in Chrome, Edge, Firefox, or Safari.";
  }
  if (details === "keySystemLicenseRequestFailed") {
    const status = data.response?.code ? ` (${data.response.code})` : "";
    const body = readLicenseErrorBody(data.networkDetails);
    if (body) {
      console.error("[DRM] License server rejected request:", {
        status: data.response?.code,
        url: data.response?.url,
        body,
      });
    }
    return `DRM license request failed${status}${reason}${body ? ` - ${body.slice(0, 200)}` : ""}`;
  }
  if (DRM_FATAL_ERROR_DETAILS.has(details)) {
    return `DRM playback error (${details})${reason}`;
  }
  return `${details}${reason}`;
};
