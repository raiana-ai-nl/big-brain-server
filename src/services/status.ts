import type { DatabaseService } from './database.js';
import type { MatchStore } from './match-store.js';

/** One word of a word cloud: its display name and how heavily it weighs. */
export type CloudWord = { text: string; weight: number };

/** The public event status: aggregate counts and the two word clouds. No person is identifiable from it. */
export interface EventStatus {
  generatedAt: string;
  counters: {
    /** Accounts that joined this brain. */
    people: number;
    /** Meetings whose knowledge was synced to the brain. */
    meetings: number;
    /** Distinct Interests that at least one meeting DISCUSSED. */
    topicsDiscussed: number;
    /** Matches found between two people. */
    matches: number;
  };
  /** Interests, weighted by their INTERESTED_IN (people) and DISCUSSED (meetings) connections. */
  topics: CloudWord[];
  /** Skills, weighted by the number of people who have them. */
  skills: CloudWord[];
}

export const MAX_CLOUD_WORDS = 50;
/** Many screens may poll the public page: they all share one snapshot this young. */
const CACHE_MS = 4_000;

const n = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : 0);

/**
 * Merge rows that name the same thing (case and spacing differ between phones),
 * keep the most common spelling, and return the heaviest words first.
 */
export function toCloud(rows: Array<{ name: unknown; weight: number }>, max = MAX_CLOUD_WORDS): CloudWord[] {
  const groups = new Map<string, { weight: number; spellings: Map<string, number> }>();
  for (const row of rows) {
    if (typeof row.name !== 'string' || row.weight <= 0) continue;
    const text = row.name.trim().replace(/\s+/g, ' ');
    if (!text) continue;
    const key = text.toLowerCase();
    const group = groups.get(key) ?? { weight: 0, spellings: new Map<string, number>() };
    group.weight += row.weight;
    group.spellings.set(text, (group.spellings.get(text) ?? 0) + row.weight);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((g) => ({ text: [...g.spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0], weight: g.weight }))
    .sort((a, b) => b.weight - a.weight || a.text.localeCompare(b.text))
    .slice(0, max);
}

export class StatusService {
  private cached: { at: number; value: EventStatus } | null = null;
  private inFlight: Promise<EventStatus> | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly matchStore: MatchStore,
    private readonly brainId: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** The current status, at most CACHE_MS old. Concurrent callers share one database read. */
  async snapshot(): Promise<EventStatus> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.value;
    this.inFlight ??= this.load()
      .then((value) => {
        this.cached = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async load(): Promise<EventStatus> {
    const graph = await this.db.read('status.snapshot', async (tx) => {
      const people = await tx.one<{ n: unknown }>(
        'MATCH (u:SystemUser)-[:SYSTEM_MEMBER_OF]->(:SystemBrain {brainId: $brainId}) RETURN count(DISTINCT u) AS n',
        { brainId: this.brainId },
      );
      const meetings = await tx.one<{ n: unknown }>('MATCH (m:Meeting) RETURN count(m) AS n');
      const discussed = await tx.one<{ n: unknown }>('MATCH (:Meeting)-[:DISCUSSED]->(i:Interest) RETURN count(DISTINCT i) AS n');
      const interests = await tx.query<{ name: unknown; n: unknown }>(
        `MATCH (i:Interest)<-[r]-()
         WHERE type(r) = 'INTERESTED_IN' OR type(r) = 'DISCUSSED'
         RETURN i.name AS name, count(r) AS n`,
      );
      const skills = await tx.query<{ name: unknown; n: unknown }>(
        'MATCH (p:Person)-[:HAS_SKILL]->(s:Skill) RETURN s.name AS name, count(DISTINCT p) AS n',
      );
      return { people, meetings, discussed, interests, skills };
    });

    return {
      generatedAt: new Date(this.now()).toISOString(),
      counters: {
        people: n(graph.people?.n),
        meetings: n(graph.meetings?.n),
        topicsDiscussed: n(graph.discussed?.n),
        matches: this.matchStore.count(),
      },
      topics: toCloud(graph.interests.map((r) => ({ name: r.name, weight: n(r.n) }))),
      skills: toCloud(graph.skills.map((r) => ({ name: r.name, weight: n(r.n) }))),
    };
  }
}
