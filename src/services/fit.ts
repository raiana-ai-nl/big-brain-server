// Each extra point closes this share of the remaining gap to 100: 1 point is 40%, 3 points 78%.
const GAP_KEPT = 0.6;

/** A match's points as a percentage that rises fast at first and levels off. Never 100. */
export function fitOf(score: number): number {
  if (score <= 0) return 0;
  return Math.min(99, Math.round(100 * (1 - GAP_KEPT ** score)));
}
