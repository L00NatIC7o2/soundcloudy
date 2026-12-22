const colorCache = new Map<string, string>();
const MAX_CACHE_SIZE = 80;

const rememberColor = (imageUrl: string, color: string) => {
  if (!colorCache.has(imageUrl) && colorCache.size >= MAX_CACHE_SIZE) {
    const oldestImage = colorCache.keys().next().value;
    if (oldestImage) colorCache.delete(oldestImage);
  }
  colorCache.set(imageUrl, color);
};

export async function getArtworkDominantColor(imageUrl: string): Promise<string> {
  const cached = colorCache.get(imageUrl);
  if (cached) return cached;

  const response = await fetch(`/api/artwork?url=${encodeURIComponent(imageUrl)}`);
  if (!response.ok) {
    throw new Error(`Could not load artwork for color extraction (${response.status}).`);
  }

  const bitmap = await createImageBitmap(await response.blob());
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Canvas is unavailable for artwork color extraction.");
    canvas.width = 32;
    canvas.height = 32;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const buckets = new Map<number, { count: number; red: number; green: number; blue: number }>();
    for (let index = 0; index < pixels.length; index += 4) {
      const red = pixels[index];
      const green = pixels[index + 1];
      const blue = pixels[index + 2];
      if (pixels[index + 3] < 180 || Math.max(red, green, blue) < 28) continue;

      const key = ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3);
      const bucket = buckets.get(key) || { count: 0, red: 0, green: 0, blue: 0 };
      bucket.count += 1;
      bucket.red += red;
      bucket.green += green;
      bucket.blue += blue;
      buckets.set(key, bucket);
    }

    const dominant = [...buckets.values()].sort(
      (first, second) => second.count - first.count,
    )[0];
    if (!dominant) throw new Error("Artwork did not contain usable color pixels.");

    const color = `#${[dominant.red, dominant.green, dominant.blue]
      .map((channel) =>
        Math.round(channel / dominant.count)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;
    rememberColor(imageUrl, color);
    return color;
  } finally {
    bitmap.close();
  }
}
