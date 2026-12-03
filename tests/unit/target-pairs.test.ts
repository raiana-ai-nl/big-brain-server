import { describe, expect, it } from 'vitest';
import { looksLikeInvestor, ruleFor, TARGET_RULES } from '../../src/services/target-pairs.js';

describe('targets that go together', () => {
  it('has a rule for each of the six targets the app offers', () => {
    const offered = ['Hiring', 'Looking for a job', 'Finding a co-founder', 'Learning', 'Meeting investors', 'Just networking'];
    for (const target of offered) expect(ruleFor(target), target).toBeDefined();
    expect(Object.keys(TARGET_RULES)).toHaveLength(offered.length);
    expect(ruleFor('Something else')).toBeUndefined();
  });

  it('pairs hiring with job seekers in both directions, and the same-target ones with themselves', () => {
    expect(ruleFor('Hiring')!.with).toEqual(['looking for a job']);
    expect(ruleFor(' looking for a JOB ')!.with).toEqual(['hiring']);
    for (const same of ['finding a co-founder', 'learning', 'just networking']) expect(ruleFor(same)!.with).toEqual([same]);
    // Investors have no target of their own: they are found by their profile.
    expect(ruleFor('Meeting investors')).toMatchObject({ with: [], also: 'investors' });
  });

  it('recognises an investor by headline or role title', () => {
    expect(looksLikeInvestor(['Partner at Northzone, early-stage investor'])).toBe(true);
    expect(looksLikeInvestor([null, 'Angel', undefined])).toBe(true);
    expect(looksLikeInvestor(['Venture Capital Associate'])).toBe(true);
    expect(looksLikeInvestor(['Software engineer', 'Partner manager', 'Fundraising lead'])).toBe(false);
    expect(looksLikeInvestor([])).toBe(false);
  });
});
