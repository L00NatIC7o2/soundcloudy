export const QUEUE_PANEL_STATES = [320, 420, 540] as const;
export type QueuePanelWidthState = (typeof QUEUE_PANEL_STATES)[number];

export function snapQueuePanelWidth(
  rawWidth: number,
  deadzonePx = 12
): QueuePanelWidthState {
  for (const stop of QUEUE_PANEL_STATES) {
    if (Math.abs(rawWidth - stop) <= deadzonePx) {
      return stop;
    }
  }
  let closest: QueuePanelWidthState = QUEUE_PANEL_STATES[0];
  let bestDist = Math.abs(rawWidth - closest);
  for (const stop of QUEUE_PANEL_STATES) {
    const dist = Math.abs(rawWidth - stop);
    if (dist < bestDist) {
      bestDist = dist;
      closest = stop;
    }
  }
  return closest;
}
