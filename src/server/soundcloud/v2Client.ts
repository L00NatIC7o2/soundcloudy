import type { NextApiRequest, NextApiResponse } from "next";
import {
  getRequestSoundCloudAuthContext,
  getRequestSoundCloudWebCredentials,
} from "../auth/soundcloud";
import { getSoundCloudWebClientId } from "./webClientId";

const FALLBACK_V2_CLIENT_ID = "BecG5WJDDxYMffAfWcjJleNqrGyJyZhI";
const FALLBACK_APP_VERSION = "1797597402";

export type SoundCloudV2Credentials = {
  clientId: string;
  appVersion: string;
  appLocale: string;
};

function extractClientIdFromJwt(token?: string | null): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    return typeof payload?.client_id === "string" &&
      payload.client_id.length > 0
      ? payload.client_id
      : null;
  } catch {
    return null;
  }
}

export const resolveSoundCloudV2Credentials = async (
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<SoundCloudV2Credentials> => {
  const stored = await getRequestSoundCloudWebCredentials(req, res);
  let clientId = stored?.clientId || null;

  if (!clientId) {
    try {
      const auth = await getRequestSoundCloudAuthContext(req, res);
      clientId = extractClientIdFromJwt(auth?.rawToken);
    } catch {
      // Fall through to scraper/fallback below.
    }
  }

  if (!clientId) {
    try {
      clientId = await getSoundCloudWebClientId(FALLBACK_V2_CLIENT_ID);
    } catch {
      clientId = FALLBACK_V2_CLIENT_ID;
    }
  }

  return {
    clientId,
    appVersion:
      stored?.appVersion ||
      process.env.SOUNDCLOUD_APP_VERSION ||
      FALLBACK_APP_VERSION,
    appLocale: stored?.appLocale || process.env.SOUNDCLOUD_APP_LOCALE || "en",
  };
};

export const getSoundCloudV2Params = (
  creds: SoundCloudV2Credentials,
  extra?: Record<string, string | number | boolean | undefined>,
) => ({
  client_id: creds.clientId,
  app_version: creds.appVersion,
  app_locale: creds.appLocale,
  ...extra,
});

export const getSoundCloudV2Headers = (
  token: string,
  creds: SoundCloudV2Credentials,
) => ({
  Authorization: `OAuth ${token}`,
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Device-Locale": creds.appLocale,
  "X-Client-Id": creds.clientId,
  Origin: "https://soundcloud.com",
  Referer: "https://soundcloud.com/",
});
