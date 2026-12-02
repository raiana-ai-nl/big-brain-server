/** A room and time at the venue. Times are UTC ISO strings. */
export interface Slot {
  id: string;
  room: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
}

/** A period (UTC ISO) in which a person is already expected somewhere. */
export interface Busy {
  startsAt: string;
  endsAt: string;
}

export interface PlannerPerson {
  uid: string;
  skillIds: string[];
  /** Meetings this person already has, e.g. with a match. A group is never planned across them. */
  busy?: Busy[];
}

export interface PlannerGroup {
  id: string;
  skillId: string;
  slotId: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
  memberUids: string[];
}

export interface MeetupPlan {
  /** People added to a group that already exists. */
  joins: { groupId: string; uid: string }[];
  /** Groups to create, each with its slot and first members. */
  newGroups: { skillId: string; slot: Slot; uids: string[] }[];
  /** Skills that had enough people for a group when no slot was free. */
  noSlotLeft: string[];
}

export interface PlannerInput {
  people: PlannerPerson[];
  groups: PlannerGroup[];
  slots: Slot[];
  minSize: number;
  /** UTC ISO time: slots that started before it are not used. */
  now: string;
}

type Open = { key: string; skillId: string; startsAt: string; endsAt: string; capacity: number; uids: string[]; existingId?: string };

const overlaps = (a: Busy, b: Busy) => a.startsAt < b.endsAt && b.startsAt < a.endsAt;
const isFree = (person: PlannerPerson, period: Busy) => !(person.busy ?? []).some((busy) => overlaps(busy, period));

/**
 * Places people who are in no group yet. Pure and deterministic: the same
 * input always gives the same plan. Each person ends up in at most one group,
 * nobody who is already in a group is moved, and nobody is placed in a group
 * that overlaps a meeting they already have.
 */
export function planMeetups({ people, groups, slots, minSize, now }: PlannerInput): MeetupPlan {
  const placed = new Set(groups.flatMap((g) => g.memberUids));
  let waiting = people.filter((p) => !placed.has(p.uid)).sort((a, b) => a.uid.localeCompare(b.uid));
  const usedSlots = new Set(groups.map((g) => g.slotId));
  const freeSlots = slots.filter((s) => !usedSlots.has(s.id) && s.startsAt > now);

  // Groups that can still take people: not started, and (checked on use) not full.
  const open: Open[] = groups
    .filter((g) => g.startsAt > now)
    .map((g) => ({ key: g.id, skillId: g.skillId, startsAt: g.startsAt, endsAt: g.endsAt, capacity: g.capacity, uids: [...g.memberUids], existingId: g.id }));
  const plan: MeetupPlan = { joins: [], newGroups: [], noSlotLeft: [] };
  const created = new Map<string, MeetupPlan['newGroups'][number]>();
  // Skills that have enough people but no slot in which enough of them are free.
  const noFit = new Set<string>();

  for (;;) {
    // 1. Join a group for one of your skills that you have time for; the largest one wins.
    const still: PlannerPerson[] = [];
    for (const person of waiting) {
      const group = open
        .filter((g) => g.uids.length < g.capacity && person.skillIds.includes(g.skillId) && isFree(person, g))
        .sort((a, b) => b.uids.length - a.uids.length || a.skillId.localeCompare(b.skillId) || a.key.localeCompare(b.key))[0];
      if (!group) {
        still.push(person);
        continue;
      }
      group.uids.push(person.uid);
      if (group.existingId) plan.joins.push({ groupId: group.existingId, uid: person.uid });
      else created.get(group.key)!.uids.push(person.uid);
    }
    waiting = still;

    // 2. Start a group for the skill most waiting people share.
    const counts = new Map<string, number>();
    for (const person of waiting) for (const skillId of new Set(person.skillIds)) counts.set(skillId, (counts.get(skillId) ?? 0) + 1);
    const candidates = [...counts].filter(([skillId, n]) => n >= minSize && !noFit.has(skillId)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const best = candidates[0];
    if (!best) break;
    if (freeSlots.length === 0) {
      plan.noSlotLeft = candidates.map(([id]) => id).sort();
      break;
    }
    const [skillId] = best;
    const interested = waiting.filter((p) => p.skillIds.includes(skillId));
    // The first slot in which enough of them have no other meeting.
    const slot = freeSlots.find((s) => interested.filter((p) => isFree(p, s)).length >= minSize);
    if (!slot) {
      noFit.add(skillId);
      continue;
    }
    freeSlots.splice(freeSlots.indexOf(slot), 1);
    const uids = interested
      .filter((p) => isFree(p, slot))
      .slice(0, slot.capacity)
      .map((p) => p.uid);
    const group = { skillId, slot, uids };
    plan.newGroups.push(group);
    created.set(slot.id, group);
    // The array is shared with the plan, so later joins in this run land in it too.
    open.push({ key: slot.id, skillId, startsAt: slot.startsAt, endsAt: slot.endsAt, capacity: slot.capacity, uids });
    waiting = waiting.filter((p) => !uids.includes(p.uid));
  }
  return plan;
}
