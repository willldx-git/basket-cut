/** Resolve against the committed range, never the previous React render's range. */
export function resolveTrimPlayhead(time: number, clip: { start: number; duration: number }): number {
  return Math.max(clip.start, Math.min(clip.start + clip.duration, time));
}
