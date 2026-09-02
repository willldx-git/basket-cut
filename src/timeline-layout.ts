/** Keep the supported zoom limits while fitting the committed clip from its start. */
export function fittedClipViewport(clip: { start: number; duration: number }) {
  return { start: clip.start, visibleSeconds: Math.max(2, Math.min(6, clip.duration)) };
}

/** Offscreen edges must not masquerade as visible, inset restore controls. */
export function visibleEdgePosition(time: number, start: number, duration: number): number | null {
  const position = (time - start) / Math.max(duration, 0.001) * 100;
  return position < -0.001 || position > 100.001 ? null : Math.max(0, Math.min(100, position));
}
