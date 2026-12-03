/**
 * Live demo feed for the status board recording. Every change goes through the public API,
 * exactly as phones do: each new participant is a real Firebase account that registers a
 * device (POST /api/v1/devices/register), pushes its graph (POST /api/v1/sync/push), and
 * accepts matches (POST /api/v1/matches/:id/decision, /met). Matches are found by the server.
 *
 *   npx tsx scripts/demo/live-feed.ts --dry-run          plan and print every tick, change nothing
 *   npx tsx scripts/demo/live-feed.ts                    prepare accounts, wait for Enter, run
 *   npx tsx scripts/demo/live-feed.ts --cleanup          delete the demo Firebase accounts
 *
 * Options: --ticks 8  --interval 10  --server https://localhost:8443  --seed 7  --no-wait
 *
 * The story: ticks 1-4 grow the event (new people, meetings, connections, the odd new skill or
 * topic). Tick 5 introduces the topic "Relate"; ticks 6-8 make it go viral until it is the top
 * topic. After the last viral tick the board is checked and, if needed, topped up so Relate is #1.
 *
 * Firebase: the Admin SDK uses ./secrets/firebase-service-account.json (or
 * GOOGLE_APPLICATION_CREDENTIALS); the web API key comes from FIREBASE_WEB_API_KEY or
 * ../BBServerTestClient/.env.local. Accounts get uids "demo-live-…" and e-mails @demo.braive.example.
 *
 * Reset for another take: stop the server, `npx tsx scripts/demo/seed-demo.ts`, start the server.
 * (The seeder removes every @demo.braive.example account from the graph, live ones included.)
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { cert, initializeApp } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '@relate/relate';
import {
  COMPANIES, DEMO_DOMAIN, INTERESTS, PERSONA_WEIGHTS, PHONES, REGIONS, ROLES, SKILLS, TARGETS, TITLES, slug,
  type Persona,
} from './seed-demo.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1]!.startsWith('--') ? process.argv[i + 1]! : fallback;
};
const flag = (name: string) => process.argv.includes(`--${name}`);
const DRY = flag('dry-run');
const TICKS = Math.max(8, Number(arg('ticks', '8')));
const INTERVAL_MS = Number(arg('interval', '10')) * 1000;
const SERVER = arg('server', 'https://localhost:8443').replace(/\/$/, '');
const RELATE_TICK = 5;
const VIRAL_TICKS = [6, 7, 8];
/** Relate's weight as a share of the top topic's weight after each tick from RELATE_TICK on. */
const RELATE_TARGET: Record<number, number> = { 6: 0.3, 7: 0.68, 8: 1.1 };

const NEW_SKILLS = ['DSPy', 'Polars', 'DuckDB', 'Ray', 'Graph Embeddings', 'Agent Orchestration', 'Evals Engineering', 'Mojo', 'Vector Indexing', 'Temporal'];
const NEW_TOPICS = ['Context Engineering', 'Agent Memory', 'Graph Foundation Models', 'Temporal Knowledge Graphs', 'Evals as Code', 'On-device LLMs', 'Graph-native Agents', 'Semantic Caching', 'Knowledge Graph Embeddings', 'AI Act Compliance'];
const RELATE = 'Relate';
const RELATE_TITLES = ['Hands-on with Relate', 'Relate: a graph database in your pocket', 'Why everyone is talking about Relate', 'Porting our knowledge graph to Relate', 'Relate × GraphRAG', 'Relate deep-dive', 'Relate office hours', 'Embedded Cypher with Relate', 'Relate on the phone, Big Brain in the middle', 'First impressions of Relate'];

// ---------------------------------------------------------------------------- randomness

