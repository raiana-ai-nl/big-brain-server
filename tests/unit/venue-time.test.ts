import { describe, expect, it } from 'vitest';
import { zonedToUtc } from '../../src/services/venue-time.js';

describe('zonedToUtc', () => {
  it('converts a venue time to UTC, in winter and in summer', () => {
    expect(zonedToUtc('2026-12-05T10:00', 'Europe/Amsterdam')).toBe('2026-12-05T09:00:00.000Z');
    expect(zonedToUtc('2026-07-01T10:00', 'Europe/Amsterdam')).toBe('2026-07-01T08:00:00.000Z');
    expect(zonedToUtc('2026-12-05T10:00:30', 'UTC')).toBe('2026-12-05T10:00:30.000Z');
    expect(zonedToUtc('2026-12-05T10:00', 'America/New_York')).toBe('2026-12-05T15:00:00.000Z');
  });

  it('rejects a time in another shape and an unknown timezone', () => {
    expect(() => zonedToUtc('5 December 10:00', 'Europe/Amsterdam')).toThrow(/not a local time/);
    expect(() => zonedToUtc('2026-12-05T10:00', 'Mars/Olympus')).toThrow();
  });
});
