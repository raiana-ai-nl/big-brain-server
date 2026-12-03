import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_GRAPH_NODES, toCloud, toGraph } from '../../src/services/status.js';
import { auth, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

type User = 'alice' | 'bob' | 'mallory';
const key = (name: string) => name.toLowerCase();

function profile(deviceId: string, person: { id: string; name: string; skills?: string[]; interests?: string[] }) {
  const skills = person.skills ?? [];
  const interests = person.interests ?? [];
  return {
    deviceId,
    batchId: `profile-${person.id}`,
    sequence: 1,
    timestamp: '2026-12-02T10:00:00Z',
    nodes: [
      { id: person.id, labels: ['Person'], properties: { name: person.name } },
      ...skills.map((s) => ({ id: `Skill:${key(s)}`, labels: ['Skill'], properties: { name: s, key: key(s) } })),
      ...interests.map((i) => ({ id: `Interest:${key(i)}`, labels: ['Interest'], properties: { name: i, key: key(i) } })),
    ],
    relationships: [
      ...skills.map((s) => ({ type: 'HAS_SKILL', from: person.id, to: `Skill:${key(s)}` })),
      ...interests.map((i) => ({ type: 'INTERESTED_IN', from: person.id, to: `Interest:${key(i)}` })),
    ],
  };
}

function meeting(deviceId: string, personId: string, topics: string[]) {
  const id = `${personId}:meeting:m1`;
  return {
    deviceId,
    batchId: `meeting-${personId}`,
    sequence: 2,
    timestamp: '2026-12-02T11:00:00Z',
    nodes: [
      { id, labels: ['Meeting'], properties: { title: 'Meeting', durationMs: 60_000 } },
      ...topics.map((t) => ({ id: `Interest:${key(t)}`, labels: ['Interest'], properties: { name: t, key: key(t) } })),
    ],
    relationships: [
      { type: 'ORGANISED', from: personId, to: id },
      ...topics.map((t, i) => ({ type: 'DISCUSSED', from: id, to: `Interest:${key(t)}`, properties: { rank: i + 1, frequency: 3, depth: 4 } })),
    ],
  };
}

describe('public status board', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: User, payload: object) => ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload });
  const status = async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/status.json' });
    expect(res.statusCode).toBe(200);
    return res.json();
  };

  it('serves the page at / without authentication', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('status.json');
    expect(res.body).toContain('<title>Braive · Live</title>');
    expect(res.body).toContain('aria-label="Braive"');
    expect(res.body).not.toContain('<!--BRAIVE_MARK-->');
  });

  it('serves the Braive favicon', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/favicon.svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('image/svg+xml');
    expect(res.body).toContain('#12a07c');
  });

  it('is empty on a fresh brain', async () => {
    expect(await status()).toMatchObject({ counters: { people: 0, meetings: 0, topicsDiscussed: 0, matches: 0 }, topics: [], skills: [], graph: { nodes: [], links: [] } });
  });

  it('counts people, meetings, discussed topics and matches, and weighs the clouds', async () => {
    const join = async (user: User, person: Parameters<typeof profile>[1]) => {
      const { deviceId } = await registerDevice(ctx.app, user, { personId: person.id });
      expect((await push(user, profile(deviceId, person))).statusCode).toBe(200);
      return deviceId;
    };
    const alice = await join('alice', { id: 'alice-id', name: 'Alice', skills: ['Rust', 'Cypher'], interests: ['Graph RAG', 'Sailing'] });
    await join('bob', { id: 'bob-id', name: 'Bob', skills: ['Cypher'], interests: ['graph rag'] });
    await join('mallory', { id: 'mallory-id', name: 'Mallory', skills: ['cypher'] });
    expect((await push('alice', meeting(alice, 'alice-id', ['Graph RAG', 'Agents']))).statusCode).toBe(200);

    // The snapshot is cached for a few seconds: read it from a fresh service state.
    (ctx.app.services.status as unknown as { cached: null }).cached = null;
    const body = await status();
    expect(body.counters).toEqual({ people: 3, meetings: 1, topicsDiscussed: 2, matches: expect.any(Number) });
    expect(body.counters.matches).toBeGreaterThan(0);
    // Graph RAG: two people interested + one meeting discussed it.
    expect(body.topics[0]).toEqual({ text: 'Graph RAG', weight: 3 });
    expect(body.topics).toEqual(expect.arrayContaining([{ text: 'Agents', weight: 1 }, { text: 'Sailing', weight: 1 }]));
    expect(body.skills).toEqual([
      { text: 'Cypher', weight: 3 },
      { text: 'Rust', weight: 1 },
    ]);
    // Linked: discussed in the same meeting (strongest first), or shared interests of one person.
    expect(body.graph.links).toEqual([
      { source: 'Agents', target: 'Graph RAG', meetings: 1, people: 0 },
      { source: 'Graph RAG', target: 'Sailing', meetings: 0, people: 1 },
    ]);
    expect(body.graph.nodes).toEqual([
      { text: 'Graph RAG', weight: 3 },
      { text: 'Agents', weight: 1 },
      { text: 'Sailing', weight: 1 },
    ]);
  });
});

describe('toCloud', () => {
  it('merges spellings, keeps the heaviest first and caps the list', () => {
    const rows = [
      { name: 'Neo4j', weight: 2 },
      { name: 'neo4j ', weight: 1 },
      { name: 'Rust', weight: 4 },
      { name: null, weight: 9 },
      { name: 'Empty', weight: 0 },
    ];
    expect(toCloud(rows)).toEqual([
      { text: 'Rust', weight: 4 },
      { text: 'Neo4j', weight: 3 },
    ]);
    expect(toCloud(Array.from({ length: 80 }, (_, i) => ({ name: `w${i}`, weight: i + 1 })))).toHaveLength(50);
  });
});

describe('toGraph', () => {
  it('merges spellings, ranks shared meetings above shared people and caps the nodes', () => {
    const g = toGraph(
      [{ a: 'Neo4j', b: 'RAG', n: 1 }],
      [
        { a: 'neo4j', b: 'rag', n: 1 },
        { a: 'Coffee', b: 'Tea', n: 2 },
      ],
      [{ text: 'Neo4j', weight: 7 }],
    );
    expect(g.links).toEqual([
      { source: 'Neo4j', target: 'RAG', meetings: 1, people: 1 },
      { source: 'Coffee', target: 'Tea', meetings: 0, people: 2 },
    ]);
    expect(g.nodes[0]).toEqual({ text: 'Neo4j', weight: 7 });

    const star = Array.from({ length: 60 }, (_, i) => ({ a: 'hub', b: `t${i}`, n: 1 }));
    expect(toGraph(star, [], []).nodes.length).toBeLessThanOrEqual(MAX_GRAPH_NODES);
  });
});
