import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { conflict, notFound } from '../errors.js';
import type { Match, MatchDecision, MatchReceived } from '../schemas/matches.js';
import type { DatabaseService, Tx } from './database.js';
import { loadOwnedDevice } from './devices.js';
import type { NotificationService, PushPayload } from './notifications.js';

type NotificationEvent = 'MATCH_FOUND' | 'MATCH_ACCEPTED';

const ALERTS: Record<NotificationEvent, { title: string; body: string }> = {
  MATCH_FOUND: { title: 'Big Brain', body: 'You have a new match' },
  MATCH_ACCEPTED: { title: 'Big Brain', body: 'Your match accepted' },
};

// A type alias (not an interface) so it can type a query row.
type MatchRow = {
  id: string;
  createdAt: string;
  skillIds: string[];
  interestIds: string[] | null;
  mine: MatchDecision;
  theirs: MatchDecision;
  otherPersonId: string | null;
};

/**
 * Finds people who share a Skill or an Interest, and runs the match between them: who was
 * notified on which device, who confirmed receipt, who accepted. The other
 * person's data is returned only when both accepted.
 */
export class MatchingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationService,
    private readonly log: FastifyBaseLogger,
  ) {}

  /**
   * Inside the push transaction: match this account with every other account whose Person shares a
   * Skill ((:Person)-[:HAS_SKILL]->(:Skill)) or an Interest ((:Person)-[:INTERESTED_IN]->(:Interest),
   * which includes topics of their meetings). One match per pair; later pushes refresh what is shared.
   * Returns the new match ids.
   */
  async findAndRecord(tx: Tx, uid: string, now: string): Promise<string[]> {
    const found = await tx.query<{ uid: string; skills: string[]; interests: string[] }>(
      `MATCH (me:SystemUser {uid: $uid})
       MATCH (p:Knowledge {bb_id: me.personId})-[r:HAS_SKILL|INTERESTED_IN]->(x:Knowledge)<-[r2:HAS_SKILL|INTERESTED_IN]-(q:Knowledge)
       WHERE type(r) = type(r2) AND ((type(r) = 'HAS_SKILL' AND x:Skill) OR (type(r) = 'INTERESTED_IN' AND x:Interest))
       MATCH (other:SystemUser {personId: q.bb_id}) WHERE other.uid <> $uid
       RETURN other.uid AS uid,
              collect(DISTINCT CASE WHEN type(r) = 'HAS_SKILL' THEN x.bb_id END) AS skills,
              collect(DISTINCT CASE WHEN type(r) = 'INTERESTED_IN' THEN x.bb_id END) AS interests`,
      { uid },
    );
    const created: string[] = [];
    for (const { uid: otherUid, skills, interests } of found) {
      const key = [uid, otherUid].sort().join('|');
      const existing = await tx.one(
        'MATCH (m:SystemMatch {key: $key}) SET m.sharedSkillIds = $skills, m.sharedInterestIds = $interests RETURN m.matchId AS id',
        { key, skills, interests },
      );
      if (existing) continue;
      const matchId = randomUUID();
      await tx.query(
        `MATCH (a:SystemUser {uid: $uid}), (b:SystemUser {uid: $otherUid})
         CREATE (m:SystemMatch {matchId: $matchId, key: $key, createdAt: $now, sharedSkillIds: $skills, sharedInterestIds: $interests})
         CREATE (a)-[:SYSTEM_IN_MATCH {decision: 'PENDING'}]->(m)
         CREATE (b)-[:SYSTEM_IN_MATCH {decision: 'PENDING'}]->(m)`,
        { uid, otherUid, matchId, key, now, skills, interests },
      );
      created.push(matchId);
    }
    return created;
  }

  /** After commit, in the background: push the event to both people's devices and record what was sent. */
  dispatch(matchId: string, event: NotificationEvent): void {
    this.notifications.dispatch(event, async () => {
      // Devices of both people that have not been sent this event yet.
      const targets = await this.db.read('matches.targets', (tx) =>
        tx.query<{ deviceId: string }>(
          `MATCH (m:SystemMatch {matchId: $matchId})<-[:SYSTEM_IN_MATCH]-(:SystemUser)-[:SYSTEM_OWNS]->(d:Device)
           WHERE d.active = true AND d.pushToken IS NOT NULL
           OPTIONAL MATCH (d)-[n:SYSTEM_NOTIFIED]->(m) WHERE n.event = $event
           WITH d, n WHERE n IS NULL
           RETURN d.deviceId AS deviceId`,
          { matchId, event },
        ),
      );
      const payload: PushPayload = { event, data: { matchId }, alert: ALERTS[event] };
      const summary = await this.notifications.sendToDevices(targets.map((t) => t.deviceId), payload);
      if (summary.deliveredDeviceIds.length > 0) {
        await this.db.write('matches.recordSent', (tx) =>
          tx.query(
            `MATCH (m:SystemMatch {matchId: $matchId})
             UNWIND $deviceIds AS deviceId
             MATCH (d:Device {deviceId: deviceId})
             CREATE (d)-[:SYSTEM_NOTIFIED {event: $event, sentAt: $now}]->(m)`,
            { matchId, event, deviceIds: summary.deliveredDeviceIds, now: new Date().toISOString() },
          ),
        );
      }
      return summary;
    });
  }

  async list(uid: string): Promise<Match[]> {
    return this.db.read('matches.list', async (tx) => {
      const rows = await this.rows(tx, uid);
      return Promise.all(rows.map((row) => this.view(tx, row)));
    });
  }

  async get(uid: string, matchId: string): Promise<Match> {
    return this.db.read('matches.get', async (tx) => this.view(tx, await this.row(tx, uid, matchId)));
  }

  /** The phone confirms it received the push for this match on this device. */
  async markReceived(uid: string, matchId: string, deviceId: string, event: NotificationEvent): Promise<MatchReceived> {
    return this.db.write('matches.received', async (tx) => {
      await loadOwnedDevice(tx, uid, deviceId, { requireActive: false });
      await this.row(tx, uid, matchId);
      const record = await tx.one<{ sentAt: string; receivedAt: string }>(
        `MATCH (d:Device {deviceId: $deviceId})-[n:SYSTEM_NOTIFIED]->(m:SystemMatch {matchId: $matchId}) WHERE n.event = $event
         SET n.receivedAt = coalesce(n.receivedAt, $now)
         RETURN n.sentAt AS sentAt, n.receivedAt AS receivedAt`,
        { deviceId, matchId, event, now: new Date().toISOString() },
      );
      if (!record) throw notFound(`No ${event} notification was sent to device ${deviceId} for this match`);
      return { deviceId, event, ...record };
    });
  }

  /** Accept or decline. A decision is final; when the second person accepts, both are told. */
  async decide(uid: string, matchId: string, accept: boolean): Promise<Match> {
    const decision: MatchDecision = accept ? 'ACCEPTED' : 'DECLINED';
    const { match, nowAccepted } = await this.db.write('matches.decide', async (tx) => {
      const before = await this.row(tx, uid, matchId);
      if (before.mine !== 'PENDING' && before.mine !== decision) {
        throw conflict(`You already ${before.mine === 'ACCEPTED' ? 'accepted' : 'declined'} this match`);
      }
      const now = new Date().toISOString();
      await tx.query(
        `MATCH (:SystemUser {uid: $uid})-[r:SYSTEM_IN_MATCH]->(:SystemMatch {matchId: $matchId})
         SET r.decision = $decision, r.decidedAt = coalesce(r.decidedAt, $now)`,
        { uid, matchId, decision, now },
      );
      const both = decision === 'ACCEPTED' && before.theirs === 'ACCEPTED';
      // acceptedAt is set once, so the second accept (and only it) triggers the notification.
      const first = both
        ? await tx.one(
            'MATCH (m:SystemMatch {matchId: $matchId}) WHERE m.acceptedAt IS NULL SET m.acceptedAt = $now RETURN m.matchId AS id',
            { matchId, now },
          )
        : undefined;
      return { match: await this.view(tx, { ...before, mine: decision }), nowAccepted: first !== undefined };
    });
    if (nowAccepted) {
      this.log.info({ matchId }, 'Match accepted by both people');
      this.dispatch(matchId, 'MATCH_ACCEPTED');
    }
    return match;
  }

  private async rows(tx: Tx, uid: string, matchId?: string): Promise<MatchRow[]> {
    return tx.query<MatchRow>(
      `MATCH (:SystemUser {uid: $uid})-[mine:SYSTEM_IN_MATCH]->(m:SystemMatch)<-[theirs:SYSTEM_IN_MATCH]-(other:SystemUser)
       WHERE other.uid <> $uid AND ($matchId IS NULL OR m.matchId = $matchId)
       RETURN m.matchId AS id, m.createdAt AS createdAt, m.sharedSkillIds AS skillIds, m.sharedInterestIds AS interestIds,
              mine.decision AS mine, theirs.decision AS theirs, other.personId AS otherPersonId
       ORDER BY m.createdAt, m.matchId`,
      { uid, matchId: matchId ?? null },
    );
  }

  /** 404 for a match the caller is not part of, so its existence is not revealed. */
  private async row(tx: Tx, uid: string, matchId: string): Promise<MatchRow> {
    const [row] = await this.rows(tx, uid, matchId);
    if (!row) throw notFound(`Match ${matchId} not found`);
    return row;
  }

  private async view(tx: Tx, row: MatchRow): Promise<Match> {
    const names = async (ids: string[] | null) =>
      (
        await tx.query<{ name: string | null }>('UNWIND $ids AS id MATCH (s:Knowledge {bb_id: id}) RETURN s.name AS name ORDER BY name', {
          ids: ids ?? [],
        })
      )
        .map((s) => s.name)
        .filter((n): n is string => typeof n === 'string');
    const [sharedSkills, sharedInterests] = [await names(row.skillIds), await names(row.interestIds)];
    const accepted = row.mine === 'ACCEPTED' && row.theirs === 'ACCEPTED';
    // The other person's decline is never shown: it looks like a pending match.
    const status: MatchDecision = row.mine === 'DECLINED' ? 'DECLINED' : accepted ? 'ACCEPTED' : 'PENDING';
    const person = accepted && row.otherPersonId
      ? await tx.one<{ name: string | null; headline: string | null; skills: (string | null)[]; interests: (string | null)[] }>(
          `MATCH (p:Knowledge {bb_id: $id})
           OPTIONAL MATCH (p)-[:HAS_SKILL]->(s:Skill)
           WITH p, collect(s.name) AS skills
           OPTIONAL MATCH (p)-[:INTERESTED_IN]->(i:Interest)
           RETURN p.name AS name, p.headline AS headline, skills, collect(i.name) AS interests`,
          { id: row.otherPersonId },
        )
      : undefined;
    const strings = (list: (string | null)[]) => list.filter((s): s is string => typeof s === 'string').sort();
    return {
      id: row.id,
      status,
      myDecision: row.mine,
      sharedSkills,
      sharedInterests,
      createdAt: row.createdAt,
      person: person
        ? { name: person.name ?? null, headline: person.headline ?? null, skills: strings(person.skills), interests: strings(person.interests) }
        : null,
    };
  }
}
