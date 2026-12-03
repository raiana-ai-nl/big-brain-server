import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { conflict, forbidden, notFound } from '../errors.js';
import type { AgentMemory, PairReview } from './agent-memory.js';
import type { Match, MatchDecision, MatchGraph, MatchMessage, MatchReceived } from '../schemas/matches.js';
import type { SyncNode } from '../schemas/sync.js';
import type { DatabaseService, Tx } from './database.js';
import { loadOwnedDevice } from './devices.js';
import type { EventStore } from './event-store.js';
import { fitOf } from './fit.js';
import type { MatchMessageRow, MatchRecord, MatchStore, NewMatchEvent, SharedThings } from './match-store.js';
import type { MeetupStore } from './meetup-store.js';
import type { NotificationService, PushPayload } from './notifications.js';
import { ownerKey, publicProperties } from './reconciliation.js';

/** The two pushes about a pair match; meetings and meetups send their own. They carry the fit but never a name. */
type MatchNotification = 'MATCH_FOUND' | 'MATCH_ACCEPTED';

const ALERTS: Record<MatchNotification, (score: number) => { title: string; body: string }> = {
  MATCH_FOUND: (score) => ({ title: 'Big Brain', body: `You have a new match (${fitOf(score)}% fit)` }),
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
  // The same school. The same employer is deliberately not a rule: colleagues are not matched on it.
  { kind: 'schoolIds', relationship: 'STUDIED_AT', label: 'School', points: 1, makesMatch: true },
] as const;

/** Points for each field of study both people have. It is text on each person's own Study, so it has its own query. */
const FIELD_POINTS = 1;
const fieldKey = (field: string) => field.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Points for each of the other person's skills, interests or fields that is similar to one of the pusher's. */
const SIMILAR_POINTS = 1;
export const fieldTopicId = (field: string) => `Field:${fieldKey(field)}`;

type Scored = MatchCandidate & { matched: boolean };
export const nothingShared = (): SharedThings => ({ skillIds: [], interestIds: [], languageIds: [], schoolIds: [], fields: [], similar: [], score: 0 });
const noShared = (uid: string): Scored => ({ uid, ...nothingShared(), matched: false });

// Stored knowledge properties are the values phones sent, without the server's own bb_* fields.
const shared = (props: Record<string, unknown>) => publicProperties(props) as NonNullable<SyncNode['properties']>;

/** Another account whose Person shares at least one Skill or Interest with the pusher, with everything the two share. */
export type MatchCandidate = { uid: string } & SharedThings;

/**
 * Finds people who share a Skill or an Interest, and runs the match between them.
 * The graph only says who shares a skill or interest and, once both accepted, who is MATCHED_WITH
 * whom. Pending matches, decisions and the log of what was sent live in SQLite.
 * Where and when two people meet is theirs to agree on; the server only
 * records, later, that they met.
 */
