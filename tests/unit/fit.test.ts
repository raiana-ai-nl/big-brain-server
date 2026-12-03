import { describe, expect, it } from 'vitest';
import { fitOf } from '../../src/services/fit.js';

describe('match percentage', () => {
  it('turns points into the percentages of the plan', () => {
    expect([1, 2, 3, 4, 5, 6, 8, 10].map(fitOf)).toEqual([40, 64, 78, 87, 92, 95, 98, 99]);
  });

  it('is 0 without points, never 100, and never lower for more points', () => {
    expect(fitOf(0)).toBe(0);
    expect(fitOf(500)).toBe(99);
    for (let points = 1; points < 40; points++) expect(fitOf(points + 1)).toBeGreaterThanOrEqual(fitOf(points));
  });
});
