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
] as const;
export type MeetupEventName = (typeof MEETUP_EVENTS)[number];

export interface MeetupGroup extends PlannerGroup {
  room: string;
  venue: string;
  createdAt: string;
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
    uid TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    joined_at TEXT NOT NULL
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
 * a group has (`meetup_groups`), who is in it (`meetup_members`, one group per
 * person) and an append-only log of what happened (`meetup_events`).
 */
export class MeetupStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
    // A file from before invites went by push has no device column yet.
    const columns = (this.db.prepare('PRAGMA table_info(meetup_events)').all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes('device_id')) this.db.exec('ALTER TABLE meetup_events ADD COLUMN device_id TEXT');
  }

  /** Every group with its members, oldest first. */
  groups(): MeetupGroup[] {
    const members = this.db.prepare('SELECT group_id, uid FROM meetup_members ORDER BY joined_at, uid').all() as Raw[];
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
    }));
  }

  /** The group this account is in, if any. */
  groupOf(uid: string): MeetupGroup | undefined {
    return this.groups().find((group) => group.memberUids.includes(uid));
  }

  /** Creates the groups and adds the members in one step. A person already in a group is left where they are. */
  place(
    newGroups: { id: string; skillId: string; slot: Slot; venue: string; uids: string[] }[],
    joins: { groupId: string; uid: string }[],
    now: string,
  ): { groupId: string; uid: string }[] {
    return atomic(this.db, () => {
      const placed: { groupId: string; uid: string }[] = [];
      const add = (groupId: string, uid: string) => {
        const { changes } = this.db.prepare('INSERT OR IGNORE INTO meetup_members (uid, group_id, joined_at) VALUES (?, ?, ?)').run(uid, groupId, now);
        if (changes === 0) return;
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
