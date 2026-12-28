const SOUNDCLOUD_URL_RE = /^https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/\S+/i;

export function extractSoundCloudUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (SOUNDCLOUD_URL_RE.test(trimmed)) {
    return trimmed;
  }

  const embedded = trimmed.match(/https?:\/\/(?:www\.|m\.|on\.)?soundcloud\.com\/\S+/i);
  return embedded ? embedded[0] : null;
}
