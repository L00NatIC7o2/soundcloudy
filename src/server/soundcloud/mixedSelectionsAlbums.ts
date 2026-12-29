import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";
import { resolveSoundCloudV2Credentials } from "./v2Client";

const CACHE_TTL_MS = 5 * 60 * 1000;
let cachedAlbums: { items: any[]; expiresAt: number } | null = null;

const isAlbumLike = (item: any) =>
  Boolean(
    item &&
      (item.is_album ||
        item.kind === "album" ||
        item.kind === "system-playlist" ||
        item.release_title ||
        item.label_name ||
        ["album", "ep", "single", "compilation"].includes(
          String(item.set_type || item.release_type || "").toLowerCase(),
        )),
  );

const extractItemsFromSection = (section: any): any[] => {
  const candidates: any[] = [];
  if (Array.isArray(section?.items?.collection)) candidates.push(...section.items.collection);
  if (Array.isArray(section?.items)) candidates.push(...section.items);
  if (Array.isArray(section?.collection)) candidates.push(...section.collection);
  if (section?.item) candidates.push(section.item);
  if (section?.playlist) candidates.push(section.playlist);
  if (section?.album) candidates.push(section.album);
  return candidates;
};

export const fetchMixedSelectionsAlbums = async (
  req: NextApiRequest,
  res: NextApiResponse,
  token: string,
): Promise<any[]> => {
  if (cachedAlbums && cachedAlbums.expiresAt > Date.now()) {
    return cachedAlbums.items;
  }

  const creds = await resolveSoundCloudV2Credentials(req, res);
  const params: Record<string, string | number> = {
    client_id: creds.clientId,
    app_locale: creds.appLocale || "en",
    limit: 50,
    offset: 0,
    linked_partitioning: 1,
  };
  if (creds.appVersion) params.app_version = creds.appVersion;

  const response = await axios.get("https://api-v2.soundcloud.com/mixed-selections", {
    params,
    headers: {
      Authorization: `OAuth ${token}`,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "Accept-Language": "en-US,en;q=0.9",
      "Device-Locale": "en-US",
      "X-Client-Id": creds.clientId,
      Origin: "https://soundcloud.com",
      Referer: "https://soundcloud.com/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
    },
    timeout: 8000,
  });

  const sections = Array.isArray(response.data)
    ? response.data
    : Array.isArray(response.data?.collection)
      ? response.data.collection
      : [];

  const seen = new Set<string>();
  const albums: any[] = [];

  for (const section of sections) {
    const rawItems = extractItemsFromSection(section);
    for (const raw of rawItems) {
      const item = raw?.playlist || raw?.album || raw?.item || raw;
      if (!item?.id || !isAlbumLike(item)) continue;
      const key = String(item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      albums.push({ ...item, is_album: true, set_type: item?.set_type || "album" });
    }
  }

  cachedAlbums = { items: albums, expiresAt: Date.now() + CACHE_TTL_MS };
  return albums;
};
