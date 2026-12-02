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
  /** Topics that belong together: discussed in the same meeting, or shared interests of the same people. */
  graph: TopicGraph;
}

/** A link between two topics. `meetings`: meetings that discussed both; `people`: people interested in both. */
export type TopicLink = { source: string; target: string; meetings: number; people: number };
export type TopicGraph = { nodes: CloudWord[]; links: TopicLink[] };

export const MAX_GRAPH_LINKS = 36;
export const MAX_GRAPH_NODES = 24;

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

type PairRow = { a: unknown; b: unknown; n: number };

/**
 * Merge co-occurrence pairs (same spelling rules as the clouds), rank them
 * (a shared meeting counts double), and keep the strongest links among at most
 * MAX_GRAPH_NODES topics. Node weights come from the topic cloud when known.
 */
export function toGraph(meetingPairs: PairRow[], peoplePairs: PairRow[], topics: CloudWord[]): TopicGraph {
  const label = new Map<string, string>();
  const norm = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const text = v.trim().replace(/\s+/g, ' ');
    if (!text) return null;
    const key = text.toLowerCase();
    if (!label.has(key)) label.set(key, text);
    return key;
  };
  for (const t of topics) label.set(t.text.toLowerCase(), t.text);

  const pairs = new Map<string, { a: string; b: string; meetings: number; people: number }>();
  const add = (rows: PairRow[], field: 'meetings' | 'people') => {
    for (const row of rows) {
      const a = norm(row.a), b = norm(row.b);
      if (!a || !b || a === b || row.n <= 0) continue;
      const [x, y] = a < b ? [a, b] : [b, a];
      const id = `${x}\u0000${y}`;
      const pair = pairs.get(id) ?? { a: x, b: y, meetings: 0, people: 0 };
      pair[field] += row.n;
      pairs.set(id, pair);
    }
  };
  add(meetingPairs, 'meetings');
  add(peoplePairs, 'people');

  const ranked = [...pairs.values()].sort(
    (p, q) => q.meetings * 2 + q.people - (p.meetings * 2 + p.people) || (p.a + p.b).localeCompare(q.a + q.b),
  );
  const keep = new Set<string>();
  const links: TopicLink[] = [];
  for (const p of ranked) {
    if (links.length >= MAX_GRAPH_LINKS) break;
    const fresh = [p.a, p.b].filter((k) => !keep.has(k)).length;
    if (keep.size + fresh > MAX_GRAPH_NODES) continue;
    keep.add(p.a);
    keep.add(p.b);
    links.push({ source: label.get(p.a)!, target: label.get(p.b)!, meetings: p.meetings, people: p.people });
  }

  const cloudWeight = new Map(topics.map((t) => [t.text.toLowerCase(), t.weight]));
  const degree = new Map<string, number>();
  for (const l of links) for (const k of [l.source, l.target]) degree.set(k.toLowerCase(), (degree.get(k.toLowerCase()) ?? 0) + 1);
  const nodes = [...keep]
    .map((k) => ({ text: label.get(k)!, weight: cloudWeight.get(k) ?? degree.get(k) ?? 1 }))
    .sort((a, b) => b.weight - a.weight || a.text.localeCompare(b.text));
  return { nodes, links };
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
      // Topics discussed in the same meeting, and topics the same people are interested in.
      const meetingPairs = await tx.query<{ a: unknown; b: unknown; n: unknown }>(
        `MATCH (m:Meeting)-[:DISCUSSED]->(a:Interest), (m)-[:DISCUSSED]->(b:Interest)
         WHERE a.bb_id < b.bb_id
         RETURN a.name AS a, b.name AS b, count(DISTINCT m) AS n`,
      );
      const peoplePairs = await tx.query<{ a: unknown; b: unknown; n: unknown }>(
        `MATCH (p:Person)-[:INTERESTED_IN]->(a:Interest), (p)-[:INTERESTED_IN]->(b:Interest)
         WHERE a.bb_id < b.bb_id
         RETURN a.name AS a, b.name AS b, count(DISTINCT p) AS n`,
      );
      return { people, meetings, discussed, interests, skills, meetingPairs, peoplePairs };
    });

    const topics = toCloud(graph.interests.map((r) => ({ name: r.name, weight: n(r.n) })));
    const pairs = (rows: Array<{ a: unknown; b: unknown; n: unknown }>) => rows.map((r) => ({ a: r.a, b: r.b, n: n(r.n) }));
    return {
      generatedAt: new Date(this.now()).toISOString(),
      counters: {
        people: n(graph.people?.n),
        meetings: n(graph.meetings?.n),
        topicsDiscussed: n(graph.discussed?.n),
        matches: this.matchStore.count(),
      },
      topics,
      skills: toCloud(graph.skills.map((r) => ({ name: r.name, weight: n(r.n) }))),
      graph: toGraph(pairs(graph.meetingPairs), pairs(graph.peoplePairs), topics),
    };
  }
}