let rngState = Number(arg('seed', String(Date.now() % 1_000_000)));
const rnd = (): number => {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
const chance = (p: number) => rnd() < p;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
function zipf<T>(pool: readonly T[], k: number, skew = 0.85): T[] {
  const items = pool.map((v, i) => ({ v, w: 1 / Math.pow(i + 1, skew) }));
  const out: T[] = [];
  while (out.length < k && items.length) {
    let r = rnd() * items.reduce((s, x) => s + x.w, 0);
    const idx = items.findIndex((x) => (r -= x.w) <= 0);
    out.push(items.splice(idx < 0 ? items.length - 1 : idx, 1)[0]!.v);
  }
  return out;
}
function persona(): Persona {
  let r = rnd() * PERSONA_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  for (const [p, w] of PERSONA_WEIGHTS) if ((r -= w) <= 0) return p;
  return 'ai';
}
const keyOf = (name: string) => name.toLowerCase();

// ---------------------------------------------------------------------------- the world as the script sees it

type Person = {
  personId: string; name: string; uid: string | null; live: boolean; persona: Persona;
  /** A real account (not demo): never put in demo meetings. */
  real?: boolean;
  skills: Set<string>; interests: Set<string>; languages: Set<string>;
  // live people only
  email?: string; deviceId?: string; token?: string; platform?: 'ios' | 'android'; registered?: boolean; sequence?: number;
};

class World {
  people: Person[] = [];
  names = new Set<string>();
  /** Interest weight as the board counts it: INTERESTED_IN + DISCUSSED, by lower-case name. */
  weights = new Map<string, number>();
  /** Skills and interests of real (non-demo) users: never given to demo people, so no push reaches a real phone. */
  forbidden = new Set<string>();
  existingSkills = new Set<string>();
  existingInterests = new Set<string>();
  matchedPairs = new Set<string>();
  meetings = 0;
  matches = 0;
  nameOf = new Map<string, string>();

  load(): void {
    const conn = Database.open(path.join(ROOT, 'data/relate'), { readOnly: true }).connect();
    const rows = <T>(q: string) => conn.query(q).rows as T[];
    for (const r of rows<{ id: string; name: string; uid: string | null; email: string | null; s: string[]; i: string[]; l: string[] }>(
      `MATCH (p:Person)
       OPTIONAL MATCH (u:SystemUser {personId: p.bb_id})
       OPTIONAL MATCH (p)-[:HAS_SKILL]->(s:Skill) WITH p, u, collect(s.bb_id) AS s
       OPTIONAL MATCH (p)-[:INTERESTED_IN]->(i:Interest) WITH p, u, s, collect(i.bb_id) AS i
       OPTIONAL MATCH (p)-[:SPEAKS]->(l:Language)
       RETURN p.bb_id AS id, p.name AS name, u.uid AS uid, u.email AS email, s, i, collect(l.bb_id) AS l`,
    )) {
      const demo = typeof r.email === 'string' && r.email.endsWith(`@${DEMO_DOMAIN}`);
      if (!demo) for (const id of [...r.s, ...r.i]) this.forbidden.add(id);
      this.names.add(r.name);
      this.people.push({ personId: r.id, name: r.name, uid: r.uid, live: false, real: !demo, persona: 'ai', skills: new Set(r.s), interests: new Set(r.i), languages: new Set(r.l) });
    }
    for (const r of rows<{ id: string; name: string }>('MATCH (s:Skill) RETURN s.bb_id AS id, s.name AS name')) this.existingSkills.add(r.id), this.nameOf.set(r.id, r.name);
    for (const r of rows<{ id: string; name: string }>('MATCH (s:Interest) RETURN s.bb_id AS id, s.name AS name')) this.existingInterests.add(r.id), this.nameOf.set(r.id, r.name);
    for (const r of rows<{ name: string; n: number }>(
      `MATCH (i:Interest)<-[r]-() WHERE type(r) = 'INTERESTED_IN' OR type(r) = 'DISCUSSED' RETURN i.name AS name, count(r) AS n`,
    )) this.weights.set(keyOf(r.name), (this.weights.get(keyOf(r.name)) ?? 0) + Number(r.n));
    this.meetings = Number((rows<{ n: number }>('MATCH (m:Meeting) RETURN count(m) AS n')[0])!.n);
    const sqlite = new DatabaseSync(path.join(ROOT, 'data/matches.sqlite'), { readOnly: true });
    for (const r of sqlite.prepare('SELECT pair_key FROM matches').all() as { pair_key: string }[]) this.matchedPairs.add(r.pair_key);
    this.matches = this.matchedPairs.size;
    sqlite.close();
  }

  top(exclude?: string): { name: string; weight: number } {
    let best = { name: '', weight: 0 };
    for (const [k, w] of this.weights) if (k !== exclude && w > best.weight) best = { name: k, weight: w };
    return best;
  }
  weight(name: string): number { return this.weights.get(keyOf(name)) ?? 0; }
  bump(name: string, by = 1): void { this.weights.set(keyOf(name), this.weight(name) + by); }

  /** The matches the server will create when this person pushes: every account sharing a skill or interest. */
  newMatchesFor(p: Person): Person[] {
    if (!p.uid) return [];
    return this.people.filter((q) => {
      if (q === p || !q.uid || (q.live && !q.registered)) return false;
      const key = [p.uid!, q.uid].sort().join('|');
      if (this.matchedPairs.has(key)) return false;
      for (const s of p.skills) if (q.skills.has(s)) return true;
      for (const i of p.interests) if (q.interests.has(i)) return true;
      return false;
    });
  }
}

// ---------------------------------------------------------------------------- actions (dry or for real)

type SyncNode = { id: string; labels: string[]; properties?: Record<string, unknown> };
type SyncRel = { type: string; from: string; to: string; properties?: Record<string, unknown> };
type Batch = { nodes: SyncNode[]; relationships: SyncRel[] };

const keyed = (label: string, name: string): SyncNode => ({ id: `${label}:${keyOf(name)}`, labels: [label], properties: { key: keyOf(name), name } });

class Api {
  private auth!: Auth;
  private apiKey = '';
  constructor(private readonly dry: boolean) {}

  async init(): Promise<void> {
    if (this.dry) return;
    const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS ?? path.join(ROOT, 'secrets/firebase-service-account.json');
    const app = initializeApp({ credential: cert(JSON.parse(fs.readFileSync(credPath, 'utf8'))) }, 'demo-live-feed');
    this.auth = getAuth(app);
    this.apiKey = process.env.FIREBASE_WEB_API_KEY ?? '';
    if (!this.apiKey) {
      const envLocal = path.join(ROOT, '../BBServerTestClient/.env.local');
      const m = fs.existsSync(envLocal) ? /^NEXT_PUBLIC_FIREBASE_API_KEY=(.*)$/m.exec(fs.readFileSync(envLocal, 'utf8')) : null;
      this.apiKey = m?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
    }
    if (!this.apiKey) throw new Error('No Firebase web API key: set FIREBASE_WEB_API_KEY');
  }

  /** signIn with retries: Google's sign-in service throttles bursts ("The service is currently unavailable"). */
  async signInRetrying(p: Person, attempts = 6): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.signIn(p);
        return true;
      } catch (err) {
        if (attempt >= attempts) {
          console.warn(`\n  skipping ${p.name}: ${err instanceof Error ? err.message : err}`);
          return false;
        }
        await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1) + Math.floor(rnd() * 500)));
      }
    }
  }

  /** Creates (or reuses) the Firebase account and signs it in, like the app does. */
  async signIn(p: Person): Promise<void> {
    if (this.dry) { p.token = 'dry'; return; }
    try {
      await this.auth.createUser({ uid: p.uid!, email: p.email, emailVerified: true, displayName: p.name });
    } catch (err: any) {
      if (err?.code !== 'auth/uid-already-exists' && err?.code !== 'auth/email-already-exists') throw err;
    }
    const custom = await this.auth.createCustomToken(p.uid!);
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${this.apiKey}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: custom, returnSecureToken: true }),
    });
    const body = (await res.json()) as { idToken?: string; error?: { message?: string } };
    if (!body.idToken) throw new Error(`Sign-in failed for ${p.name}: ${body.error?.message ?? res.status}`);
    p.token = body.idToken;
  }

  /**
   * Back-pressure, as a well-behaved phone would: a push with many new matches makes the server queue one
   * notification read per match, so wait until its database queue has room before sending the next request.
   */
  async waitForQueue(maxMs = 30_000): Promise<void> {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      try {
        const r = (await (await fetch(`${SERVER}/ready`)).json()) as { queue?: { waiting: number; running: number }; notificationsInFlight?: number };
        if ((r.queue?.waiting ?? 0) + (r.queue?.running ?? 0) < 10 && (r.notificationsInFlight ?? 0) < 5) return;
      } catch {
        return; // no readiness info: just try the request
      }
      await new Promise((res) => setTimeout(res, 150));
    }
  }

  async call<T = unknown>(p: Person, method: string, url: string, body?: unknown): Promise<T> {
    if (this.dry) return undefined as T;
    for (let attempt = 1; ; attempt++) {
      await this.waitForQueue();
      const res = await fetch(`${SERVER}/api/v1${url}`, {
        method,
        headers: { authorization: `Bearer ${p.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (res.status === 503 && attempt < 10) {
        // QUEUE_FULL / NOT_READY: retry after what the server asks (resending a sync batch is harmless).
        const wait = Number(res.headers.get('retry-after') ?? '1') * 1000;
        await new Promise((r) => setTimeout(r, Math.min(Math.max(wait, 300), 5000)));
        continue;
      }
      if (!res.ok) throw new Error(`${method} ${url} as ${p.name}: ${res.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : undefined) as T;
    }
  }

  register(p: Person) {
    return this.call(p, 'POST', '/devices/register', { deviceId: p.deviceId, name: pick(PHONES[p.platform!]), platform: p.platform, appVersion: '1.0.0', personId: p.personId });
  }
  push(p: Person, batch: Batch) {
    p.sequence = Math.max((p.sequence ?? 0) + 1, Date.now());
    return this.call(p, 'POST', '/sync/push', {
      deviceId: p.deviceId, batchId: `live-${p.sequence}-${hex(4)}`, sequence: p.sequence, timestamp: new Date().toISOString(),
      source: { app: 'big-brain', appVersion: '1.0.0', platform: p.platform! }, ...batch,
    });
  }
  async matches(p: Person): Promise<Array<{ id: string; status: string; myDecision: string; personName: string | null; met: boolean }>> {
    const r = await this.call<any>(p, 'GET', '/matches');
    return Array.isArray(r) ? r : (r?.matches ?? []);
  }
  decide(p: Person, matchId: string, accept: boolean) { return this.call(p, 'POST', `/matches/${matchId}/decision`, { accept }); }
  met(p: Person, other: Person) { return this.call(p, 'POST', '/met', { personId: other.personId }); }

  async status(): Promise<{ counters: Record<string, number>; topics: Array<{ text: string; weight: number }> } | null> {
    if (this.dry) return null;
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.waitForQueue(10_000);
      const res = await fetch(`${SERVER}/status.json`).catch(() => null);
      if (res?.ok) return (await res.json()) as any;
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  }

  async cleanup(): Promise<number> {
    let removed = 0;
    let pageToken: string | undefined;
    do {
      const page = await this.auth.listUsers(1000, pageToken);
      const uids = page.users.filter((u: any) => u.uid.startsWith('demo-live-') && (u.email ?? '').endsWith(`@${DEMO_DOMAIN}`)).map((u: any) => u.uid);
      if (uids.length) removed += (await this.auth.deleteUsers(uids)).successCount;
      pageToken = page.pageToken;
    } while (pageToken);
    return removed;
  }
}

// ---------------------------------------------------------------------------- generating people and meetings

const ENGLISH_SHARE = 0.6;
function newPerson(w: World, tick: number, relateFan: boolean): Person {
  const regions = Object.entries(REGIONS);
  const [regionKey, region] = chance(ENGLISH_SHARE) ? (['english', REGIONS.english!] as const) : pick(regions.filter(([k]) => k !== 'english'));
  let name = '';
  for (let i = 0; i < 200 && (!name || w.names.has(name)); i++) name = `${pick(region.first)} ${pick(region.last)}`;
  w.names.add(name);
  const p1 = persona();
  const p2 = chance(0.5) ? persona() : null;
  const allowed = (id: string) => !w.forbidden.has(id);
  const skills = new Set([...zipf(SKILLS[p1], int(2, 5)), ...(p2 && p2 !== p1 ? zipf(SKILLS[p2], 1) : [])].map((s) => `Skill:${keyOf(s)}`).filter(allowed));
  if (chance(0.35)) for (const s of zipf(NEW_SKILLS, int(1, 2), 0.3)) skills.add(`Skill:${keyOf(s)}`);
  const interests = new Set([...zipf(INTERESTS[p1], int(2, 4)), ...(p2 && p2 !== p1 ? zipf(INTERESTS[p2], 1) : [])].map((s) => `Interest:${keyOf(s)}`).filter(allowed));
  if (chance(0.25)) interests.add(`Interest:${keyOf(pick(NEW_TOPICS))}`);
  if (relateFan) {
    interests.add(`Interest:${keyOf(RELATE)}`);
    if (chance(0.45)) skills.add(`Skill:${keyOf(RELATE)}`);
  }
  const languages = new Set(['Language:english', ...(region.langs[0] ? [`Language:${keyOf(region.langs[0])}`] : [])]);
  const platform = chance(0.68) ? 'ios' : 'android';
  const s = slug(name);
  const person: Person = {
    personId: `${s}-${hex(6)}`, name, uid: `demo-live-${s}-${hex(4)}`, live: true, persona: p1,
    skills, interests, languages, email: `${s.replace(/-/g, '.')}.${hex(3)}@${DEMO_DOMAIN}`,
    deviceId: `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`, platform, registered: false,
  };
  (person as any).profile = {
    headline: `${pick(ROLES[p1])} at ${pick(COMPANIES)}`, location: pick(region.cities), target: pick(TARGETS), regionKey, tick,
    langs: ['English', ...region.langs.slice(0, 1)],
  };
  return person;
}

function profileBatch(p: Person, w: World): Batch {
  const prof = (p as any).profile as { headline: string; location: string; target: string };
  const nodes: SyncNode[] = [{
    id: p.personId, labels: ['Person'],
    properties: { name: p.name, email: p.email!, headline: prof.headline, location: prof.location, ownerUid: p.uid!, linkedinUrl: `https://www.linkedin.com/in/${slug(p.name)}-demo` },
  }];
  const rels: SyncRel[] = [];
  const named = (id: string) => w.nameOf.get(id) ?? [...NEW_SKILLS, ...NEW_TOPICS, RELATE].find((n) => id.endsWith(`:${keyOf(n)}`)) ?? id.split(':')[1]!;
  for (const id of p.skills) nodes.push(keyed('Skill', named(id))), rels.push({ type: 'HAS_SKILL', from: p.personId, to: id });
  for (const id of p.interests) nodes.push(keyed('Interest', named(id))), rels.push({ type: 'INTERESTED_IN', from: p.personId, to: id });
  ((p as any).profile.langs as string[]).forEach((lang, i) => {
    nodes.push(keyed('Language', lang));
    rels.push({ type: 'SPEAKS', from: p.personId, to: `Language:${keyOf(lang)}`, properties: { proficiency: i === 0 ? 'Full Professional' : 'Native or Bilingual' } });
  });
  nodes.push(keyed('Target', prof.target));
  rels.push({ type: 'HAS_TARGET', from: p.personId, to: `Target:${keyOf(prof.target)}` });
  return { nodes, relationships: rels };
}

/** A meeting the organiser's phone recorded: who was there and what they talked about. */
function meetingBatch(w: World, organiser: Person, opts: { relate: boolean; newTopicChance: number }): { batch: Batch; topics: string[]; attendees: Person[] } {
  const size = pick([2, 2, 3, 3, 3, 4, 4, 5]);
  const attendees = new Set<Person>([organiser]);
  const pool = w.people.filter((p) => p.uid && !p.real && (!p.live || p.registered));
  while (attendees.size < size) attendees.add(pick(pool));
  const group = [...attendees];
  // Topics: what the group cares about (never a real user's interests), ranked.
  const counts = new Map<string, number>();
  for (const p of group) for (const i of p.interests) if (!w.forbidden.has(i) && i !== `Interest:${keyOf(RELATE)}`) counts.set(i, (counts.get(i) ?? 0) + 1 + rnd());
  let topics = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, int(2, 4)).map(([id]) => w.nameOf.get(id) ?? id.split(':')[1]!);
  if (opts.relate) {
    // A Relate meeting is about Relate; at most one side topic, and never one of today's top two.
    const leaders = [...w.weights.entries()].filter(([k]) => k !== keyOf(RELATE)).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => k);
    const side = topics.filter((t) => !leaders.includes(keyOf(t)));
    topics = [RELATE, ...(chance(0.5) && side[0] ? [side[0]] : [])];
  }
  if (chance(opts.newTopicChance)) topics.push(...zipf(NEW_TOPICS, int(1, 2), 0.3).filter((t) => !topics.includes(t)));
  const now = Date.now();
  const durationMs = int(6, 40) * 60_000;
  const id = `${organiser.personId}:meeting:${Math.floor(now / 1000).toString(36)}-${hex(6)}`;
  const title = opts.relate ? pick(RELATE_TITLES) : pick(TITLES)(topics[0]!, topics[1] ?? topics[0]!);
  const nodes: SyncNode[] = [
    { id, labels: ['Meeting'], properties: { title, startedAt: new Date(now - durationMs - 60_000).toISOString(), endedAt: new Date(now - 60_000).toISOString(), durationMs, languages: ['en'] } },
    ...topics.map((t) => keyed('Interest', t)),
  ];
  const relationships: SyncRel[] = [
    { type: 'ORGANISED', from: organiser.personId, to: id },
    ...group.map((p) => ({ type: 'ATTENDED', from: p.personId, to: id })),
    ...topics.map((t, i) => ({ type: 'DISCUSSED', from: id, to: `Interest:${keyOf(t)}`, properties: { rank: i + 1, frequency: Math.max(1, 5 - i + int(0, 2)), depth: int(1, 5) } })),
  ];
  return { batch: { nodes, relationships }, topics, attendees: group };
}

