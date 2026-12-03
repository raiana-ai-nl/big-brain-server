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
  /** Most groups one person is placed in (default 1). Never two at the same time, and never two for the same skill. */
  maxGroups?: number;
}

type Open = { key: string; skillId: string; startsAt: string; endsAt: string; capacity: number; uids: string[]; existingId?: string };

const overlaps = (a: Busy, b: Busy) => a.startsAt < b.endsAt && b.startsAt < a.endsAt;

/**
 * Places people who still have room for a group. Pure and deterministic: the same
 * input always gives the same plan. Each person ends up in at most `maxGroups` groups,
 * for different skills and at different times; nobody who is already in a group is moved,
 * and nobody is placed in a group that overlaps a meeting or another group they already have.
 */
export function planMeetups({ people, groups, slots, minSize, now, maxGroups = 1 }: PlannerInput): MeetupPlan {
  // What each person already has: how many groups, for which skills, and when.
  const has = new Map(people.map((p) => [p.uid, { count: 0, skills: new Set<string>(), busy: [...(p.busy ?? [])] }]));
  const take = (uid: string, group: { skillId: string; startsAt: string; endsAt: string }) => {
    const mine = has.get(uid);
    if (!mine) return;
    mine.count++;
    mine.skills.add(group.skillId);
    mine.busy.push({ startsAt: group.startsAt, endsAt: group.endsAt });
  };
  for (const group of groups) for (const uid of group.memberUids) take(uid, group);
  const free = (person: PlannerPerson, period: Busy) => !has.get(person.uid)!.busy.some((busy) => overlaps(busy, period));
  const wants = (person: PlannerPerson, skillId: string) => person.skillIds.includes(skillId) && !has.get(person.uid)!.skills.has(skillId);
  const ordered = [...people].sort((a, b) => a.uid.localeCompare(b.uid));
  const waiting = () => ordered.filter((p) => has.get(p.uid)!.count < maxGroups);

  const usedSlots = new Set(groups.map((g) => g.slotId));
  const freeSlots = slots.filter((s) => !usedSlots.has(s.id) && s.startsAt > now);

  // Groups that can still take people: not started, and (checked on use) not full.
  const open: Open[] = groups
    .filter((g) => g.startsAt > now)
    .map((g) => ({ key: g.id, skillId: g.skillId, startsAt: g.startsAt, endsAt: g.endsAt, capacity: g.capacity, uids: [...g.memberUids], existingId: g.id }));
  const plan: MeetupPlan = { joins: [], newGroups: [], noSlotLeft: [] };
  // Skills that have enough people but no slot in which enough of them are free.
  const noFit = new Set<string>();

  for (;;) {
    // 1. Join groups for your skills that you have time for, until you have enough; the largest one first.
    for (const person of waiting()) {
      while (has.get(person.uid)!.count < maxGroups) {
        const group = open
          .filter((g) => g.uids.length < g.capacity && !g.uids.includes(person.uid) && wants(person, g.skillId) && free(person, g))
          .sort((a, b) => b.uids.length - a.uids.length || a.skillId.localeCompare(b.skillId) || a.key.localeCompare(b.key))[0];
        if (!group) break;
        group.uids.push(person.uid);
        take(person.uid, group);
        if (group.existingId) plan.joins.push({ groupId: group.existingId, uid: person.uid });
        // A group created in this run shares its member list with the plan, so the push above is all it needs.
      }
    }

    // 2. Start a group for the skill most waiting people share and do not have a group for yet.
    const counts = new Map<string, number>();
    for (const person of waiting()) for (const skillId of new Set(person.skillIds)) if (wants(person, skillId)) counts.set(skillId, (counts.get(skillId) ?? 0) + 1);
    const candidates = [...counts].filter(([skillId, n]) => n >= minSize && !noFit.has(skillId)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const best = candidates[0];
    if (!best) break;
    if (freeSlots.length === 0) {
      plan.noSlotLeft = candidates.map(([id]) => id).sort();
      break;
    }
    const [skillId] = best;
    const interested = waiting().filter((p) => wants(p, skillId));
    // The first slot in which enough of them have nothing else.
    const slot = freeSlots.find((s) => interested.filter((p) => free(p, s)).length >= minSize);
    if (!slot) {
      noFit.add(skillId);
      continue;
    }
    freeSlots.splice(freeSlots.indexOf(slot), 1);
    const uids = interested
      .filter((p) => free(p, slot))
      .slice(0, slot.capacity)
      .map((p) => p.uid);
    const group = { skillId, slot, uids };
    plan.newGroups.push(group);
    for (const uid of uids) take(uid, { skillId, startsAt: slot.startsAt, endsAt: slot.endsAt });
    open.push({ key: slot.id, skillId, startsAt: slot.startsAt, endsAt: slot.endsAt, capacity: slot.capacity, uids });
  }
  return plan;
}