export class MatchingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly store: MatchStore,
    private readonly meetups: MeetupStore,
    private readonly events: EventStore,
    private readonly notifications: NotificationService,
    private readonly log: FastifyBaseLogger,
    /** The agent's memory: the source of similar names. Without it only exact matches are found. */
    private readonly memory?: AgentMemory,
  ) {}

  /** Inside the push transaction: every other account whose Person shares a Skill or Interest with this one, scored. */
  async findCandidates(tx: Tx, uid: string): Promise<MatchCandidate[]> {
    const byUid = new Map<string, Scored>();
    for (const rule of RULES) {
      const rows = await tx.query<{ uid: string; ids: string[] }>(
        `MATCH (me:SystemUser {uid: $uid})
         MATCH (p:Knowledge {bb_id: me.personId})-[:${rule.relationship}]->(s:${rule.label})<-[:${rule.relationship}]-(q:Knowledge)
         MATCH (other:SystemUser {personId: q.bb_id}) WHERE other.uid <> $uid
         RETURN other.uid AS uid, collect(DISTINCT s.bb_id) AS ids`,
        { uid },
      );
      for (const row of rows) {
        const candidate = byUid.get(row.uid) ?? noShared(row.uid);
        candidate[rule.kind] = [...row.ids].sort();
        candidate.score += row.ids.length * rule.points;
        candidate.matched ||= rule.makesMatch;
        byUid.set(row.uid, candidate);
      }
    }
    const studied = `-[:STUDIED]->(s:Study) WHERE s.field IS NOT NULL RETURN u.uid AS uid, collect(DISTINCT s.field) AS fields`;
    const [mine] = await tx.query<{ fields: string[] }>(`MATCH (u:SystemUser {uid: $uid}) MATCH (:Knowledge {bb_id: u.personId})${studied}`, { uid });
    const own = new Map((mine?.fields ?? []).map((field) => [fieldKey(field), field]));
    const others = await tx.query<{ uid: string; fields: string[] }>(
      `MATCH (u:SystemUser) WHERE u.uid <> $uid MATCH (:Knowledge {bb_id: u.personId})${studied}`,
      { uid },
    );
    for (const other of others) {
      const both = [...new Set(other.fields.map(fieldKey))].filter((key) => key && own.has(key)).map((key) => own.get(key)!).sort();
      if (both.length === 0) continue;
      const candidate = byUid.get(other.uid) ?? noShared(other.uid);
      candidate.fields = both;
      candidate.score += both.length * FIELD_POINTS;
      candidate.matched = true;
      byUid.set(other.uid, candidate);
    }
    await this.addSimilar(tx, uid, [...own.values()], others, byUid);
    return [...byUid.values()].filter((c) => c.matched).map(({ matched: _matched, ...candidate }) => candidate);
  }

  /** People who have a skill, interest or field the agent linked to one of the pusher's (similar, not the same). */
  private async addSimilar(tx: Tx, uid: string, ownFields: string[], othersFields: { uid: string; fields: string[] }[], byUid: Map<string, Scored>): Promise<void> {
    if (!this.memory) return;
    const topics = `-[:HAS_SKILL|INTERESTED_IN]->(t:Knowledge) WHERE t:Skill OR t:Interest`;
    const mine = await tx.query<{ id: string; name: string | null }>(
      `MATCH (u:SystemUser {uid: $uid}) MATCH (:Knowledge {bb_id: u.personId})${topics} RETURN DISTINCT t.bb_id AS id, t.name AS name`,
      { uid },
    );
    const myName = new Map<string, string>([...mine.map((t) => [t.id, t.name ?? t.id] as const), ...ownFields.map((f) => [fieldTopicId(f), f] as const)]);
    const linked = await this.memory.similarTo([...myName.keys()]);
    // Of the other person's topic: the pusher's topic it is similar to. Their exact topics are counted elsewhere.
    const mineFor = new Map<string, string>();
    for (const [myId, theirIds] of linked) for (const theirId of theirIds) if (!myName.has(theirId) && !mineFor.has(theirId)) mineFor.set(theirId, myId);
    if (mineFor.size === 0) return;

    const theirs = await tx.query<{ uid: string; id: string; name: string | null }>(
      `MATCH (u:SystemUser) WHERE u.uid <> $uid MATCH (:Knowledge {bb_id: u.personId})${topics} AND t.bb_id IN $ids
       RETURN DISTINCT u.uid AS uid, t.bb_id AS id, t.name AS name`,
      { uid, ids: [...mineFor.keys()] },
    );
    const fields = othersFields.flatMap((other) => other.fields.map((field) => ({ uid: other.uid, id: fieldTopicId(field), name: field })));
    const seen = new Set<string>();
    for (const row of [...theirs, ...fields]) {
      const myId = mineFor.get(row.id);
      if (!myId || seen.has(`${row.uid}|${row.id}`)) continue;
      seen.add(`${row.uid}|${row.id}`);
      const candidate = byUid.get(row.uid) ?? noShared(row.uid);
      candidate.similar.push([myName.get(myId)!, row.name ?? row.id]);
      candidate.similar.sort((a, b) => a.join().localeCompare(b.join()));
      candidate.score += SIMILAR_POINTS;
      candidate.matched = true;
      byUid.set(row.uid, candidate);
    }
  }

  /** Outside a push: looks for this person's matches again (after new similar names), records them and pushes the new ones. */
  async refresh(uid: string, now: string): Promise<string[]> {
    const candidates = await this.db.read('matches.refresh', (tx) => this.findCandidates(tx, uid));
    const created = this.record(uid, candidates, now);
    for (const matchId of created) this.dispatch(matchId, 'MATCH_FOUND');
    return created;
  }

  /**
   * The agent's verdict on a pair. An existing match gets the points and the description, without a second push.
   * A pair that only the agent found (targets or companies that go together) becomes a match now, and both are told.
   */
  applyReview(uid: string, otherUid: string, review: PairReview, now: string): string | undefined {
    let matchId = this.store.idOf(uid, otherUid);
    const points = { target: review.targetStrength, similarCompany: review.similarCompanyStrength, companyService: review.companyServiceStrength };
    const created = !matchId && points.target + points.similarCompany + points.companyService > 0;
    if (created) matchId = this.store.upsert(uid, otherUid, nothingShared(), randomUUID(), now, this.events.current()?.id ?? null).id;
    if (!matchId) return undefined;
    this.store.applyReview(matchId, points, review.description || null, now);
    if (created) this.dispatch(matchId, 'MATCH_FOUND');
    return matchId;
  }

  /** The other accounts this person is matched with, and whether the agent has described the match yet. */
  matchedWith(uid: string): { uid: string; score: number; described: boolean }[] {
    return this.store.forUser(uid).map((record) => ({ uid: record.otherUid, score: record.score, described: record.description !== null }));
  }

  /** After the push committed: one match per pair. Returns the ids of the new ones. */
  record(uid: string, candidates: MatchCandidate[], now: string): string[] {
    const created: string[] = [];
    // A new match belongs to the event that is on now, and keeps it afterwards.
    const eventId = this.events.current()?.id ?? null;
    for (const { uid: otherUid, ...shared } of candidates) {
      const match = this.store.upsert(uid, otherUid, shared, randomUUID(), now, eventId);
      if (match.created) created.push(match.id);
    }
    return created;
  }

  /** In the background: push the event to both people's devices and log what was sent. */
  dispatch(matchId: string, event: MatchNotification): void {
    this.notifications.dispatch(event, async () => {
      const { uids, score, eventId } = this.store.pairOf(matchId) ?? { uids: [], score: 0, eventId: null };
      const atEvent = this.eventOf(eventId);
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
      // The push says which event the match is at, so the phone can show it before it loads the match.
      const data = { matchId, score: String(score), fit: String(fitOf(score)), ...(atEvent ? { eventId: atEvent.id, eventName: atEvent.name } : {}) };
      const payload: PushPayload = { event, data, alert: ALERTS[event](score) };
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
  async markReceived(uid: string, matchId: string, deviceId: string, event: MatchNotification): Promise<MatchReceived> {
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

  /** The chat of a match, as the caller sees it. Only once both accepted. */
  messages(uid: string, matchId: string, afterId?: number): MatchMessage[] {
    this.chat(uid, matchId);
    return this.store.messages(matchId, afterId).map((row) => this.message(row, uid));
  }

  /** Adds a message to the chat and pushes a signal (without the text) to the other person's phones. */
  sendMessage(uid: string, matchId: string, text: string): MatchMessage {
    const record = this.chat(uid, matchId);
    const row = this.store.addMessage(matchId, uid, text.trim(), new Date().toISOString());
    this.notifications.dispatch('MATCH_MESSAGE', async () => {
      const devices = await this.db.read('matches.chat.targets', (tx) =>
        tx.query<{ deviceId: string }>('MATCH (:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(d:Device) RETURN d.deviceId AS deviceId', { uid: record.otherUid }),
      );
      const payload: PushPayload = { event: 'MATCH_MESSAGE', data: { matchId }, alert: { title: 'Big Brain', body: 'New message from your match' } };
      return this.notifications.sendToDevices(devices.map((d) => d.deviceId), payload);
    });
    return this.message(row, uid);
  }

  /** The match, if the caller is in it and may chat: 404 for strangers, 403 until both accepted. */
  private chat(uid: string, matchId: string): MatchRecord {
    const record = this.find(uid, matchId);
    if (record.mine !== 'ACCEPTED' || record.theirs !== 'ACCEPTED') throw forbidden('You can chat once you both accepted the match');
    return record;
  }

  private message(row: MatchMessageRow, uid: string): MatchMessage {
    return { id: row.id, mine: row.senderUid === uid, text: row.body, sentAt: row.createdAt };
  }

  /**
   * A phone says its owner met the other person: it sends this after the two phones exchanged their
   * graphs directly. The match is met once both people's phones said so.
   */
  async reportMet(uid: string, matchId: string): Promise<Match> {
    this.find(uid, matchId);
    const result = this.store.reportMet(uid, matchId, new Date().toISOString());
    if (!result) throw conflict('Two people can only be recorded as having met after both accepted the match');
    if (result.met) this.log.info({ matchId }, 'Match confirmed as met in person');
    return this.get(uid, matchId);
  }

  /**
   * The same report by the other person's id, which is what a phone knows after scanning their code.
   * Two people without an accepted match can meet too: then there is nothing to record here, and
   * the MET relationship their phones sync is all Big Brain learns.
   */
  async reportMetWith(uid: string, personId: string): Promise<{ matchId: string | null; met: boolean }> {
    const other = await this.db.read('matches.met.person', (tx) =>
      tx.one<{ uid: string }>('MATCH (u:SystemUser {personId: $personId}) RETURN u.uid AS uid', { personId }),
    );
    const record = other && this.store.forUser(uid).find((r) => r.otherUid === other.uid);
    if (!record || record.mine !== 'ACCEPTED' || record.theirs !== 'ACCEPTED') return { matchId: null, met: false };
    return { matchId: record.id, met: (await this.reportMet(uid, record.id)).met };
  }

  /**
   * Records at once that the two people of a match met in person and trust each other.
   * It needs both to have accepted. Phones go through reportMet instead.
   */
  confirmMet(matchId: string): void {
    if (!this.store.pairOf(matchId)) throw notFound(`Match ${matchId} not found`);
    if (!this.store.markMet(matchId, new Date().toISOString())) {
      throw conflict('Two people can only be recorded as having met after both accepted the match');
    }
    this.log.info({ matchId }, 'Match confirmed as met in person');
  }

  /**
   * The other person's whole graph, as their phone sent it: every node and
   * relationship they own. Only after the two met in person.
   */
  async otherPersonsGraph(uid: string, matchId: string): Promise<MatchGraph> {
    const record = this.find(uid, matchId);
    if (!record.met) throw forbidden("You can read the other person's graph only after you two have met in person");
    const owner = ownerKey(record.otherUid);
    return this.db.read('matches.graph', async (tx) => {
      const person = await tx.one<{ personId: string | null }>('MATCH (u:SystemUser {uid: $uid}) RETURN u.personId AS personId', { uid: record.otherUid });
      const nodes = await tx.query<{ id: string; labels: string[]; props: Record<string, unknown> }>(
        'MATCH (n:Knowledge) WHERE $owner IN n.bb_owners RETURN n.bb_id AS id, labels(n) AS labels, properties(n) AS props ORDER BY id',
        { owner },
      );
      const relationships = await tx.query<{ type: string; source: string; target: string; props: Record<string, unknown> }>(
        `MATCH (a:Knowledge)-[r]->(b:Knowledge) WHERE $owner IN r.bb_owners
         RETURN type(r) AS type, a.bb_id AS source, b.bb_id AS target, properties(r) AS props ORDER BY source, type, target`,
        { owner },
      );
      return {
        personId: person?.personId ?? null,
        nodes: nodes.map((n) => ({ id: n.id, labels: n.labels.filter((label) => label !== 'Knowledge'), properties: shared(n.props) })),
        relationships: relationships.map((r) => ({ type: r.type, from: r.source, to: r.target, properties: shared(r.props) })),
      };
    });
  }

  /**
   * Revoke: removes this account's matches, their log, the MATCHED_WITH
   * connections of its Person, and its place in a meetup group. Nobody else is told.
   */
  async forget(uid: string): Promise<{ matches: number; events: number; connections: number; meetups: number }> {
    const connections = await this.db.write('matches.forget', (tx) =>
      tx.one<{ removed: number }>(
        `MATCH (u:SystemUser {uid: $uid})
         MATCH (p:Knowledge {bb_id: u.personId})-[r:MATCHED_WITH]-(:Knowledge)
         DELETE r RETURN count(r) AS removed`,
        { uid },
      ),
    );
    const removed = this.store.forget(uid);
    await this.memory?.forget(uid);
    const meetups = this.meetups.forget(uid).memberships;
    this.log.info({ uid, ...removed, meetups }, 'Matches and meetups forgotten');
    return { ...removed, connections: connections?.removed ?? 0, meetups };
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

  /** The event a match was made at. Null without one, or when that event left the organisers' file. */
  private eventOf(eventId: string | null): { id: string; name: string } | null {
    const event = eventId ? this.events.get(eventId) : undefined;
    return event ? { id: event.id, name: event.name } : null;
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
      fit: fitOf(record.score),
      sharedSkills: await names(record.skillIds),
      sharedInterests: await names(record.interestIds),
      sharedLanguages: await names(record.languageIds),
      // A shared school says where the other person studied, so its name waits until both accepted.
      sharedSchools: accepted ? await names(record.schoolIds) : [],
      sharedSchoolCount: record.schoolIds.length,
      sharedFields: record.fields,
      similarTopics: record.similar,
      description: record.description,
      companyFit: [...(record.similarCompanyPoints > 0 ? (['similar'] as const) : []), ...(record.companyServicePoints > 0 ? (['services'] as const) : [])],
      createdAt: record.createdAt,
      person: person
        ? { name: person.name ?? null, headline: person.headline ?? null, skills: strings(person.skills), interests: strings(person.interests) }
        : null,
      met: record.met,
      event: this.eventOf(record.eventId),
    };
  }
}