// ---------------------------------------------------------------------------- one tick

type TickPlan = { people: number; meetings: number; relateFans: number; catchOn: number; relateMeetings: number };
function planTick(tick: number, w: World, liveTop: number | null): TickPlan {
  const base: TickPlan = { people: int(2, 4), meetings: int(4, 7), relateFans: 0, catchOn: 0, relateMeetings: 0 };
  if (tick < RELATE_TICK) return base;
  if (tick === RELATE_TICK) return { ...base, relateFans: 1, relateMeetings: 1 };
  const target = RELATE_TARGET[tick];
  const top = Math.max(liveTop ?? 0, w.top(keyOf(RELATE)).weight);
  if (target === undefined) return { ...base, relateFans: 1, relateMeetings: int(2, 4) }; // after the story: stay hot
  // Other topics grow this tick too (by roughly the meetings that also discuss them): aim above that.
  const need = Math.max(0, Math.ceil(target * (top + 4 + base.meetings)) - w.weight(RELATE));
  const live = w.people.filter((p) => p.live && p.registered && !p.interests.has(`Interest:${keyOf(RELATE)}`)).length;
  const relateFans = Math.min(need, 2 + Math.floor(need * 0.08));
  const catchOn = Math.min(live, Math.floor((need - relateFans) * 0.35));
  const relateMeetings = Math.max(1, need - relateFans - catchOn);
  return { people: base.people + relateFans, meetings: base.meetings, relateFans, catchOn, relateMeetings };
}

