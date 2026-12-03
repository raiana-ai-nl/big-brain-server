import type { DatabaseService } from './database.js';

/** The agent's own Relate store: what it found out, and the checkpoints of its runs. Separate from the Big Brain graph. */
export const MEMORY_SCHEMA: readonly string[] = [
  'CREATE CONSTRAINT topic_id IF NOT EXISTS FOR (n:Topic) REQUIRE n.id IS UNIQUE',
  'CREATE CONSTRAINT pair_review_key IF NOT EXISTS FOR (n:PairReview) REQUIRE n.pairKey IS UNIQUE',
  'CREATE CONSTRAINT table_note_group IF NOT EXISTS FOR (n:TableNote) REQUIRE n.groupId IS UNIQUE',
  'CREATE CONSTRAINT company_card_id IF NOT EXISTS FOR (n:CompanyCard) REQUIRE n.companyId IS UNIQUE',
  'CREATE CONSTRAINT run_id IF NOT EXISTS FOR (n:Run) REQUIRE n.id IS UNIQUE',
  'CREATE INDEX checkpoint_thread IF NOT EXISTS FOR (n:Checkpoint) ON (n.threadId)',
  'CREATE INDEX checkpoint_write_thread IF NOT EXISTS FOR (n:CheckpointWrite) ON (n.threadId)',
];

/** A skill, interest or field of study by its id ("Skill:neo4j", "Field:computer science"). */
export interface Topic {
  id: string;
  name: string;
}

/** The agent's verdict on a pair. Strengths are 0 (nothing) to 3 (strong). */
export interface PairReview {
  pairKey: string;
  targetStrength: number;
  /** Their companies work in the same field, and this person is a good contact for that. */
  similarCompanyStrength: number;
  /** One company offers what the other uses, and this person is a good contact for that. */
  companyServiceStrength: number;
  description: string;
  model: string;
  at: string;
}

/** What a company does, from the profile text of its attendees. */
export interface CompanyCard {
  companyId: string;
  domains: string[];
  offers: string[];
  serves: string[];
  /** How many attendees it was written from. */
  attendees: number;
  /** Set once the company was compared with the others. */
  linkedAt: string | null;
}

/** How two companies belong together. */
export type CompanyRelation = 'similar' | 'services';

/** What the agent wrote about a meetup table, and for how many people. */
export interface TableNote {
  description: string;
  topics: string[];
  shares: string[];
  members: number;
  model: string;
  at: string;
}

export interface StoredCheckpoint {
  ns: string;
  id: string;
  parentId: string | null;
  checkpoint: string;
  metadata: string;
}

export interface StoredWrite {
  ns: string;
  checkpointId: string;
  key: string;
  taskId: string;
  channel: string;
  value: string;
  taskPath: string;
}

export type RunStatus = 'RUNNING' | 'DONE' | 'FAILED';

const KEPT_RUNS = 20;
const FAILED_RUN_KEPT_MS = 24 * 60 * 60 * 1000;

export const pairKeyOf = (uidA: string, uidB: string) => [uidA, uidB].sort().join('|');

export class AgentMemory {
  constructor(private readonly db: DatabaseService) {}

  // ---- Similar names ------------------------------------------------------

  /** Of these ids, the ones the agent has not compared with the others yet. */
  async notCompared(ids: string[]): Promise<string[]> {
    const rows = await this.db.read('memory.topics.compared', (tx) =>
      tx.query<{ id: string }>('MATCH (t:Topic) WHERE t.id IN $ids AND t.comparedAt IS NOT NULL RETURN t.id AS id', { ids }),
    );
    const done = new Set(rows.map((row) => row.id));
    return ids.filter((id) => !done.has(id));
  }

  /** Marks the topic as compared and links it to the similar ones, both ways round. */
  async saveLinks(topic: Topic, similar: Topic[], model: string, now: string): Promise<void> {
    await this.db.write('memory.topics.link', async (tx) => {
      await tx.query('MERGE (t:Topic {id: $id}) SET t.name = $name, t.comparedAt = $now', { ...topic, now });
      for (const other of similar) {
        await tx.query(
          `MATCH (a:Topic {id: $a})
           MERGE (b:Topic {id: $b}) ON CREATE SET b.name = $name
           MERGE (a)-[r:SIMILAR_TO]->(b) ON CREATE SET r.model = $model, r.at = $now`,
          { a: topic.id, b: other.id, name: other.name, model, now },
        );
      }
    });
  }

