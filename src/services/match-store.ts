import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MatchDecision } from '../schemas/matches.js';
import type { NotificationEvent } from './notifications.js';

export const MATCH_EVENTS = [
  'MATCH_CREATED',
  'NOTIFICATION_SENT',
  'NOTIFICATION_FAILED',
  'NOTIFICATION_SKIPPED',
  'NOTIFICATION_RECEIVED',
  'ACCEPTED',
  'DECLINED',
  'MATCH_REVEALED',
  'MET_REPORTED',
  'MET_CONFIRMED',
  'AGENT_REVIEWED',
] as const;
export type MatchEventName = (typeof MATCH_EVENTS)[number];

/** A match as one of its two people sees it. */
export interface MatchRecord {
  id: string;
  createdAt: string;
  skillIds: string[];
  interestIds: string[];
  languageIds: string[];
  schoolIds: string[];
  /** Fields of study both have, as the names to show. */
  fields: string[];
  /** Similar (not the same) skills, interests or fields: [mine, theirs] by name. */
  similar: [string, string][];
  /** Why the two match, written by the agent; null until it has looked at the pair. */
  description: string | null;
  /** The agent's points for their companies: working in the same field, and one offering what the other uses. */
  similarCompanyPoints: number;
  companyServicePoints: number;
  score: number;
  mine: MatchDecision;
  theirs: MatchDecision;
  otherUid: string;
  /** Both uids, sorted: the order the match is stored in. */
  uids: [string, string];
  /** The two confirmed that they met in person. Only possible once both accepted. */
  met: boolean;
  /** The event that was on when the match was made, if any. */
  eventId: string | null;
}

/** One line of the log. `notification` is set for the NOTIFICATION_* events. */
export interface MatchEventRow {
  id: number;
  matchId: string;
  event: MatchEventName;
  uid: string | null;
  deviceId: string | null;
  notification: NotificationEvent | null;
  detail: string | null;
  createdAt: string;
}