async function runTick(tick: number, w: World, api: Api, prepared: Person[]): Promise<string> {
  const before = { people: w.people.filter((p) => p.uid).length, meetings: w.meetings, matches: w.matches };
  const live = await api.status();
  const liveTop = live ? Math.max(...live.topics.filter((t) => keyOf(t.text) !== keyOf(RELATE)).map((t) => t.weight)) : null;
  const plan = planTick(tick, w, liveTop);
  const notes: string[] = [];

  // 1. New people join: register the phone, then push their profile. The server finds their matches.
  const fans = plan.relateFans;
  const joiners = prepared.splice(0, plan.people);
  for (const [i, p] of joiners.entries()) {
    if (i < fans) {
      p.interests.add(`Interest:${keyOf(RELATE)}`);
      if (chance(0.45)) p.skills.add(`Skill:${keyOf(RELATE)}`);
    }
    await api.register(p);
    p.registered = true;
    w.people.push(p);
    const found = w.newMatchesFor(p);
    await api.push(p, profileBatch(p, w));
    for (const q of found) w.matchedPairs.add([p.uid!, q.uid!].sort().join('|'));
    w.matches += found.length;
    for (const id of [...p.skills, ...p.interests]) {
      if (!w.existingSkills.has(id) && !w.existingInterests.has(id)) notes.push(`new ${id.split(':')[0]!.toLowerCase()} "${id.split(':')[1]}"`);
      (id.startsWith('Skill:') ? w.existingSkills : w.existingInterests).add(id);
    }
    for (const id of p.interests) w.bump(w.nameOf.get(id) ?? id.split(':')[1]!);
  }

  // 2. People who joined earlier catch on to Relate: their phones push the new interest.
  if (plan.catchOn > 0) {
    const catching = w.people.filter((p) => p.live && p.registered && !p.interests.has(`Interest:${keyOf(RELATE)}`)).slice(0, plan.catchOn);
    for (const p of catching) {
      p.interests.add(`Interest:${keyOf(RELATE)}`);
      const found = w.newMatchesFor(p);
      await api.push(p, { nodes: [keyed('Interest', RELATE)], relationships: [{ type: 'INTERESTED_IN', from: p.personId, to: `Interest:${keyOf(RELATE)}` }] });
      for (const q of found) w.matchedPairs.add([p.uid!, q.uid!].sort().join('|'));
      w.matches += found.length;
      w.bump(RELATE);
    }
  }

  // 3. Meetings, recorded and pushed by the organiser's phone. Several per phone go in one push.
  const organisers = w.people.filter((p) => p.live && p.registered);
  const perPhone = new Map<Person, Batch>();
  const total = plan.meetings + plan.relateMeetings;
  for (let m = 0; m < total; m++) {
    const relate = m < plan.relateMeetings;
    const organiser = relate ? pick(organisers.filter((p) => p.interests.has(`Interest:${keyOf(RELATE)}`)).concat(organisers).slice(0, Math.max(3, organisers.length))) : pick(organisers);
    const { batch, topics } = meetingBatch(w, organiser, { relate, newTopicChance: relate ? 0.05 : 0.2 });
    const into = perPhone.get(organiser) ?? { nodes: [], relationships: [] };
    into.nodes.push(...batch.nodes);
    into.relationships.push(...batch.relationships);
    perPhone.set(organiser, into);
    for (const t of topics) {
      if (!w.existingInterests.has(`Interest:${keyOf(t)}`) && t !== RELATE) notes.push(`new topic "${t}"`);
      w.existingInterests.add(`Interest:${keyOf(t)}`);
      w.nameOf.set(`Interest:${keyOf(t)}`, t);
      w.bump(t);
    }
    w.meetings++;
  }
  for (const [organiser, batch] of perPhone) {
    const seen = new Set<string>();
    batch.nodes = batch.nodes.filter((n) => !seen.has(n.id) && seen.add(n.id));
    await api.push(organiser, batch);
  }

  // 4. Connections: people accept some of their matches; two live people who both accepted also meet.
  let accepted = 0, met = 0;
  if (!DRY) {
    // A few people per tick: listing matches is a heavy read for someone with a hundred of them.
    const liveNames = new Set(w.people.filter((p) => p.live).map((p) => p.name));
    const recent = w.people.filter((p) => p.live && p.registered).slice(-8).sort(() => rnd() - 0.5).slice(0, 3);
    for (const p of recent) {
      const pending = (await api.matches(p))
        .filter((m) => m.myDecision === 'PENDING')
        .sort((a, b) => Number(liveNames.has(b.personName ?? '')) - Number(liveNames.has(a.personName ?? '')));
      for (const m of pending.slice(0, int(1, 3))) {
        const after = (await api.decide(p, m.id, true)) as { status?: string; met?: boolean };
        accepted++;
        if (after?.status === 'ACCEPTED' && chance(0.6)) {
          const other = w.people.find((q) => q.live && q.name === m.personName);
          if (other) {
            await api.met(p, other);
            const r = (await api.met(other, p)) as { met?: boolean };
            if (r?.met) met++;
          }
        }
      }
    }
  }

  const relateRank = [...w.weights.entries()].sort((a, b) => b[1] - a[1]).findIndex(([k]) => k === keyOf(RELATE)) + 1;
  const top = w.top();
  return [
    `+${w.people.filter((p) => p.uid).length - before.people} people, +${w.meetings - before.meetings} meetings, ~+${w.matches - before.matches} matches`,
    !DRY ? `${accepted} accepted, ${met} met` : '',
    tick >= RELATE_TICK ? `Relate ${w.weight(RELATE)} (#${relateRank}); top "${top.name}" ${top.weight}` : `top "${top.name}" ${top.weight}`,
    notes.length ? [...new Set(notes)].slice(0, 4).join(', ') : '',
  ].filter(Boolean).join(' | ');
}