  /** Every link, as pairs of topic ids. A link counts in both directions. */
  async links(): Promise<[string, string][]> {
    const rows = await this.db.read('memory.topics.links', (tx) =>
      tx.query<{ a: string; b: string }>('MATCH (a:Topic)-[:SIMILAR_TO]->(b:Topic) RETURN a.id AS a, b.id AS b'),
    );
    return rows.map((row) => [row.a, row.b]);
  }

  /** For each topic id, the ids linked to it. */
  async similarTo(ids: string[]): Promise<Map<string, Set<string>>> {
    const wanted = new Set(ids);
    const out = new Map<string, Set<string>>();
    const add = (from: string, to: string) => {
      if (wanted.has(from)) out.set(from, (out.get(from) ?? new Set()).add(to));
    };
    for (const [a, b] of await this.links()) {
      add(a, b);
      add(b, a);
    }
    return out;
  }

  async topicNames(ids: string[]): Promise<Map<string, string>> {
    const rows = await this.db.read('memory.topics.names', (tx) =>
      tx.query<{ id: string; name: string }>('MATCH (t:Topic) WHERE t.id IN $ids RETURN t.id AS id, t.name AS name', { ids }),
    );
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  // ---- Pair verdicts ------------------------------------------------------

  async review(pairKey: string): Promise<PairReview | undefined> {
    return this.db.read('memory.review.get', (tx) =>
      tx.one<PairReview & Record<string, never>>(
        `MATCH (r:PairReview {pairKey: $pairKey})
         RETURN r.pairKey AS pairKey, r.targetStrength AS targetStrength, r.similarCompanyStrength AS similarCompanyStrength,
                r.companyServiceStrength AS companyServiceStrength, r.description AS description, r.model AS model, r.at AS at`,
        { pairKey },
      ),
    ).then((row) =>
      row
        ? { ...row, targetStrength: Number(row.targetStrength), similarCompanyStrength: Number(row.similarCompanyStrength ?? 0), companyServiceStrength: Number(row.companyServiceStrength ?? 0) }
        : undefined,
    );
  }

  /** Of these pairs, the ones that already have a verdict. */
  async reviewed(pairKeys: string[]): Promise<Set<string>> {
    const rows = await this.db.read('memory.review.known', (tx) =>
      tx.query<{ pairKey: string }>('MATCH (r:PairReview) WHERE r.pairKey IN $pairKeys RETURN r.pairKey AS pairKey', { pairKeys }),
    );
    return new Set(rows.map((row) => row.pairKey));
  }

  async saveReview(uidA: string, uidB: string, review: Omit<PairReview, 'pairKey'>): Promise<void> {
    const [a, b] = [uidA, uidB].sort() as [string, string];
    await this.db.write('memory.review.save', (tx) =>
      tx.query('MERGE (r:PairReview {pairKey: $pairKey}) SET r += $props', { pairKey: pairKeyOf(a, b), props: { uidA: a, uidB: b, ...review } }),
    );
  }

  // ---- Companies ----------------------------------------------------------

  async companyCards(): Promise<CompanyCard[]> {
    const rows = await this.db.read('memory.company.cards', (tx) =>
      tx.query<CompanyCard & Record<string, never>>(
        `MATCH (c:CompanyCard)
         RETURN c.companyId AS companyId, c.domains AS domains, c.offers AS offers, c.serves AS serves, c.attendees AS attendees, c.linkedAt AS linkedAt
         ORDER BY companyId`,
      ),
    );
    return rows.map((row) => ({ ...row, attendees: Number(row.attendees), linkedAt: row.linkedAt ?? null }));
  }

  /** Stores or replaces a card. A replaced card has to be compared with the others again. */
  async saveCompanyCard(card: Omit<CompanyCard, 'linkedAt'>, model: string, now: string): Promise<void> {
    await this.db.write('memory.company.save', (tx) =>
      tx.query('MERGE (c:CompanyCard {companyId: $companyId}) SET c += $props, c.linkedAt = null', { companyId: card.companyId, props: { ...card, model, at: now } }),
    );
  }

  /** Marks the company as compared, and links it to the companies it is similar to or fits with. */
  async saveCompanyLinks(companyId: string, similar: string[], services: string[], now: string): Promise<void> {
    await this.db.write('memory.company.link', async (tx) => {
      await tx.query('MATCH (c:CompanyCard {companyId: $companyId}) SET c.linkedAt = $now', { companyId, now });
      for (const [type, ids] of [['SIMILAR_COMPANY', similar], ['SERVICE_FIT', services]] as const) {
        for (const other of ids) {
          await tx.query(`MATCH (a:CompanyCard {companyId: $a}), (b:CompanyCard {companyId: $b}) MERGE (a)-[r:${type}]->(b) ON CREATE SET r.at = $now`, { a: companyId, b: other, now });
        }
      }
    });
  }

  /** Every pair of companies that belong together. A link counts in both directions. */
  async companyLinks(): Promise<{ a: string; b: string; relation: CompanyRelation }[]> {
    const rows = await this.db.read('memory.company.links', (tx) =>
      tx.query<{ a: string; b: string; type: string }>('MATCH (a:CompanyCard)-[r:SIMILAR_COMPANY|SERVICE_FIT]->(b:CompanyCard) RETURN a.companyId AS a, b.companyId AS b, type(r) AS type'),
    );
    return rows.map((row) => ({ a: row.a, b: row.b, relation: row.type === 'SERVICE_FIT' ? 'services' : 'similar' }));
  }

  // ---- Table notes --------------------------------------------------------

  async saveTableNote(groupId: string, note: TableNote): Promise<void> {
    await this.db.write('memory.table.save', (tx) => tx.query('MERGE (n:TableNote {groupId: $groupId}) SET n += $props', { groupId, props: { ...note } }));
  }

  async tableNote(groupId: string): Promise<TableNote | undefined> {
    const row = await this.db.read('memory.table.get', (tx) =>
      tx.one<TableNote & Record<string, never>>(
        `MATCH (n:TableNote {groupId: $groupId})
         RETURN n.description AS description, n.topics AS topics, n.shares AS shares, n.members AS members, n.model AS model, n.at AS at`,
        { groupId },
      ),
    );
    return row ? { ...row, members: Number(row.members) } : undefined;
  }

  // ---- Notes --------------------------------------------------------------

  async saveNote(subject: string, text: string, now: string): Promise<void> {
    await this.db.write('memory.note.save', (tx) => tx.query('CREATE (:Note {subject: $subject, text: $text, at: $now})', { subject, text, now }));
  }

  async notes(subject: string): Promise<string[]> {
    const rows = await this.db.read('memory.note.get', (tx) =>
      tx.query<{ text: string }>('MATCH (n:Note {subject: $subject}) RETURN n.text AS text ORDER BY n.at DESC LIMIT 10', { subject }),
    );
    return rows.map((row) => row.text);
  }

  // ---- Runs and their checkpoints -----------------------------------------

  /** `saved` is the run's task and what its codes stand for, as JSON: what is needed to continue it after a failure. */
  async startRun(id: string, kind: string, uids: string[], now: string, saved = ''): Promise<void> {
    await this.db.write('memory.run.start', (tx) =>
      tx.query("CREATE (:Run {id: $id, kind: $kind, uids: $uids, status: 'RUNNING', startedAt: $now, attempts: 1, saved: $saved})", { id, kind, uids, now, saved }),
    );
  }

  /** Failed runs that can still be continued: not older than a day, and not continued before. Oldest first. */
  async resumable(now: string): Promise<{ id: string; kind: string; startedAt: string; saved: string }[]> {
    const cutoff = new Date(new Date(now).getTime() - FAILED_RUN_KEPT_MS).toISOString();
    return this.db.read('memory.run.resumable', (tx) =>
      tx.query(
        `MATCH (r:Run) WHERE r.status = 'FAILED' AND r.attempts = 1 AND r.startedAt >= $cutoff AND r.saved <> ''
         RETURN r.id AS id, r.kind AS kind, r.startedAt AS startedAt, r.saved AS saved ORDER BY r.startedAt, r.id`,
        { cutoff },
      ),
    );
  }

  /** At start-up: a run still marked as running was cut off by a restart, so it counts as failed and can be continued. */
  async failInterrupted(now: string): Promise<number> {
    const rows = await this.db.write('memory.run.interrupted', (tx) =>
      tx.query("MATCH (r:Run) WHERE r.status = 'RUNNING' SET r.status = 'FAILED', r.endedAt = $now RETURN r.id AS id", { now }),
    );
    return rows.length;
  }

  async resumeRun(id: string): Promise<void> {
    await this.db.write('memory.run.resume', (tx) => tx.query("MATCH (r:Run {id: $id}) SET r.status = 'RUNNING', r.attempts = r.attempts + 1", { id }));
  }

  async finishRun(id: string, status: RunStatus, now: string): Promise<void> {
    await this.db.write('memory.run.finish', (tx) => tx.query('MATCH (r:Run {id: $id}) SET r.status = $status, r.endedAt = $now', { id, status, now }));
  }

  async runs(): Promise<{ id: string; kind: string; status: RunStatus; uids: string[]; startedAt: string }[]> {
    return this.db.read('memory.run.list', (tx) =>
      tx.query('MATCH (r:Run) RETURN r.id AS id, r.kind AS kind, r.status AS status, r.uids AS uids, r.startedAt AS startedAt ORDER BY r.startedAt DESC, r.id'),
    );
  }

  /** Checkpoints hold profile text: only the newest runs keep theirs, and a failed run only for a day. Returns the runs cleared. */
  async pruneRuns(now: string): Promise<string[]> {
    const cutoff = new Date(new Date(now).getTime() - FAILED_RUN_KEPT_MS).toISOString();
    const stale = (await this.runs()).filter((run, i) => i >= KEPT_RUNS || (run.status !== 'DONE' && run.startedAt < cutoff)).map((run) => run.id);
    for (const id of stale) await this.deleteRun(id);
    return stale;
  }

  async saveCheckpoint(threadId: string, row: StoredCheckpoint): Promise<void> {
    await this.db.write('memory.checkpoint.put', async (tx) => {
      await tx.query('MERGE (c:Checkpoint {threadId: $threadId, ns: $ns, id: $id}) SET c.parentId = $parentId, c.checkpoint = $checkpoint, c.metadata = $metadata', {
        threadId,
        ...row,
      });
      await tx.query('MATCH (r:Run {id: $threadId}), (c:Checkpoint {threadId: $threadId, ns: $ns, id: $id}) MERGE (r)-[:HAS]->(c)', { threadId, ns: row.ns, id: row.id });
    });
  }

  async saveWrites(threadId: string, rows: StoredWrite[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.write('memory.checkpoint.writes', async (tx) => {
      for (const row of rows) {
        await tx.query(
          `MERGE (w:CheckpointWrite {threadId: $threadId, ns: $ns, checkpointId: $checkpointId, key: $key})
           SET w.taskId = $taskId, w.channel = $channel, w.value = $value, w.taskPath = $taskPath`,
          { threadId, ...row },
        );
      }
    });
  }

  async loadThread(threadId: string): Promise<{ checkpoints: StoredCheckpoint[]; writes: StoredWrite[] }> {
    return this.db.read('memory.checkpoint.load', async (tx) => ({
      checkpoints: await tx.query<StoredCheckpoint & Record<string, never>>(
        'MATCH (c:Checkpoint {threadId: $threadId}) RETURN c.ns AS ns, c.id AS id, c.parentId AS parentId, c.checkpoint AS checkpoint, c.metadata AS metadata',
        { threadId },
      ),
      writes: await tx.query<StoredWrite & Record<string, never>>(
        `MATCH (w:CheckpointWrite {threadId: $threadId})
         RETURN w.ns AS ns, w.checkpointId AS checkpointId, w.key AS key, w.taskId AS taskId, w.channel AS channel, w.value AS value, w.taskPath AS taskPath`,
        { threadId },
      ),
    }));
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.db.write('memory.checkpoint.delete', async (tx) => {
      await tx.query('MATCH (c:Checkpoint {threadId: $threadId}) DETACH DELETE c', { threadId });
      await tx.query('MATCH (w:CheckpointWrite {threadId: $threadId}) DELETE w', { threadId });
    });
  }

  private async deleteRun(id: string): Promise<void> {
    await this.deleteThread(id);
    await this.db.write('memory.run.delete', (tx) => tx.query('MATCH (r:Run {id: $id}) DETACH DELETE r', { id }));
  }

  /** Revoke: this person's verdicts, and every run that read their profile, with its checkpoints. */
  async forget(uid: string): Promise<{ reviews: number; runs: number }> {
    const runs = (await this.runs()).filter((run) => run.uids.includes(uid));
    for (const run of runs) await this.deleteRun(run.id);
    const reviews = await this.db.write('memory.forget', async (tx) => {
      const rows = await tx.query('MATCH (r:PairReview) WHERE r.uidA = $uid OR r.uidB = $uid RETURN r.pairKey AS k', { uid });
      await tx.query('MATCH (r:PairReview) WHERE r.uidA = $uid OR r.uidB = $uid DELETE r', { uid });
      return rows.length;
    });
    return { reviews, runs: runs.length };
  }
}
