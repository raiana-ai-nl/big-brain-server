import type { DatabaseSync } from 'node:sqlite';
import { atomic } from './match-store.js';
import type { PlannerGroup, Slot } from './meetup-planner.js';

export const MEETUP_EVENTS = [
  'GROUP_CREATED',
  'MEMBER_ADDED',
  'INVITE_SENT',
  'INVITE_FAILED',
  'INVITE_SKIPPED',
  'INVITE_RECEIVED',
  'NO_SLOT_LEFT',
  'GOING',
  'NOT_GOING',
  'DESCRIPTION_WRITTEN',
] as const;
export type MeetupEventName = (typeof MEETUP_EVENTS)[number];

/** A member's answer to the invite. Everyone starts as PENDING. */
export type MeetupDecision = 'PENDING' | 'GOING' | 'NOT_GOING';

/** What the agent wrote about a table: what it will discuss and what its people can share. No names. */
export interface TableDescription {
  description: string;
  topics: string[];
  shares: string[];
}

export interface MeetupGroup extends PlannerGroup, Partial<TableDescription> {
  room: string;
  venue: string;
  createdAt: string;
  /** Names of similar skills and interests this table also covers, next to its own. */
  coveredTopics: string[];
  /** How many people were invited when the description was written; 0 when there is none yet. */
  describedMembers: number;
}

export interface MeetupEventRow {
  id: number;
  groupId: string | null;
  event: MeetupEventName;
  uid: string | null;
  deviceId: string | null;
  detail: string | null;
  createdAt: string;
}