/** After the last viral tick: make sure Relate really is the top topic on the board. */
async function ensureRelateOnTop(w: World, api: Api): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise((r) => setTimeout(r, DRY ? 0 : 4500)); // the board caches its snapshot for 4 s
    const live = await api.status();
    const topics = live?.topics ?? [...w.weights].map(([text, weight]) => ({ text, weight }));
    const relate = topics.find((t) => keyOf(t.text) === keyOf(RELATE))?.weight ?? 0;
    const other = Math.max(...topics.filter((t) => keyOf(t.text) !== keyOf(RELATE)).map((t) => t.weight));
    if (relate > other * 1.05) return void console.log(`  ✓ Relate is the top topic (${relate} vs ${other})`);
    const missing = Math.ceil(other * 1.1) - relate;
    console.log(`  topping up Relate by ${missing} (${relate} vs ${other})`);
    const organisers = w.people.filter((p) => p.live && p.registered);
    const perPhone = new Map<Person, Batch>();
    for (let m = 0; m < missing; m++) {
      const o = pick(organisers);
      const { batch } = meetingBatch(w, o, { relate: true, newTopicChance: 0 });
      const into = perPhone.get(o) ?? { nodes: [], relationships: [] };
      into.nodes.push(...batch.nodes); into.relationships.push(...batch.relationships);
      perPhone.set(o, into);
      w.bump(RELATE); w.meetings++;
    }
    for (const [o, batch] of perPhone) {
      const seen = new Set<string>();
      batch.nodes = batch.nodes.filter((n) => !seen.has(n.id) && seen.add(n.id));
      await api.push(o, batch);
    }
  }
}

