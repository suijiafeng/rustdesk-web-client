/** Keep the collapsed tab away from screen corners. */
export function clampToolbarX(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(0.88, Math.max(0.12, ratio));
}
