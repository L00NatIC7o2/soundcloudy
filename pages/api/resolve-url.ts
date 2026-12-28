import type { NextApiRequest, NextApiResponse } from "next";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const rawUrl = typeof req.query.url === "string" ? req.query.url.trim() : "";
  if (!rawUrl || !/^https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/\S+/i.test(rawUrl)) {
    return res.status(400).json({ error: "Invalid SoundCloud URL" });
  }

  try {
    const response = await fetch(rawUrl, { redirect: "follow" });
    const resolvedUrl = response.url || rawUrl;
    return res.status(200).json({ url: resolvedUrl });
  } catch (error) {
    return res.status(502).json({ error: "Failed to resolve SoundCloud URL" });
  }
}