// ---------------------------------------------------------------------------- main

async function main(): Promise<void> {
  // The server's certificate comes from the project's own root CA: trust exactly that CA (Node reads it at start-up).
  const rootCa = path.join(ROOT, 'certs/rootCA.pem');
  if (!DRY && !process.env.NODE_EXTRA_CA_CERTS && fs.existsSync(rootCa)) {
    const child = spawnSync(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: rootCa } });
    process.exit(child.status ?? 1);
  }
  const api = new Api(DRY);
  if (flag('cleanup')) {
    await api.init();
    console.log(`Deleted ${await api.cleanup()} demo Firebase accounts.`);
    return;
  }
  const w = new World();
  w.load();
  console.log(`Graph now: ${w.people.length} people, ${w.meetings} meetings, ${w.matches} matches; top topic "${w.top().name}" ${w.top().weight}.`);
  if (!DRY) {
    const s = await fetch(`${SERVER}/status.json`).then((r) => r.json() as any).catch(() => null);
    if (!s) throw new Error(`The server does not answer at ${SERVER}/status.json`);
    if (s.counters.people !== w.people.filter((p) => p.uid).length) {
      console.warn(`Note: the board shows ${s.counters.people} people, the snapshot ${w.people.filter((p) => p.uid).length}. Fine if you pushed in between.`);
    }
  }

  // Prepare every account up front, so the ticks themselves are quick.
  await api.init();
  // The story uses about 50 newcomers over 8 ticks; a few more as headroom.
  let prepared: Person[] = Array.from({ length: TICKS * 4 + 40 }, (_, i) => newPerson(w, i, false));
  if (!DRY) {
    process.stdout.write(`Signing in ${prepared.length} demo accounts with Firebase (a few at a time, to stay under Google's rate limit)`);
    const ok = new Set<Person>();
    for (let i = 0; i < prepared.length; i += 3) {
      const group = prepared.slice(i, i + 3);
      const results = await Promise.all(group.map((p) => api.signInRetrying(p)));
      group.forEach((p, j) => results[j] && ok.add(p));
      process.stdout.write('.');
      await new Promise((r) => setTimeout(r, 400));
    }
    prepared = prepared.filter((p) => ok.has(p));
    console.log(` done: ${prepared.length} signed in.`);
    if (prepared.length < 50) console.warn('Fewer than 50 accounts signed in: the viral ticks may run out of newcomers (they still work, with fewer new people).');
  }
  for (const p of prepared) p.registered = false;

  if (!DRY && !flag('no-wait')) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await rl.question(`Ready: ${TICKS} ticks every ${INTERVAL_MS / 1000} s against ${SERVER}. Start recording, then press Enter… `);
    rl.close();
  }

  const start = Date.now();
  for (let tick = 1; tick <= TICKS; tick++) {
    const due = start + (tick - 1) * INTERVAL_MS;
    if (!DRY && Date.now() < due) await new Promise((r) => setTimeout(r, due - Date.now()));
    const t0 = Date.now();
    const label = tick === RELATE_TICK ? ' (Relate appears)' : VIRAL_TICKS.includes(tick) ? ' (Relate goes viral)' : '';
    const summary = await runTick(tick, w, api, prepared);
    console.log(`Tick ${tick}${label}: ${summary}${DRY ? '' : ` [${Date.now() - t0} ms]`}`);
    if (tick === VIRAL_TICKS[VIRAL_TICKS.length - 1]) await ensureRelateOnTop(w, api);
  }
  const s = await api.status();
  if (s) console.log(`Board: ${JSON.stringify(s.counters)}; top topics: ${s.topics.slice(0, 5).map((t) => `${t.text} ${t.weight}`).join(', ')}`);
  console.log('Done.');
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
