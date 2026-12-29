export const PINNED_SCREEN_KEY = "discover";
export const MAX_CACHED_SCREENS = 6;

export function updateCachedScreens(
  prev: string[],
  activeKey: string,
  maxCached = MAX_CACHED_SCREENS,
): string[] {
  const normalizedActive = activeKey || PINNED_SCREEN_KEY;
  const next = [normalizedActive, ...prev.filter((k) => k !== normalizedActive)];

  if (!next.includes(PINNED_SCREEN_KEY)) {
    next.push(PINNED_SCREEN_KEY);
  }

  while (next.length > maxCached) {
    const evictIdx = [...next]
      .map((k, i) => ({ k, i }))
      .reverse()
      .find(({ k }) => k !== PINNED_SCREEN_KEY)?.i;
    if (evictIdx === undefined) break;
    next.splice(evictIdx, 1);
  }

  return next;
}
