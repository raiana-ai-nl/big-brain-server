import { describe, expect, it } from 'vitest';
import { planMeetups, type PlannerGroup, type PlannerPerson, type Slot } from '../../src/services/meetup-planner.js';

const NOW = '2026-12-05T08:00:00.000Z';
const slot = (id: string, capacity = 8, startsAt = '2026-12-05T09:00:00.000Z'): Slot => ({
  id,
  room: `Room ${id}`,
  startsAt,
  endsAt: '2026-12-05T09:30:00.000Z',
  capacity,
});
const person = (uid: string, ...skillIds: string[]): PlannerPerson => ({ uid, skillIds });
const group = (id: string, skillId: string, memberUids: string[], capacity = 8, startsAt = '2026-12-05T09:00:00.000Z'): PlannerGroup => ({
  id,
  skillId,
  slotId: `slot-${id}`,
  startsAt,
  endsAt: '2026-12-05T09:30:00.000Z',
  capacity,
  memberUids,
});
const plan = (people: PlannerPerson[], groups: PlannerGroup[] = [], slots: Slot[] = [slot('a'), slot('b')], minSize = 3) =>
  planMeetups({ people, groups, slots, minSize, now: NOW });

describe('meetup planner', () => {
  it('forms no group below the minimum size', () => {
    expect(plan([person('u1', 'neo4j'), person('u2', 'neo4j')])).toEqual({ joins: [], newGroups: [], noSlotLeft: [] });
  });

  it('forms a group in the first free slot once enough people share a skill', () => {
    const result = plan([person('u1', 'neo4j'), person('u2', 'neo4j'), person('u3', 'neo4j', 'rust')]);
    expect(result.newGroups).toEqual([{ skillId: 'neo4j', slot: slot('a'), uids: ['u1', 'u2', 'u3'] }]);
    expect(result.joins).toEqual([]);
  });

  it('puts each person in one group only: the skill shared by the most people', () => {
    const people = [
      person('u1', 'neo4j', 'rust'),
      person('u2', 'neo4j', 'rust'),
      person('u3', 'neo4j', 'rust'),
      person('u4', 'neo4j'),
      person('u5', 'rust'),
      person('u6', 'rust'),
      person('u7', 'neo4j'),
      person('u8', 'neo4j'),
    ];
    const result = plan(people);
    // Neo4j has six people and rust five, so neo4j goes first and takes u1 to u3; rust is then left with two.
    expect(result.newGroups).toEqual([{ skillId: 'neo4j', slot: slot('a'), uids: ['u1', 'u2', 'u3', 'u4', 'u7', 'u8'] }]);
    const placed = result.newGroups.flatMap((g) => g.uids);
    expect(new Set(placed).size).toBe(placed.length);
  });

  it('lets a later person join the existing group for their skill and never moves anyone', () => {
    const existing = group('g1', 'neo4j', ['u1', 'u2', 'u3']);
    const result = plan([person('u1', 'neo4j'), person('u2', 'neo4j'), person('u3', 'neo4j'), person('u4', 'rust', 'neo4j')], [existing]);
    expect(result).toEqual({ joins: [{ groupId: 'g1', uid: 'u4' }], newGroups: [], noSlotLeft: [] });
  });

  it('joins the largest group when several skills have one', () => {
    const groups = [group('g1', 'rust', ['a', 'b', 'c']), group('g2', 'neo4j', ['d', 'e', 'f', 'g'])];
    expect(plan([person('u1', 'rust', 'neo4j')], groups).joins).toEqual([{ groupId: 'g2', uid: 'u1' }]);
  });

  it('starts a second group for a skill whose group is full', () => {
    const full = group('g1', 'neo4j', ['a', 'b', 'c'], 3);
    const people = ['u1', 'u2', 'u3'].map((uid) => person(uid, 'neo4j'));
    const result = plan(people, [full]);
    expect(result.joins).toEqual([]);
    expect(result.newGroups).toEqual([{ skillId: 'neo4j', slot: slot('a'), uids: ['u1', 'u2', 'u3'] }]);
  });

  it('fills a new group to the slot capacity and leaves the rest waiting', () => {
    const people = ['u1', 'u2', 'u3', 'u4'].map((uid) => person(uid, 'neo4j'));
    const result = plan(people, [], [slot('a', 3), slot('b', 3)]);
    // The fourth person alone is below the minimum for a second group.
    expect(result.newGroups).toEqual([{ skillId: 'neo4j', slot: slot('a', 3), uids: ['u1', 'u2', 'u3'] }]);
  });

  it('reports the skill when no slot is left, and creates nothing', () => {
    const people = ['u1', 'u2', 'u3'].map((uid) => person(uid, 'neo4j'));
    expect(plan(people, [], [])).toEqual({ joins: [], newGroups: [], noSlotLeft: ['neo4j'] });
    // A slot taken by an existing group is not free either.
    const taken = { ...group('g1', 'rust', ['a', 'b', 'c']), slotId: 'a' };
    expect(plan(people, [taken], [slot('a')]).noSlotLeft).toEqual(['neo4j']);
  });

  it('ignores slots and groups that already started', () => {
    const started = '2026-12-05T07:00:00.000Z';
    const people = ['u1', 'u2', 'u3'].map((uid) => person(uid, 'neo4j'));
    expect(plan(people, [], [slot('old', 8, started), slot('b')]).newGroups[0]!.slot.id).toBe('b');
    // Nobody joins a meetup that is already running: a new group is formed instead.
    const running = group('g1', 'neo4j', ['a', 'b', 'c'], 8, started);
    const result = plan(people, [running]);
    expect(result.joins).toEqual([]);
    expect(result.newGroups).toHaveLength(1);
  });

  describe('people who already have a meeting', () => {
    const LATER = '2026-12-05T11:00:00.000Z';
    const later = (id: string): Slot => ({ ...slot(id, 8, LATER), endsAt: '2026-12-05T11:30:00.000Z' });
    // A meeting with a match from 09:15 to 09:30, inside the first slot (09:00 to 09:30).
    const meeting = { startsAt: '2026-12-05T09:15:00.000Z', endsAt: '2026-12-05T09:30:00.000Z' };
    const busy = (uid: string, ...skillIds: string[]): PlannerPerson => ({ uid, skillIds, busy: [meeting] });

    it('moves the group to the first slot in which enough of them are free', () => {
      const people = [busy('u1', 'neo4j'), person('u2', 'neo4j'), person('u3', 'neo4j')];
      const result = plan(people, [], [slot('a'), later('b')]);
      // Only two are free at 09:00, so the group takes the later slot, where all three are.
      expect(result.newGroups).toEqual([{ skillId: 'neo4j', slot: later('b'), uids: ['u1', 'u2', 'u3'] }]);
    });

    it('leaves a busy person out of a group that still has enough people, and never joins them later', () => {
      const people = [busy('u1', 'neo4j'), person('u2', 'neo4j'), person('u3', 'neo4j'), person('u4', 'neo4j')];
      const first = plan(people, [], [slot('a')]);
      expect(first.newGroups).toEqual([{ skillId: 'neo4j', slot: slot('a'), uids: ['u2', 'u3', 'u4'] }]);
      // On the next run the group exists; u1 is still not added to it.
      const existing = group('g1', 'neo4j', ['u2', 'u3', 'u4']);
      expect(plan(people, [existing], [slot('a')])).toEqual({ joins: [], newGroups: [], noSlotLeft: [] });
    });

    it('forms no group when no slot fits enough people, and still plans the other skills', () => {
      const people = [busy('u1', 'neo4j'), busy('u2', 'neo4j'), person('u3', 'neo4j'), person('u4', 'rust'), person('u5', 'rust'), person('u6', 'rust')];
      const result = plan(people, [], [slot('a')]);
      expect(result.newGroups).toEqual([{ skillId: 'rust', slot: slot('a'), uids: ['u4', 'u5', 'u6'] }]);
      // Slots existed, so this is not a case of running out of them.
      expect(result.noSlotLeft).toEqual([]);
    });

    it('counts a meeting that only touches the slot as free time', () => {
      const before = { startsAt: '2026-12-05T08:45:00.000Z', endsAt: '2026-12-05T09:00:00.000Z' };
      const people = [{ uid: 'u1', skillIds: ['neo4j'], busy: [before] }, person('u2', 'neo4j'), person('u3', 'neo4j')];
      expect(plan(people, [], [slot('a')]).newGroups[0]!.uids).toEqual(['u1', 'u2', 'u3']);
    });
  });

  describe('with several groups per person', () => {
    const at = (id: string, hour: string): Slot => ({ id, room: `Room ${id}`, startsAt: `2026-12-05T${hour}:00:00.000Z`, endsAt: `2026-12-05T${hour}:30:00.000Z`, capacity: 8 });
    const many = (people: PlannerPerson[], groups: PlannerGroup[], slots: Slot[], maxGroups: number) => planMeetups({ people, groups, slots, minSize: 2, now: NOW, maxGroups });

    it('gives each person a group per shared skill, at different times, up to the limit', () => {
      const people = [person('a', 's1', 's2', 's3'), person('b', 's1', 's2', 's3')];
      const result = many(people, [], [at('x', '09'), at('y', '09'), at('z', '10'), at('w', '11')], 2);
      // Two groups each, not three; the second room at nine is skipped because both are busy then.
      expect(result.newGroups.map((g) => [g.skillId, g.slot.id, g.uids])).toEqual([
        ['s1', 'x', ['a', 'b']],
        ['s2', 'z', ['a', 'b']],
      ]);
    });

    it('lets someone with a group join another one for a different skill, but not one at the same time or for the same skill', () => {
      const existing = [
        group('g1', 's1', ['a', 'b'], 8, '2026-12-05T09:00:00.000Z'),
        group('g2', 's2', ['c', 'd'], 8, '2026-12-05T09:00:00.000Z'),
        group('g3', 's3', ['c', 'd'], 8, '2026-12-05T10:00:00.000Z'),
        group('g4', 's1', ['e', 'f'], 8, '2026-12-05T11:00:00.000Z'),
      ];
      const result = many([person('a', 's1', 's2', 's3')], existing, [], 3);
      // g2 clashes with a's own group, g4 is for a skill a already has a group for: only g3 is left.
      expect(result.joins).toEqual([{ groupId: 'g3', uid: 'a' }]);
    });

    it('still places nobody twice in the same group', () => {
      const existing = [group('g1', 's1', ['a', 'b'])];
      expect(many([person('a', 's1'), person('b', 's1')], existing, [at('x', '10')], 3)).toEqual({ joins: [], newGroups: [], noSlotLeft: [] });
    });
  });

  it('gives the same plan for the same people in any order', () => {
    const people = [person('u3', 'rust', 'neo4j'), person('u1', 'neo4j'), person('u2', 'neo4j', 'rust'), person('u4', 'rust'), person('u5', 'rust')];
    expect(plan([...people].reverse())).toEqual(plan(people));
  });
});