export interface NewMeetupEvent {
  groupId?: string;
  event: MeetupEventName;
  uid?: string;
  deviceId?: string;
  detail?: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meetup_groups (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    slot_id TEXT NOT NULL UNIQUE,
    room TEXT NOT NULL,
    venue TEXT NOT NULL,
    starts_at TEXT NOT NULL,
    ends_at TEXT NOT NULL,
    capacity INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meetup_members (
    uid TEXT NOT NULL,
    group_id TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    decision TEXT NOT NULL DEFAULT 'PENDING',
    decided_at TEXT,
    invited INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (uid, group_id)
  );
  CREATE INDEX IF NOT EXISTS meetup_members_group ON meetup_members (group_id);
  CREATE TABLE IF NOT EXISTS meetup_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT,
    event TEXT NOT NULL,
    uid TEXT,
    device_id TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );
`;

type Raw = Record<string, string | number | null>;

/**
 * Meetup groups in the same SQLite file as the matches: which skill and slot
 * a group has (`meetup_groups`), who is in it (`meetup_members`: invited to a few
 * groups, free to join others) and an append-only log of what happened (`meetup_events`).
 */
export class MeetupStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
    // A file from before invites went by push has no device column yet.
    const columns = (this.db.prepare('PRAGMA table_info(meetup_events)').all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes('device_id')) this.db.exec('ALTER TABLE meetup_events ADD COLUMN device_id TEXT');
    // A file from before the yes/no step has no answer per member yet.
    const member = (this.db.prepare('PRAGMA table_info(meetup_members)').all() as { name: string }[]).map((c) => c.name);
    const group = new Set((this.db.prepare('PRAGMA table_info(meetup_groups)').all() as { name: string }[]).map((c) => c.name));
    // Added when tables got a description and similar names.
    const added = { description: 'TEXT', topics: "TEXT NOT NULL DEFAULT '[]'", shares: "TEXT NOT NULL DEFAULT '[]'", covered_topics: "TEXT NOT NULL DEFAULT '[]'", described_members: 'INTEGER NOT NULL DEFAULT 0' };
    for (const [name, type] of Object.entries(added)) if (!group.has(name)) this.db.exec(`ALTER TABLE meetup_groups ADD COLUMN ${name} ${type}`);
    if (!member.includes('decision')) this.db.exec("ALTER TABLE meetup_members ADD COLUMN decision TEXT NOT NULL DEFAULT 'PENDING'");
    if (!member.includes('decided_at')) this.db.exec('ALTER TABLE meetup_members ADD COLUMN decided_at TEXT');
    // A file from when a person could only be in one meetup: rebuilt so they can also join others. All rows were invites.
    if (!member.includes('invited')) {
      atomic(this.db, () => {
        this.db.exec(`ALTER TABLE meetup_members RENAME TO meetup_members_old;
          DROP INDEX IF EXISTS meetup_members_group;
          CREATE TABLE meetup_members (
            uid TEXT NOT NULL,
            group_id TEXT NOT NULL,
            joined_at TEXT NOT NULL,
            decision TEXT NOT NULL DEFAULT 'PENDING',
            decided_at TEXT,
            invited INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (uid, group_id)
          );
          INSERT INTO meetup_members (uid, group_id, joined_at, decision, decided_at) SELECT uid, group_id, joined_at, decision, decided_at FROM meetup_members_old;
          DROP TABLE meetup_members_old;
          CREATE INDEX meetup_members_group ON meetup_members (group_id);`);
      });
    }
  }

  /** Every group with the people invited to it, oldest first. People who joined on their own are not members here. */
  groups(): MeetupGroup[] {
    const members = this.db.prepare('SELECT group_id, uid FROM meetup_members WHERE invited = 1 ORDER BY joined_at, uid').all() as Raw[];
    const rows = this.db.prepare('SELECT * FROM meetup_groups ORDER BY created_at, id').all() as Raw[];
    return rows.map((row) => ({
      id: row.id as string,
      skillId: row.skill_id as string,
      slotId: row.slot_id as string,
      room: row.room as string,
      venue: row.venue as string,
      startsAt: row.starts_at as string,
      endsAt: row.ends_at as string,
      capacity: row.capacity as number,
      createdAt: row.created_at as string,
      memberUids: members.filter((m) => m.group_id === row.id).map((m) => m.uid as string),
      coveredTopics: JSON.parse(row.covered_topics as string) as string[],
      describedMembers: row.described_members as number,
      ...(row.description ? { description: row.description as string, topics: JSON.parse(row.topics as string) as string[], shares: JSON.parse(row.shares as string) as string[] } : {}),
    }));
  }

  /** The groups this account was invited to, the earliest one first. */
  groupsOf(uid: string): MeetupGroup[] {
    return this.groups()
      .filter((group) => group.memberUids.includes(uid))
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
  }

  /** Creates the groups and adds the members in one step. Someone already invited to a group is not added to it twice. */
  place(
    newGroups: { id: string; skillId: string; slot: Slot; venue: string; uids: string[] }[],
    joins: { groupId: string; uid: string }[],
    now: string,
  ): { groupId: string; uid: string }[] {
    return atomic(this.db, () => {
      const placed: { groupId: string; uid: string }[] = [];
      const add = (groupId: string, uid: string) => {
        if (this.db.prepare('SELECT 1 FROM meetup_members WHERE uid = ? AND group_id = ? AND invited = 1').get(uid, groupId)) return;
        // Someone who had joined this group on their own becomes invited and keeps their answer.
        this.db
          .prepare('INSERT INTO meetup_members (uid, group_id, joined_at) VALUES (?, ?, ?) ON CONFLICT (uid, group_id) DO UPDATE SET invited = 1')
          .run(uid, groupId, now);
        this.insertEvent({ groupId, event: 'MEMBER_ADDED', uid }, now);
        placed.push({ groupId, uid });
      };
      for (const group of newGroups) {
        this.db
          .prepare(
            `INSERT INTO meetup_groups (id, skill_id, slot_id, room, venue, starts_at, ends_at, capacity, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(group.id, group.skillId, group.slot.id, group.slot.room, group.venue, group.slot.startsAt, group.slot.endsAt, group.slot.capacity, now);
        this.insertEvent({ groupId: group.id, event: 'GROUP_CREATED', detail: group.skillId }, now);
        for (const uid of group.uids) add(group.id, uid);
      }
      for (const join of joins) add(join.groupId, join.uid);
      return placed;
    });
  }

  /** The similar names a table covers, refreshed whenever people are placed. */
  setCovered(groupId: string, names: string[]): void {
    this.db.prepare('UPDATE meetup_groups SET covered_topics = ? WHERE id = ?').run(JSON.stringify(names), groupId);
  }

  /** Saves what the agent wrote about a table, for the number of people it was written for. */
  describe(groupId: string, text: TableDescription, members: number, now: string): void {
    atomic(this.db, () => {
      this.db
        .prepare('UPDATE meetup_groups SET description = ?, topics = ?, shares = ?, described_members = ? WHERE id = ?')
        .run(text.description, JSON.stringify(text.topics), JSON.stringify(text.shares), members, groupId);
      this.insertEvent({ groupId, event: 'DESCRIPTION_WRITTEN' }, now);
    });
  }

  /** Everyone with an answer for this group: the invited, and people who joined on their own (`invited` false). */
  decisions(groupId: string): { uid: string; decision: MeetupDecision; invited: boolean }[] {
    const rows = this.db.prepare('SELECT uid, decision, invited FROM meetup_members WHERE group_id = ?').all(groupId) as Raw[];
    return rows.map((row) => ({ uid: row.uid as string, decision: row.decision as MeetupDecision, invited: row.invited === 1 }));
  }

  /** Saves a person's answer and logs it. The same answer again changes nothing. Someone not invited gets their own row. */
  decide(groupId: string, uid: string, decision: 'GOING' | 'NOT_GOING', now: string): void {
    atomic(this.db, () => {
      this.db.prepare('INSERT OR IGNORE INTO meetup_members (uid, group_id, joined_at, invited) VALUES (?, ?, ?, 0)').run(uid, groupId, now);
      const { changes } = this.db
        .prepare('UPDATE meetup_members SET decision = ?, decided_at = ? WHERE group_id = ? AND uid = ? AND decision <> ?')
        .run(decision, now, groupId, uid, decision);
      if (changes !== 0) this.insertEvent({ groupId, event: decision, uid }, now);
    });
  }

  log(events: NewMeetupEvent[], now: string): void {
    if (events.length === 0) return;
    atomic(this.db, () => events.forEach((event) => this.insertEvent(event, now)));
  }

  /** Logs that a skill had enough people but no slot, once per skill. */
  logNoSlotLeft(skillIds: string[], now: string): void {
    const known = this.db.prepare("SELECT 1 FROM meetup_events WHERE event = 'NO_SLOT_LEFT' AND detail = ?");
    this.log(
      skillIds.filter((skillId) => !known.get(skillId)).map((skillId) => ({ event: 'NO_SLOT_LEFT' as const, detail: skillId })),
      now,
    );
  }

  /** Logs that the device confirmed the invite, once. Undefined when no invite was sent there. */
  confirmReceived(groupId: string, uid: string, deviceId: string, now: string): { sentAt: string; receivedAt: string } | undefined {
    return atomic(this.db, () => {
      const find = this.db.prepare('SELECT created_at FROM meetup_events WHERE group_id = ? AND device_id = ? AND event = ? ORDER BY id LIMIT 1');
      const sent = find.get(groupId, deviceId, 'INVITE_SENT') as { created_at: string } | undefined;
      if (!sent) return undefined;
      const received = find.get(groupId, deviceId, 'INVITE_RECEIVED') as { created_at: string } | undefined;
      if (!received) this.insertEvent({ groupId, event: 'INVITE_RECEIVED', uid, deviceId }, now);
      return { sentAt: sent.created_at, receivedAt: received?.created_at ?? now };
    });
  }

  /** The log, oldest first. */
  events(): MeetupEventRow[] {
    const rows = this.db.prepare('SELECT * FROM meetup_events ORDER BY id').all() as Raw[];
    return rows.map((row) => ({
      id: row.id as number,
      groupId: row.group_id as string | null,
      event: row.event as MeetupEventName,
      uid: row.uid as string | null,
      deviceId: row.device_id as string | null,
      detail: row.detail as string | null,
      createdAt: row.created_at as string,
    }));
  }

  /** Revoke: takes this account out of its group and deletes its lines from the log. The group stays for the others. */
  forget(uid: string): { memberships: number; events: number } {
    return atomic(this.db, () => {
      const memberships = this.db.prepare('DELETE FROM meetup_members WHERE uid = ?').run(uid);
      const events = this.db.prepare('DELETE FROM meetup_events WHERE uid = ?').run(uid);
      return { memberships: Number(memberships.changes), events: Number(events.changes) };
    });
  }

  private insertEvent(event: NewMeetupEvent, now: string): void {
    this.db
      .prepare('INSERT INTO meetup_events (group_id, event, uid, device_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(event.groupId ?? null, event.event, event.uid ?? null, event.deviceId ?? null, event.detail ?? null, now);
  }
}
