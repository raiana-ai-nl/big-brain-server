import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { conflict, notFound } from '../errors.js';
import type { Match, MatchDecision, MatchReceived } from '../schemas/matches.js';
import type { DatabaseService, Tx } from './database.js';
import { loadOwnedDevice } from './devices.js';
import type { MatchRecord, MatchStore, NewMatchEvent, SharedThings } from './match-store.js';
import type { NotificationService, PushPayload } from './notifications.js';

/** The notifications a match sends; meetings send their own. */
type NotificationEvent = 'MATCH_FOUND' | 'MATCH_ACCEPTED';

// The push carries the score but never a name: names travel only over the API.
const ALERTS: Record<NotificationEvent, (score: number) => { title: string; body: string }> = {
  MATCH_FOUND: (score) => ({ title: 'Big Brain', body: `You have a new match (score ${score})` }),
  MATCH_ACCEPTED: () => ({ title: 'Big Brain', body: 'Your match accepted' }),
};

/**
 * What counts towards a match. Each shared node adds `points` to the score.
 * Only a rule with `makesMatch` can create a match; the others just raise the score.
 */
const RULES = [
  { kind: 'skillIds', relationship: 'HAS_SKILL', label: 'Skill', points: 1, makesMatch: true },
  // Interests include the topics of a person's meetings.
  { kind: 'interestIds', relationship: 'INTERESTED_IN', label: 'Interest', points: 1, makesMatch: true },
  // Languages never make a match on their own: nearly everyone shares one.
  { kind: 'languageIds', relationship: 'SPEAKS', label: 'Language', points: 1, makesMatch: false },
] as const;

/** Another account whose Person shares at least one Skill or Interest with the pusher, with everything the two share. */
export type MatchCandidate = { uid: string } & SharedThings;

/**
 * Finds people who share a Skill or an Interest, and runs the match between them.
 * The graph only says who shares a skill or interest and, once both accepted, who is MATCHED_WITH
 * whom. Pending matches, decisions and the log of what was sent live in SQLite.
 */
