import type { NextApiRequest, NextApiResponse } from "next";
import axios from "axios";

const soundCloudImageHosts = new Set([
  "i1.sndcdn.com",
  "i2.sndcdn.com",
  "i3.sndcdn.com",
  "i4.sndcdn.com",
]);

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end("Method not allowed.");
  }

  const imageUrl = typeof req.query.url === "string" ? req.query.url : "";
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(imageUrl);
  } catch {
    return res.status(400).end("A valid artwork URL is required.");
  }

  if (
    parsedUrl.protocol !== "https:" ||
    !soundCloudImageHosts.has(parsedUrl.hostname) ||
    !/\.(?:jpe?g|png|webp)$/i.test(parsedUrl.pathname)
  ) {
    return res.status(400).end("Only SoundCloud artwork URLs are supported.");
  }

  try {
    const response = await axios.get<ArrayBuffer>(parsedUrl.toString(), {
      responseType: "arraybuffer",
      timeout: 8000,
      maxRedirects: 0,
      maxContentLength: 5 * 1024 * 1024,
      maxBodyLength: 5 * 1024 * 1024,
      headers: { Accept: "image/avif,image/webp,image/png,image/jpeg" },
    });
    const contentType = String(response.headers["content-type"] || "")
      .split(";")[0]
      .toLowerCase();
    if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
      return res.status(415).end("The artwork provider returned an unsupported image.");
    }

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=86400, stale-while-revalidate=604800");
    return res.status(200).send(Buffer.from(response.data));
  } catch (error) {
    if (axios.isAxiosError(error)) {
      console.warn("Could not retrieve SoundCloud artwork for color extraction:", {
        status: error.response?.status,
        message: error.message,
      });
    } else {
      console.error("Unexpected artwork proxy failure:", error);
    }
    return res.status(502).end("Could not retrieve artwork.");
  }
}
