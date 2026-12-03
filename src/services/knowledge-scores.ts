import type { DatabaseService, Tx } from './database.js';

/** An interest or a skill with how many different people have it. Never who. */
export type ScoredTopic = { key: string; name: string; score: number };

const n = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : 0);

type Kind = { label: 'Interest' | 'Skill'; relationship: 'INTERESTED_IN' | 'HAS_SKILL' };
const INTEREST: Kind = { label: 'Interest', relationship: 'INTERESTED_IN' };
const SKILL: Kind = { label: 'Skill', relationship: 'HAS_SKILL' };

/** Every interest and skill in the brain, scored by the number of people connected to it. */
export class KnowledgeScores {
  constructor(private readonly db: DatabaseService) {}

  interests(): Promise<ScoredTopic[]> {
    return this.db.read('knowledge.interests', (tx) => scored(tx, INTEREST));
  }

  skills(): Promise<ScoredTopic[]> {
    return this.db.read('knowledge.skills', (tx) => scored(tx, SKILL));
  }
}

async function scored(tx: Tx, { label, relationship }: Kind): Promise<ScoredTopic[]> {
  // Two reads: all of them first, so one nobody has (only discussed in a meeting) is listed with 0.
  const all = await tx.query<{ key: unknown; name: unknown }>(`MATCH (t:${label}) RETURN t.key AS key, t.name AS name`);
  const counts = await tx.query<{ key: unknown; n: unknown }>(
    `MATCH (p:Person)-[:${relationship}]->(t:${label}) RETURN t.key AS key, count(DISTINCT p) AS n`,
  );
  const people = new Map(counts.map((row) => [String(row.key), n(row.n)]));
  return all
    .filter((row) => typeof row.key === 'string' && typeof row.name === 'string')
    .map((row) => ({ key: row.key as string, name: row.name as string, score: people.get(row.key as string) ?? 0 }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}
