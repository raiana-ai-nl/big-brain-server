import type { FastifyBaseLogger } from 'fastify';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import type { DatabaseService, Tx } from './database.js';
import type { NotificationService, PushPayload } from './notifications.js';

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export type MeetingEvent = 'MEETING_PARTICIPANT_JOINED' | 'MEETING_SHARED';

const ALERTS: Record<MeetingEvent, { title: string; body: string }> = {
  MEETING_PARTICIPANT_JOINED: { title: 'Big Brain', body: 'Someone joined your meeting' },
  MEETING_SHARED: { title: 'Big Brain', body: 'A meeting you joined is ready' },
};

export interface RegisteredMeeting {
  meetingId: string;
  createdAt: string;
  /** What the QR code encodes: GET /join/:meetingId on this server, which opens the app. */
  joinUrl: string;
}

// A type alias (not an interface) so it can type a query row.
export type MeetingParticipant = {
  personId: string;
  name: string | null;
  joinedAt: string;
};

/** A meeting as its organiser pushed it to Big Brain, for the organiser and everyone who joined. */
export type SharedMeeting = {
  meetingId: string;
  title: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  languages: string[];
  organiser: { personId: string; name: string | null };
  /** When the caller joined; null for the organiser. */
  joinedAt: string | null;
  /** The Interests the meeting DISCUSSED, best ranked first. */
  topics: SharedTopic[];
};
export type SharedTopic = { key: string; name: string; rank: number; frequency: number; depth: number };
/** A meeting the caller joined whose knowledge the organiser has synced. */
export type JoinedMeetingRef = { meetingId: string; joinedAt: string };

export interface MeetingLinks {
  /** Base URL phones on the LAN reach this server at (PUBLIC_BASE_URL), or undefined to use the request's own. */
  publicBaseUrl: string | undefined;
  /** The app's URL scheme the join link redirects to (APP_SCHEME). */
  appScheme: string;
}

/**
 * Meeting participation by QR code. The meeting itself is knowledge the organiser's phone pushes
 * (a Meeting node, id "<personId>:meeting:<id>"); this service only keeps the system side:
 *
 *   (:SystemUser)-[:SYSTEM_ORGANISES]->(:SystemMeeting {meetingId, organiserUid, createdAt})
 *   (:SystemUser)-[:SYSTEM_JOINED {joinedAt, name}]->(:SystemMeeting)
 *   (:Device)-[:SYSTEM_NOTIFIED {event, sentAt}]->(:SystemMeeting)
 *
 * Pushes are signals with the meeting id only; the organiser fetches who joined.
 */
