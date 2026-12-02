import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { notFound } from '../errors.js';
import type { Meetup, MeetupReceived } from '../schemas/meetups.js';
import type { DatabaseService } from './database.js';
import type { MatchingService } from './matching.js';
import { loadOwnedDevice } from './devices.js';
import { planMeetups, type Slot } from './meetup-planner.js';
import type { MeetupGroup, MeetupStore, NewMeetupEvent } from './meetup-store.js';
import type { NotificationService, PushPayload } from './notifications.js';
import type { ResourceSeed, ResourceStore } from './resource-store.js';
import { zonedToUtc } from './venue-time.js';

const DEFAULT_CAPACITY = 8;
// The push says only that there is an invite; the app reads the room and time over the API.
const ALERT = { title: 'Big Brain', body: 'You are invited to a meetup' };

/** The organisers' list of rooms and times, with the times already in UTC. */
export interface MeetupSchedule {
  venue: string;
  timezone: string;
  slots: Slot[];
}

/** The file's rooms as rows for the resource store: one per room and time. */
export function resourceSeeds(schedule: MeetupSchedule): ResourceSeed[] {
  return schedule.slots.map((slot) => ({ id: slot.id, name: slot.room, startsAt: slot.startsAt, endsAt: slot.endsAt, capacity: slot.capacity }));
}

export interface MeetupSummary {
  groupsCreated: number;
  peoplePlaced: number;
  invitesSent: number;
  invitesFailed: number;
  invitesSkipped: number;
}