export interface NewMatchEvent {
  matchId: string;
  event: MatchEventName;
  uid?: string;
  deviceId?: string;
  notification?: NotificationEvent;
  detail?: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    uid_a TEXT NOT NULL,
    uid_b TEXT NOT NULL,
    pair_key TEXT NOT NULL UNIQUE,
    shared_skill_ids TEXT NOT NULL,
    decision_a TEXT NOT NULL DEFAULT 'PENDING',
    decided_at_a TEXT,
    decision_b TEXT NOT NULL DEFAULT 'PENDING',
    decided_at_b TEXT,
    created_at TEXT NOT NULL,
    accepted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS matches_uid_a ON matches (uid_a);
  CREATE INDEX IF NOT EXISTS matches_uid_b ON matches (uid_b);
  CREATE TABLE IF NOT EXISTS match_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL,
    event TEXT NOT NULL,
    uid TEXT,
    device_id TEXT,
    notification TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS match_events_match ON match_events (match_id, event);
  CREATE TABLE IF NOT EXISTS match_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    match_id TEXT NOT NULL,
    sender_uid TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS match_messages_match ON match_messages (match_id, id);
`;

/** One chat message between the two people of a match. */
export interface MatchMessageRow {
  id: number;
  senderUid: string;
  body: string;
  createdAt: string;
}

// Columns added after the first version: an existing file gets them on open.
const ADDED_COLUMNS: Record<string, string> = {
  shared_language_ids: "TEXT NOT NULL DEFAULT '[]'",
  score: 'INTEGER NOT NULL DEFAULT 0',
  met_at: 'TEXT',
  event_id: 'TEXT',
  met_reported_a: 'TEXT',
  met_reported_b: 'TEXT',
  shared_interest_ids: "TEXT NOT NULL DEFAULT '[]'",
  shared_school_ids: "TEXT NOT NULL DEFAULT '[]'",
  shared_fields: "TEXT NOT NULL DEFAULT '[]'",
  similar_topics: "TEXT NOT NULL DEFAULT '[]'",
  target_points: 'INTEGER NOT NULL DEFAULT 0',
  similar_company_points: 'INTEGER NOT NULL DEFAULT 0',
  company_service_points: 'INTEGER NOT NULL DEFAULT 0',
  description: 'TEXT',
};

/** What two people share, and the score that follows from it. */
export interface SharedThings {
  skillIds: string[];
  interestIds: string[];
  languageIds: string[];
  schoolIds: string[];
  /** Fields of study both have, as the names to show. */
  fields: string[];
  /** Similar skills, interests or fields: [the pusher's, the other person's] by name. */
  similar: [string, string][];
  /** The points of everything above. The agent's points are kept in the row and added on top. */
  score: number;
}

type Raw = Record<string, string | number | null>;

/**
 * Everything about matching that is not knowledge, in one SQLite file next to
 * the Relate store: the current state of each pair (`matches`) and an
 * append-only log of what happened (`match_events`).
 */
export class MatchStore {
  /** The open SQLite file, shared with the meetup store. */
  readonly db: DatabaseSync;

  constructor(readonly dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(SCHEMA);
    const columns = new Set((this.db.prepare('PRAGMA table_info(matches)').all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE matches ADD COLUMN ${name} ${type}`);
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /** One match per pair: creates it, or refreshes what the two share. */
  upsert(uid: string, otherUid: string, shared: SharedThings, matchId: string, now: string, eventId: string | null = null): { id: string; created: boolean } {
    const [a, b] = [uid, otherUid].sort() as [string, string];
    const pairKey = `${a}|${b}`;
    // Stored in the order of the sorted uids, so each side can be shown its own name first.
    const similar = uid === a ? shared.similar : shared.similar.map(([mine, theirs]) => [theirs, mine]);
    const values = [JSON.stringify(shared.skillIds), JSON.stringify(shared.interestIds), JSON.stringify(shared.languageIds), JSON.stringify(shared.schoolIds), JSON.stringify(shared.fields), JSON.stringify(similar), shared.score];
    return this.atomic(() => {
      const existing = this.db.prepare('SELECT id FROM matches WHERE pair_key = ?').get(pairKey) as { id: string } | undefined;
      if (existing) {
        this.db.prepare('UPDATE matches SET shared_skill_ids = ?, shared_interest_ids = ?, shared_language_ids = ?, shared_school_ids = ?, shared_fields = ?, similar_topics = ?, score = ? + target_points + similar_company_points + company_service_points WHERE id = ?').run(...values, existing.id);
        return { id: existing.id, created: false };
      }
      this.db
        .prepare(
          `INSERT INTO matches (id, uid_a, uid_b, pair_key, shared_skill_ids, shared_interest_ids, shared_language_ids, shared_school_ids, shared_fields, similar_topics, score, created_at, event_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(matchId, a, b, pairKey, ...values, now, eventId);
      this.insertEvent({ matchId, event: 'MATCH_CREATED' }, now);
      return { id: matchId, created: true };
    });
  }

  /** The matches this account is in, oldest first (or the one with this id). */
  forUser(uid: string, matchId?: string): MatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matches WHERE (uid_a = :uid OR uid_b = :uid) AND (:matchId IS NULL OR id = :matchId)
         ORDER BY created_at, id`,
      )
      .all({ uid, matchId: matchId ?? null }) as Raw[];
    return rows.map((row) => {
      const isA = row.uid_a === uid;
      return {
        id: row.id as string,
        createdAt: row.created_at as string,
        skillIds: JSON.parse(row.shared_skill_ids as string) as string[],
        interestIds: JSON.parse(row.shared_interest_ids as string) as string[],
        languageIds: JSON.parse(row.shared_language_ids as string) as string[],
        schoolIds: JSON.parse(row.shared_school_ids as string) as string[],
        fields: JSON.parse(row.shared_fields as string) as string[],
        similar: (JSON.parse(row.similar_topics as string) as [string, string][]).map(([ofA, ofB]) => (isA ? [ofA, ofB] : [ofB, ofA])),
        description: (row.description as string | null) ?? null,
        similarCompanyPoints: row.similar_company_points as number,
        companyServicePoints: row.company_service_points as number,
        score: row.score as number,
        mine: (isA ? row.decision_a : row.decision_b) as MatchDecision,
        theirs: (isA ? row.decision_b : row.decision_a) as MatchDecision,
        otherUid: (isA ? row.uid_b : row.uid_a) as string,
        uids: [row.uid_a as string, row.uid_b as string],
        met: row.met_at !== null,
        eventId: (row.event_id as string | null) ?? null,
      };
    });
  }

  /** The match of two accounts, if there is one. */
  idOf(uidA: string, uidB: string): string | undefined {
    const row = this.db.prepare('SELECT id FROM matches WHERE pair_key = ?').get([uidA, uidB].sort().join('|')) as { id: string } | undefined;
    return row?.id;
  }

  /** The agent's verdict on a match: its points replace earlier agent points in the score, and its description is kept. */
  applyReview(matchId: string, points: { target: number; similarCompany: number; companyService: number }, description: string | null, now: string): void {
    this.atomic(() => {
      this.db
        .prepare(
          `UPDATE matches SET score = score - target_points - similar_company_points - company_service_points + :target + :similar + :service,
             target_points = :target, similar_company_points = :similar, company_service_points = :service, description = :description
           WHERE id = :id`,
        )
        .run({ target: points.target, similar: points.similarCompany, service: points.companyService, description, id: matchId });
      this.insertEvent({ matchId, event: 'AGENT_REVIEWED', detail: `target ${points.target}, similar company ${points.similarCompany}, company services ${points.companyService}` }, now);
    });
  }

  /** The two accounts of a match and its score, or undefined when it does not exist (any more). */
  pairOf(matchId: string): { uids: [string, string]; score: number; eventId: string | null } | undefined {
    const row = this.db.prepare('SELECT uid_a, uid_b, score, event_id FROM matches WHERE id = ?').get(matchId) as Raw | undefined;
    return row ? { uids: [row.uid_a as string, row.uid_b as string], score: row.score as number, eventId: (row.event_id as string | null) ?? null } : undefined;
  }

  /** Records that the two met in person, once. False when they have not both accepted (or the match is gone). */
  markMet(matchId: string, now: string): boolean {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT accepted_at, met_at FROM matches WHERE id = ?').get(matchId) as Raw | undefined;
      if (!row || row.accepted_at === null) return false;
      if (row.met_at !== null) return true;
      this.db.prepare('UPDATE matches SET met_at = ? WHERE id = ?').run(now, matchId);
      this.insertEvent({ matchId, event: 'MET_CONFIRMED' }, now);
      return true;
    });
  }

  /**
   * One of the two says they met. The match counts as met once both said so.
   * Undefined when they have not both accepted (or the caller is not in the match).
   */
  reportMet(uid: string, matchId: string, now: string): { met: boolean } | undefined {
    return this.atomic(() => {
      const row = this.db.prepare('SELECT * FROM matches WHERE id = ? AND (uid_a = ? OR uid_b = ?)').get(matchId, uid, uid) as Raw | undefined;
      if (!row || row.accepted_at === null) return undefined;
      if (row.met_at !== null) return { met: true };
      const side = row.uid_a === uid ? 'a' : 'b';
      if (row[`met_reported_${side}`] === null) {
        this.db.prepare(`UPDATE matches SET met_reported_${side} = ? WHERE id = ?`).run(now, matchId);
        this.insertEvent({ matchId, event: 'MET_REPORTED', uid }, now);
      }
      if (row[`met_reported_${side === 'a' ? 'b' : 'a'}`] === null) return { met: false };
      this.db.prepare('UPDATE matches SET met_at = ? WHERE id = ?').run(now, matchId);
      this.insertEvent({ matchId, event: 'MET_CONFIRMED' }, now);
      return { met: true };
    });
  }

  /**
   * Stores a decision that is still open and logs it. `nowAccepted` is true
   * only for the write that completes the match (both accepted).
   */
  decide(uid: string, matchId: string, decision: 'ACCEPTED' | 'DECLINED', now: string): { nowAccepted: boolean } {
    return this.atomic(() => {
      const [before] = this.forUser(uid, matchId);
      if (!before || before.mine !== 'PENDING') return { nowAccepted: false };
      const side = before.uids[0] === uid ? 'a' : 'b';
      this.db.prepare(`UPDATE matches SET decision_${side} = ?, decided_at_${side} = ? WHERE id = ?`).run(decision, now, matchId);
      this.insertEvent({ matchId, event: decision, uid }, now);
      if (decision !== 'ACCEPTED' || before.theirs !== 'ACCEPTED') return { nowAccepted: false };
      const { changes } = this.db.prepare('UPDATE matches SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL').run(now, matchId);
      if (changes === 0) return { nowAccepted: false };
      this.insertEvent({ matchId, event: 'MATCH_REVEALED' }, now);
      return { nowAccepted: true };
    });
  }

  log(events: NewMatchEvent[], now: string): void {
    if (events.length === 0) return;
    this.atomic(() => events.forEach((event) => this.insertEvent(event, now)));
  }

  /** Devices this notification was already sent to for this match. */
  sentDeviceIds(matchId: string, notification: NotificationEvent): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT device_id FROM match_events WHERE match_id = ? AND event = 'NOTIFICATION_SENT' AND notification = ?")
      .all(matchId, notification) as { device_id: string }[];
    return rows.map((row) => row.device_id);
  }

  /** Logs that the device confirmed the notification, once. Undefined when it was never sent there. */
  confirmReceived(
    matchId: string,
    uid: string,
    deviceId: string,
    notification: NotificationEvent,
    now: string,
  ): { sentAt: string; receivedAt: string } | undefined {
    return this.atomic(() => {
      const find = this.db.prepare(
        'SELECT created_at FROM match_events WHERE match_id = ? AND device_id = ? AND notification = ? AND event = ? ORDER BY id LIMIT 1',
      );
      const sent = find.get(matchId, deviceId, notification, 'NOTIFICATION_SENT') as { created_at: string } | undefined;
      if (!sent) return undefined;
      const received = find.get(matchId, deviceId, notification, 'NOTIFICATION_RECEIVED') as { created_at: string } | undefined;
      if (!received) this.insertEvent({ matchId, event: 'NOTIFICATION_RECEIVED', uid, deviceId, notification }, now);
      return { sentAt: sent.created_at, receivedAt: received?.created_at ?? now };
    });
  }

  /** The log, oldest first: of one match, or of everything. */
  events(matchId?: string): MatchEventRow[] {
    const rows = this.db
      .prepare('SELECT * FROM match_events WHERE (:matchId IS NULL OR match_id = :matchId) ORDER BY id')
      .all({ matchId: matchId ?? null }) as Raw[];
    return rows.map((row) => ({
      id: row.id as number,
      matchId: row.match_id as string,
      event: row.event as MatchEventName,
      uid: row.uid as string | null,
      deviceId: row.device_id as string | null,
      notification: row.notification as NotificationEvent | null,
      detail: row.detail as string | null,
      createdAt: row.created_at as string,
    }));
  }

  /** Adds a chat message to a match and returns it with its id. */
  addMessage(matchId: string, senderUid: string, body: string, now: string): MatchMessageRow {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO match_messages (match_id, sender_uid, body, created_at) VALUES (?, ?, ?, ?)')
      .run(matchId, senderUid, body, now);
    return { id: Number(lastInsertRowid), senderUid, body, createdAt: now };
  }

  /** The chat of a match, oldest first; with `afterId`, only what came after that message. */
  messages(matchId: string, afterId = 0): MatchMessageRow[] {
    const rows = this.db
      .prepare('SELECT id, sender_uid, body, created_at FROM match_messages WHERE match_id = ? AND id > ? ORDER BY id')
      .all(matchId, afterId) as Raw[];
    return rows.map((row) => ({ id: row.id as number, senderUid: row.sender_uid as string, body: row.body as string, createdAt: row.created_at as string }));
  }

  /** How many matches exist (every pair that was ever found and not revoked). */
  count(): number {
    const row = this.db.prepare('SELECT count(*) AS n FROM matches').get() as { n: number | bigint };
    return Number(row.n);
  }

  /** Revoke: deletes every match this account is in, with the whole log and chat of those matches. */
  forget(uid: string): { matches: number; events: number } {
    return this.atomic(() => {
      this.db.prepare('DELETE FROM match_messages WHERE match_id IN (SELECT id FROM matches WHERE uid_a = :uid OR uid_b = :uid)').run({ uid });
      const events = this.db
        .prepare('DELETE FROM match_events WHERE match_id IN (SELECT id FROM matches WHERE uid_a = :uid OR uid_b = :uid)')
        .run({ uid });
      const matches = this.db.prepare('DELETE FROM matches WHERE uid_a = :uid OR uid_b = :uid').run({ uid });
      return { matches: Number(matches.changes), events: Number(events.changes) };
    });
  }

  private insertEvent(event: NewMatchEvent, now: string): void {
    this.db
      .prepare('INSERT INTO match_events (match_id, event, uid, device_id, notification, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(event.matchId, event.event, event.uid ?? null, event.deviceId ?? null, event.notification ?? null, event.detail ?? null, now);
  }

  private atomic<T>(fn: () => T): T {
    return atomic(this.db, fn);
  }
}

/** All statements of `fn` commit together, or none do. */
export function atomic<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