export class MeetingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationService,
    private readonly links: MeetingLinks,
    private readonly brainId: string,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** The link in the QR code. */
  joinUrl(meetingId: string, requestBaseUrl: string): string {
    return `${this.links.publicBaseUrl ?? requestBaseUrl}/join/${encodeURIComponent(meetingId)}`;
  }

  /** Where GET /join/:meetingId sends the phone: the app, with the meeting id. */
  appLink(meetingId: string): string {
    return `${this.links.appScheme}://join?meeting=${encodeURIComponent(meetingId)}`;
  }

  /** The organiser registers a meeting so people can join it. Safe to repeat; 409 if someone else registered the id. */
  async register(uid: string, meetingId: string, requestBaseUrl: string): Promise<{ meeting: RegisteredMeeting; created: boolean }> {
    const { createdAt, created } = await this.db.write('meetings.register', async (tx) => {
      await this.assertMember(tx, uid);
      const existing = await tx.one<{ organiserUid: string; createdAt: string }>(
        'MATCH (m:SystemMeeting {meetingId: $meetingId}) RETURN m.organiserUid AS organiserUid, m.createdAt AS createdAt',
        { meetingId },
      );
      if (existing) {
        if (existing.organiserUid !== uid) throw conflict('This meeting id is registered by someone else');
        return { createdAt: existing.createdAt, created: false };
      }
      const now = new Date().toISOString();
      await tx.query(
        `MATCH (u:SystemUser {uid: $uid})
         CREATE (u)-[:SYSTEM_ORGANISES]->(:SystemMeeting {meetingId: $meetingId, organiserUid: $uid, createdAt: $now})`,
        { uid, meetingId, now },
      );
      return { createdAt: now, created: true };
    });
    return { meeting: { meetingId, createdAt, joinUrl: this.joinUrl(meetingId, requestBaseUrl) }, created };
  }

  /**
   * Someone who scanned the QR code joins. Their Person is the one their account registered
   * (personId at device registration). Safe to repeat; the organiser is told the first time.
   */
  async join(uid: string, meetingId: string, name: string | undefined): Promise<{ meetingId: string; joinedAt: string }> {
    const { joinedAt, isNew } = await this.db.write('meetings.join', async (tx) => {
      await this.assertMember(tx, uid);
      const meeting = await tx.one<{ organiserUid: string }>(
        'MATCH (m:SystemMeeting {meetingId: $meetingId}) RETURN m.organiserUid AS organiserUid',
        { meetingId },
      );
      if (!meeting) throw notFound('Meeting not found');
      if (meeting.organiserUid === uid) throw conflict('You organise this meeting');
      const me = await tx.one<{ personId: string | null }>('MATCH (u:SystemUser {uid: $uid}) RETURN u.personId AS personId', { uid });
      if (!me?.personId) {
        throw new AppError(409, 'CONFLICT', 'Register this device with your personId before joining a meeting');
      }
      const now = new Date().toISOString();
      const row = await tx.one<{ joinedAt: string; isNew: boolean }>(
        `MATCH (u:SystemUser {uid: $uid}), (m:SystemMeeting {meetingId: $meetingId})
         MERGE (u)-[j:SYSTEM_JOINED]->(m)
         ON CREATE SET j.joinedAt = $now, j.name = $name
         RETURN j.joinedAt AS joinedAt, j.joinedAt = $now AS isNew`,
        { uid, meetingId, now, name: name ?? null },
      );
      return { joinedAt: row!.joinedAt, isNew: row!.isNew };
    });
    if (isNew) {
      this.log.info({ meetingId }, 'Participant joined a meeting');
      this.notifyOrganiser(meetingId);
    }
    return { meetingId, joinedAt };
  }

  /** Who joined. Only the organiser may ask; for anyone else the meeting does not exist (404). */
  async participants(uid: string, meetingId: string): Promise<MeetingParticipant[]> {
    return this.db.read('meetings.participants', async (tx) => {
      const meeting = await tx.one(
        'MATCH (m:SystemMeeting {meetingId: $meetingId, organiserUid: $uid}) RETURN m.meetingId AS id',
        { meetingId, uid },
      );
      if (!meeting) throw notFound('Meeting not found');
      return tx.query<MeetingParticipant>(
        `MATCH (u:SystemUser)-[j:SYSTEM_JOINED]->(:SystemMeeting {meetingId: $meetingId})
         RETURN u.personId AS personId, j.name AS name, j.joinedAt AS joinedAt
         ORDER BY joinedAt, personId`,
        { meetingId },
      );
    });
  }

  /** Meetings this account joined that are ready to fetch: their organiser has synced them. */
  async joined(uid: string): Promise<JoinedMeetingRef[]> {
    return this.db.read('meetings.joined', (tx) =>
      tx.query<JoinedMeetingRef>(
        `MATCH (:SystemUser {uid: $uid})-[j:SYSTEM_JOINED]->(sm:SystemMeeting)
         MATCH (:Knowledge {bb_id: sm.meetingId})
         RETURN sm.meetingId AS meetingId, j.joinedAt AS joinedAt
         ORDER BY joinedAt, meetingId`,
        { uid },
      ),
    );
  }

  /**
   * The meeting as its organiser synced it: details, organiser and topics (no transcript; that stays
   * on the organiser's phone). For the organiser and anyone who joined; 404 for anyone else, and
   * until the organiser has synced it.
   */
  async get(uid: string, meetingId: string): Promise<SharedMeeting> {
    return this.db.read('meetings.get', async (tx) => {
      const access = await tx.one<{ organiserUid: string; joinedAt: string | null }>(
        `MATCH (sm:SystemMeeting {meetingId: $meetingId})
         OPTIONAL MATCH (:SystemUser {uid: $uid})-[j:SYSTEM_JOINED]->(sm)
         RETURN sm.organiserUid AS organiserUid, j.joinedAt AS joinedAt`,
        { meetingId, uid },
      );
      if (!access || (access.organiserUid !== uid && !access.joinedAt)) throw notFound('Meeting not found');
      const meeting = await tx.one<{ title: unknown; startedAt: unknown; endedAt: unknown; durationMs: unknown; languages: unknown }>(
        `MATCH (m:Knowledge {bb_id: $meetingId})
         RETURN m.title AS title, m.startedAt AS startedAt, m.endedAt AS endedAt, m.durationMs AS durationMs, m.languages AS languages`,
        { meetingId },
      );
      if (!meeting) throw notFound('The organiser has not shared this meeting yet');
      const organiser = await tx.one<{ personId: string | null; name: unknown }>(
        `MATCH (u:SystemUser {uid: $organiserUid})
         OPTIONAL MATCH (p:Knowledge {bb_id: u.personId})
         RETURN u.personId AS personId, p.name AS name`,
        { organiserUid: access.organiserUid },
      );
      const topics = await tx.query<{ key: unknown; name: unknown; rank: unknown; frequency: unknown; depth: unknown }>(
        `MATCH (:Knowledge {bb_id: $meetingId})-[d:DISCUSSED]->(i:Interest)
         RETURN i.key AS key, i.name AS name, d.rank AS rank, d.frequency AS frequency, d.depth AS depth`,
        { meetingId },
      );
      return {
        meetingId,
        title: str(meeting.title),
        startedAt: str(meeting.startedAt),
        endedAt: str(meeting.endedAt),
        durationMs: num(meeting.durationMs),
        languages: Array.isArray(meeting.languages) ? meeting.languages.filter((l): l is string => typeof l === 'string') : [],
        organiser: { personId: organiser?.personId ?? '', name: str(organiser?.name) },
        joinedAt: access.joinedAt,
        topics: topics
          .filter((t) => typeof t.name === 'string' && t.name)
          .map((t) => ({
            key: str(t.key) ?? (t.name as string).toLowerCase(),
            name: t.name as string,
            rank: num(t.rank) ?? 99,
            frequency: num(t.frequency) ?? 1,
            depth: num(t.depth) ?? 1,
          }))
          .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)),
      };
    });
  }

  /**
   * Inside the sync transaction: the meetings in this batch that the pusher organises. Once their
   * knowledge (Meeting node, participants, topics) is committed, the participants are told.
   */
  async syncedMeetings(tx: Tx, uid: string, nodeIds: string[]): Promise<string[]> {
    if (nodeIds.length === 0) return [];
    const rows = await tx.query<{ meetingId: string }>(
      `UNWIND $ids AS id
       MATCH (m:SystemMeeting {meetingId: id, organiserUid: $uid})
       RETURN m.meetingId AS meetingId`,
      { ids: nodeIds, uid },
    );
    return rows.map((r) => r.meetingId);
  }

  /** After a sync commit, in the background: MEETING_SHARED to every participant device not told yet. */
  notifyParticipants(meetingId: string): void {
    this.dispatch(
      meetingId,
      'MEETING_SHARED',
      `MATCH (:SystemMeeting {meetingId: $meetingId})<-[:SYSTEM_JOINED]-(:SystemUser)-[:SYSTEM_OWNS]->(d:Device)`,
    );
  }

  private notifyOrganiser(meetingId: string): void {
    // Every join is news to the organiser, so this one is not limited to once per device.
    this.notifications.dispatch('MEETING_PARTICIPANT_JOINED', async () => {
      const targets = await this.db.read('meetings.organiserDevices', (tx) =>
        tx.query<{ deviceId: string }>(
          `MATCH (:SystemMeeting {meetingId: $meetingId})<-[:SYSTEM_ORGANISES]-(:SystemUser)-[:SYSTEM_OWNS]->(d:Device)
           WHERE d.active = true AND d.pushToken IS NOT NULL
           RETURN d.deviceId AS deviceId`,
          { meetingId },
        ),
      );
      return this.notifications.sendToDevices(
        targets.map((t) => t.deviceId),
        this.payload('MEETING_PARTICIPANT_JOINED', meetingId),
      );
    });
  }

  /** Sends `event` once per device: devices already notified of it for this meeting are skipped. */
  private dispatch(meetingId: string, event: MeetingEvent, devicesMatch: string): void {
    this.notifications.dispatch(event, async () => {
      const targets = await this.db.read('meetings.targets', (tx) =>
        tx.query<{ deviceId: string }>(
          `${devicesMatch}
           WHERE d.active = true AND d.pushToken IS NOT NULL
           MATCH (m:SystemMeeting {meetingId: $meetingId})
           OPTIONAL MATCH (d)-[n:SYSTEM_NOTIFIED]->(m) WHERE n.event = $event
           WITH d, n WHERE n IS NULL
           RETURN DISTINCT d.deviceId AS deviceId`,
          { meetingId, event },
        ),
      );
      const summary = await this.notifications.sendToDevices(
        targets.map((t) => t.deviceId),
        this.payload(event, meetingId),
      );
      if (summary.deliveredDeviceIds.length > 0) {
        await this.db.write('meetings.recordSent', (tx) =>
          tx.query(
            `MATCH (m:SystemMeeting {meetingId: $meetingId})
             UNWIND $deviceIds AS deviceId
             MATCH (d:Device {deviceId: deviceId})
             CREATE (d)-[:SYSTEM_NOTIFIED {event: $event, sentAt: $now}]->(m)`,
            { meetingId, event, deviceIds: summary.deliveredDeviceIds, now: new Date().toISOString() },
          ),
        );
      }
      return summary;
    });
  }

  private payload(event: MeetingEvent, meetingId: string): PushPayload {
    return { event, data: { meetingId }, alert: ALERTS[event] };
  }

  private async assertMember(tx: Tx, uid: string): Promise<void> {
    const row = await tx.one(
      'MATCH (:SystemUser {uid: $uid})-[:SYSTEM_MEMBER_OF]->(:SystemBrain {brainId: $brainId}) RETURN 1 AS ok',
      { uid, brainId: this.brainId },
    );
    if (!row) throw forbidden('You are not a member of this brain; register a device first');
  }
}