export class MatchingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly store: MatchStore,
    private readonly notifications: NotificationService,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Inside the push transaction: every other account whose Person shares a Skill or Interest with this one, scored. */
  async findCandidates(tx: Tx, uid: string): Promise<MatchCandidate[]> {
    const byUid = new Map<string, MatchCandidate & { matched: boolean }>();
    for (const rule of RULES) {
      const rows = await tx.query<{ uid: string; ids: string[] }>(
        `MATCH (me:SystemUser {uid: $uid})
         MATCH (p:Knowledge {bb_id: me.personId})-[:${rule.relationship}]->(s:${rule.label})<-[:${rule.relationship}]-(q:Knowledge)
         MATCH (other:SystemUser {personId: q.bb_id}) WHERE other.uid <> $uid
         RETURN other.uid AS uid, collect(DISTINCT s.bb_id) AS ids`,
        { uid },
      );
      for (const row of rows) {
        const candidate = byUid.get(row.uid) ?? { uid: row.uid, skillIds: [], interestIds: [], languageIds: [], score: 0, matched: false };
        candidate[rule.kind] = [...row.ids].sort();
        candidate.score += row.ids.length * rule.points;
        candidate.matched ||= rule.makesMatch;
        byUid.set(row.uid, candidate);
      }
    }
    return [...byUid.values()].filter((c) => c.matched).map(({ matched: _matched, ...candidate }) => candidate);
  }

  /** After the push committed: one match per pair. Returns the ids of the new ones. */
  record(uid: string, candidates: MatchCandidate[], now: string): string[] {
    const created: string[] = [];
    for (const { uid: otherUid, ...shared } of candidates) {
      const match = this.store.upsert(uid, otherUid, shared, randomUUID(), now);
      if (match.created) created.push(match.id);
    }
    return created;
  }

  /** In the background: push the event to both people's devices and log what was sent. */
  dispatch(matchId: string, event: NotificationEvent): void {
    this.notifications.dispatch(event, async () => {
      const { uids, score } = this.store.pairOf(matchId) ?? { uids: [], score: 0 };
      const already = new Set(this.store.sentDeviceIds(matchId, event));
      const devices = await this.db.read('matches.targets', (tx) =>
        tx.query<{ deviceId: string; uid: string; active: boolean; hasToken: boolean }>(
          `MATCH (u:SystemUser)-[:SYSTEM_OWNS]->(d:Device)
           WHERE u.uid IN $uids
           RETURN d.deviceId AS deviceId, u.uid AS uid, d.active = true AS active, d.pushToken IS NOT NULL AS hasToken`,
          { uids },
        ),
      );
      const fresh = devices.filter((d) => !already.has(d.deviceId));
      const targets = fresh.filter((d) => d.active && d.hasToken);
      // A device that cannot be reached is logged too, so the log explains a push that never came.
      const skipped: NewMatchEvent[] = fresh
        .filter((d) => !d.active || !d.hasToken)
        .map((d) => ({
          matchId,
          event: 'NOTIFICATION_SKIPPED',
          uid: d.uid,
          deviceId: d.deviceId,
          notification: event,
          detail: d.active ? 'no push token' : 'device inactive',
        }));
      this.store.log(skipped, new Date().toISOString());
      const uidOf = new Map(targets.map((t) => [t.deviceId, t.uid]));
      const entry = (deviceId: string, name: NewMatchEvent['event'], detail?: string): NewMatchEvent => ({
        matchId,
        event: name,
        uid: uidOf.get(deviceId),
        deviceId,
        notification: event,
        ...(detail ? { detail } : {}),
      });
      const payload: PushPayload = { event, data: { matchId, score: String(score) }, alert: ALERTS[event](score) };
      try {
        const summary = await this.notifications.sendToDevices([...uidOf.keys()], payload);
        this.store.log(
          [
            ...summary.deliveredDeviceIds.map((id) => entry(id, 'NOTIFICATION_SENT')),
            ...summary.failedDevices.map((f) => entry(f.deviceId, 'NOTIFICATION_FAILED', f.errorCode)),
          ],
          new Date().toISOString(),
        );
        return summary;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.store.log([...uidOf.keys()].map((id) => entry(id, 'NOTIFICATION_FAILED', detail)), new Date().toISOString());
        throw err;
      }
    });
  }

  async list(uid: string): Promise<Match[]> {
    const records = this.store.forUser(uid);
    return this.db.read('matches.list', (tx) => Promise.all(records.map((record) => this.view(tx, record))));
  }

  async get(uid: string, matchId: string): Promise<Match> {
    const record = this.find(uid, matchId);
    return this.db.read('matches.get', (tx) => this.view(tx, record));
  }

  /** The phone confirms it received the push for this match on this device. */
  async markReceived(uid: string, matchId: string, deviceId: string, event: NotificationEvent): Promise<MatchReceived> {
    await this.db.read('matches.received', (tx) => loadOwnedDevice(tx, uid, deviceId, { requireActive: false }));
    this.find(uid, matchId);
    const times = this.store.confirmReceived(matchId, uid, deviceId, event, new Date().toISOString());
    if (!times) throw notFound(`No ${event} notification was sent to device ${deviceId} for this match`);
    return { deviceId, event, ...times };
  }

  /** Accept or decline. A decision is final; when the second person accepts, both are told. */
  async decide(uid: string, matchId: string, accept: boolean): Promise<Match> {
    const decision: MatchDecision = accept ? 'ACCEPTED' : 'DECLINED';
    const before = this.find(uid, matchId);
    if (before.mine !== 'PENDING' && before.mine !== decision) {
      throw conflict(`You already ${before.mine === 'ACCEPTED' ? 'accepted' : 'declined'} this match`);
    }
    const now = new Date().toISOString();
    // The graph first: a repeated accept then repairs a connection that failed to be written.
    if (accept && before.theirs === 'ACCEPTED') await this.connect(before.uids, now);
    const { nowAccepted } = this.store.decide(uid, matchId, decision, now);
    if (nowAccepted) {
      this.log.info({ matchId }, 'Match accepted by both people');
      this.dispatch(matchId, 'MATCH_ACCEPTED');
    }
    return this.get(uid, matchId);
  }

  /**
   * Revoke: removes this account's matches, their log, and the MATCHED_WITH
   * connections of its Person. The other person's phone is not told.
   */
  async forget(uid: string): Promise<{ matches: number; events: number; connections: number }> {
    const connections = await this.db.write('matches.forget', (tx) =>
      tx.one<{ removed: number }>(
        `MATCH (u:SystemUser {uid: $uid})
         MATCH (p:Knowledge {bb_id: u.personId})-[r:MATCHED_WITH]-(:Knowledge)
         DELETE r RETURN count(r) AS removed`,
        { uid },
      ),
    );
    const removed = this.store.forget(uid);
    this.log.info({ uid, ...removed }, 'Matches forgotten');
    return { ...removed, connections: connections?.removed ?? 0 };
  }

  /** Both accepted: the only match fact the knowledge graph holds. */
  private async connect(uids: [string, string], now: string): Promise<void> {
    await this.db.write('matches.connect', (tx) =>
      tx.query(
        `MATCH (a:SystemUser {uid: $a}), (b:SystemUser {uid: $b})
         MATCH (p:Knowledge {bb_id: a.personId}), (q:Knowledge {bb_id: b.personId})
         MERGE (p)-[r:MATCHED_WITH]->(q) ON CREATE SET r.since = $now`,
        { a: uids[0], b: uids[1], now },
      ),
    );
  }

  /** 404 for a match the caller is not part of, so its existence is not revealed. */
  private find(uid: string, matchId: string): MatchRecord {
    const [record] = this.store.forUser(uid, matchId);
    if (!record) throw notFound(`Match ${matchId} not found`);
    return record;
  }

  private async view(tx: Tx, record: MatchRecord): Promise<Match> {
    const names = async (ids: string[]) => {
      const rows = await tx.query<{ name: string | null }>(
        'UNWIND $ids AS id MATCH (s:Knowledge {bb_id: id}) RETURN s.name AS name ORDER BY name',
        { ids },
      );
      return rows.map((row) => row.name).filter((name): name is string => typeof name === 'string');
    };
    const accepted = record.mine === 'ACCEPTED' && record.theirs === 'ACCEPTED';
    // The other person's decline is never shown: it looks like a pending match.
    const status: MatchDecision = record.mine === 'DECLINED' ? 'DECLINED' : accepted ? 'ACCEPTED' : 'PENDING';
    // The name is shown with the match request; headline, skills and interests only once both accepted.
    const other = await tx.one<{ name: string | null; headline: string | null; skills: (string | null)[]; interests: (string | null)[] }>(
      `MATCH (u:SystemUser {uid: $uid})
       MATCH (p:Knowledge {bb_id: u.personId})
       OPTIONAL MATCH (p)-[:HAS_SKILL]->(s:Skill)
       WITH p, collect(s.name) AS skills
       OPTIONAL MATCH (p)-[:INTERESTED_IN]->(i:Interest)
       RETURN p.name AS name, p.headline AS headline, skills, collect(i.name) AS interests`,
      { uid: record.otherUid },
    );
    const person = accepted ? other : undefined;
    const strings = (list: (string | null)[]) => list.filter((s): s is string => typeof s === 'string').sort();
    return {
      id: record.id,
      status,
      myDecision: record.mine,
      personName: other?.name ?? null,
      score: record.score,
      sharedSkills: await names(record.skillIds),
      sharedInterests: await names(record.interestIds),
      sharedLanguages: await names(record.languageIds),
      createdAt: record.createdAt,
      person: person
        ? { name: person.name ?? null, headline: person.headline ?? null, skills: strings(person.skills), interests: strings(person.interests) }
        : null,
    };
  }
}