/** Reads the slots file. Undefined when there is none (meetups are then off); throws when it is invalid. */
export function loadMeetupSchedule(filePath: string): MeetupSchedule | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const fail = (problem: string): never => {
    throw new Error(`Invalid meetup slots file ${filePath}: ${problem}`);
  };
  let raw: { venue?: unknown; timezone?: unknown; slots?: unknown };
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as typeof raw;
  } catch (err) {
    return fail(err instanceof Error ? err.message : 'not JSON');
  }
  const { venue, timezone } = raw;
  if (typeof venue !== 'string' || !venue.trim()) return fail('"venue" must be a text');
  if (typeof timezone !== 'string') return fail('"timezone" must be a name like Europe/Amsterdam');
  if (!Array.isArray(raw.slots)) return fail('"slots" must be a list');
  const ids = new Set<string>();
  const slots = (raw.slots as Record<string, unknown>[]).map((slot, i): Slot => {
    const where = `slots[${i}]`;
    const { id, room, start, end, capacity = DEFAULT_CAPACITY } = slot;
    if (typeof id !== 'string' || !id || ids.has(id)) return fail(`${where}: "id" must be a unique text`);
    ids.add(id);
    if (typeof room !== 'string' || !room.trim()) return fail(`${where}: "room" must be a text`);
    if (typeof start !== 'string' || typeof end !== 'string') return fail(`${where}: "start" and "end" must be times like 2026-12-05T10:00`);
    if (typeof capacity !== 'number' || !Number.isInteger(capacity) || capacity < 2) return fail(`${where}: "capacity" must be a whole number of at least 2`);
    try {
      const startsAt = zonedToUtc(start, timezone);
      const endsAt = zonedToUtc(end, timezone);
      if (endsAt <= startsAt) return fail(`${where}: "end" must be after "start"`);
      return { id, room, startsAt, endsAt, capacity };
    } catch (err) {
      return fail(`${where}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return { venue, timezone, slots };
}

/**
 * Puts people who share a skill into meetup groups, each with a room and time
 * from the schedule, and pushes an invite to every newly placed person's
 * phones. The app reads the invite from the API. There is no accept step, and
 * nobody is moved once placed.
 */
export class MeetupService {
  constructor(
    private readonly db: DatabaseService,
    private readonly store: MeetupStore,
    private readonly matching: MatchingService,
    private readonly resources: ResourceStore,
    private readonly notifications: NotificationService,
    private readonly schedule: MeetupSchedule | undefined,
    private readonly minSize: number,
    private readonly log: FastifyBaseLogger,
  ) {}

  get enabled(): boolean {
    return this.schedule !== undefined;
  }

  /** After a push committed: place people in the background. A failure never affects the sync. */
  dispatch(): void {
    if (this.schedule) this.notifications.dispatch('meetups', () => this.assign());
  }

  async assign(): Promise<MeetupSummary> {
    const summary: MeetupSummary = { groupsCreated: 0, peoplePlaced: 0, invitesSent: 0, invitesFailed: 0, invitesSkipped: 0 };
    const schedule = this.schedule;
    if (!schedule) return summary;

    const accounts = await this.db.read('meetups.people', (tx) =>
      tx.query<{ uid: string; skills: string[] }>(
        `MATCH (u:SystemUser)
         MATCH (p:Knowledge {bb_id: u.personId})-[:HAS_SKILL]->(s:Skill)
         RETURN u.uid AS uid, collect(DISTINCT s.bb_id) AS skills`,
      ),
    );
    // Planning and saving happen without a pause in between, so two runs cannot place a person twice.
    const now = new Date().toISOString();
    // Whoever met one of their matches in person has what the group is for, and is left out of new groups.
    const met = this.matching.metUids();
    const plan = planMeetups({
      people: accounts.filter((a) => !met.has(a.uid)).map((a) => ({ uid: a.uid, skillIds: a.skills })),
      groups: this.store.groups(),
      slots: this.resources.available(now).map((slot) => ({ id: slot.id, room: slot.name, startsAt: slot.startsAt, endsAt: slot.endsAt, capacity: slot.capacity })),
      minSize: this.minSize,
      now,
    });
    const newGroups = plan.newGroups.map((group) => ({ ...group, id: randomUUID(), venue: schedule.venue }));
    for (const group of newGroups) this.resources.occupy(group.slot.id, group.id, now);
    const placed = this.store.place(newGroups, plan.joins, now);
    this.store.logNoSlotLeft(plan.noSlotLeft, now);
    summary.groupsCreated = plan.newGroups.length;
    summary.peoplePlaced = placed.length;
    if (placed.length === 0) return summary;

    const devices = await this.db.read('meetups.devices', (tx) =>
      tx.query<{ uid: string; deviceId: string; active: boolean; hasToken: boolean }>(
        `MATCH (u:SystemUser)-[:SYSTEM_OWNS]->(d:Device) WHERE u.uid IN $uids
         RETURN u.uid AS uid, d.deviceId AS deviceId, d.active = true AS active, d.pushToken IS NOT NULL AS hasToken`,
        { uids: placed.map((p) => p.uid) },
      ),
    );
    for (const { groupId, uid } of placed) {
      const events = await this.invite(groupId, uid, devices.filter((d) => d.uid === uid));
      this.store.log(events, new Date().toISOString());
      for (const { event } of events) {
        if (event === 'INVITE_SENT') summary.invitesSent++;
        else if (event === 'INVITE_FAILED') summary.invitesFailed++;
        else summary.invitesSkipped++;
      }
    }
    return summary;
  }

  /** The caller's meetup invite, with the room and time. Empty until they are placed in a group. */
  async list(uid: string): Promise<Meetup[]> {
    const group = this.store.groupOf(uid);
    return group ? [await this.view(group)] : [];
  }

  /** The phone confirms it received the invite for this meetup on this device. */
  async markReceived(uid: string, meetupId: string, deviceId: string): Promise<MeetupReceived> {
    await this.db.read('meetups.received', (tx) => loadOwnedDevice(tx, uid, deviceId, { requireActive: false }));
    // 404 for a meetup the caller is not in, so its existence is not revealed.
    if (this.store.groupOf(uid)?.id !== meetupId) throw notFound(`Meetup ${meetupId} not found`);
    const times = this.store.confirmReceived(meetupId, uid, deviceId, new Date().toISOString());
    if (!times) throw notFound(`No meetup invite was sent to device ${deviceId}`);
    return { deviceId, ...times };
  }

  /** Pushes the invite to each of the person's phones and returns one log line per device. */
  private async invite(
    groupId: string,
    uid: string,
    devices: { deviceId: string; active: boolean; hasToken: boolean }[],
  ): Promise<NewMeetupEvent[]> {
    const entry = (event: NewMeetupEvent['event'], deviceId?: string, detail?: string): NewMeetupEvent => ({
      groupId,
      event,
      uid,
      ...(deviceId ? { deviceId } : {}),
      ...(detail ? { detail } : {}),
    });
    if (devices.length === 0) return [entry('INVITE_SKIPPED', undefined, 'no device')];
    const skipped = devices
      .filter((d) => !d.active || !d.hasToken)
      .map((d) => entry('INVITE_SKIPPED', d.deviceId, d.active ? 'no push token' : 'device inactive'));
    const targets = devices.filter((d) => d.active && d.hasToken).map((d) => d.deviceId);
    if (targets.length === 0) return skipped;

    const payload: PushPayload = { event: 'MEETUP_INVITE', data: { meetupId: groupId }, alert: ALERT };
    try {
      const result = await this.notifications.sendToDevices(targets, payload);
      return [
        ...skipped,
        ...result.deliveredDeviceIds.map((id) => entry('INVITE_SENT', id)),
        ...result.failedDevices.map((f) => entry('INVITE_FAILED', f.deviceId, f.errorCode)),
      ];
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      this.log.warn({ groupId, uid, reason, errorCategory: 'notification' }, 'Meetup invite failed');
      return [...skipped, ...targets.map((id) => entry('INVITE_FAILED', id, reason))];
    }
  }

  private async view(group: MeetupGroup): Promise<Meetup> {
    const skill = await this.db.read('meetups.skill', (tx) =>
      tx.one<{ name: string | null }>('MATCH (s:Knowledge {bb_id: $id}) RETURN s.name AS name', { id: group.skillId }),
    );
    return {
      id: group.id,
      skill: skill?.name ?? null,
      room: group.room,
      venue: group.venue,
      startsAt: group.startsAt,
      endsAt: group.endsAt,
      timezone: this.schedule?.timezone ?? 'UTC',
      people: group.memberUids.length,
    };
  }
}
