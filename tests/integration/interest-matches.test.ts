import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

type User = 'alice' | 'bob' | 'mallory';
const key = (name: string) => name.toLowerCase();

/** A person with skills and interests, the way the app sends them (shared nodes "Skill:<key>", "Interest:<key>"). */
function profile(deviceId: string, person: { id: string; name: string; skills?: string[]; interests?: string[] }) {
  const skills = person.skills ?? [];
  const interests = person.interests ?? [];
  return {
    deviceId,
    batchId: `profile-${person.id}-${Date.now()}`,
    sequence: 1,
    timestamp: '2026-12-02T10:00:00Z',
    nodes: [
      { id: person.id, labels: ['Person'], properties: { name: person.name, headline: `${person.name}'s headline` } },
      ...skills.map((s) => ({ id: `Skill:${key(s)}`, labels: ['Skill'], properties: { name: s, key: key(s) } })),
      ...interests.map((i) => ({ id: `Interest:${key(i)}`, labels: ['Interest'], properties: { name: i, key: key(i) } })),
    ],
    relationships: [
      ...skills.map((s) => ({ type: 'HAS_SKILL', from: person.id, to: `Skill:${key(s)}` })),
      ...interests.map((i) => ({ type: 'INTERESTED_IN', from: person.id, to: `Interest:${key(i)}` })),
    ],
  };
}

/** A meeting whose topics became interests, as src/features/meeting/meeting-graph.ts pushes it. */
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
      { type: 'ATTENDED', from: personId, to: id },
      ...topics.flatMap((t, i) => [
        { type: 'DISCUSSED', from: id, to: `Interest:${key(t)}`, properties: { rank: i + 1, frequency: 3, depth: 4 } },
        { type: 'INTERESTED_IN', from: personId, to: `Interest:${key(t)}` },
      ]),
    ],
  };
}

describe('matches on shared interests', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: User, payload: object) =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload });
  const matchesOf = async (user: User) =>
    (await ctx.app.inject({ method: 'GET', url: '/api/v1/matches', headers: auth(user) })).json().matches;
  const join = async (user: User, person: Parameters<typeof profile>[1]) => {
    const { deviceId } = await registerDevice(ctx.app, user, { personId: person.id });
    expect((await push(user, profile(deviceId, person))).statusCode).toBe(200);
    return deviceId;
  };

  it('matches two people who share only an interest', async () => {
    await join('alice', { id: 'alice-id', name: 'Alice', skills: ['Rust'], interests: ['Ontology'] });
    await join('bob', { id: 'bob-id', name: 'Bob', skills: ['Figma'], interests: ['Ontology', 'Sailing'] });
    await join('mallory', { id: 'mallory-id', name: 'Mallory', interests: ['Cobol'] });

    const [mine] = await matchesOf('alice');
    expect(mine).toMatchObject({ status: 'PENDING', sharedSkills: [], sharedInterests: ['Ontology'], person: null });
    expect((await matchesOf('bob'))[0].id).toBe(mine.id);
    expect(await matchesOf('mallory')).toEqual([]);
  });

  it('matches on a topic of a meeting', async () => {
    const aliceDevice = await join('alice', { id: 'alice-id', name: 'Alice', skills: ['Rust'] });
    await join('bob', { id: 'bob-id', name: 'Bob', interests: ['paper recycling'] });
    expect(await matchesOf('alice')).toEqual([]);

    expect((await push('alice', meeting(aliceDevice, 'alice-id', ['paper recycling', 'ontology']))).statusCode).toBe(200);
    const [match] = await matchesOf('alice');
    expect(match).toMatchObject({ sharedSkills: [], sharedInterests: ['paper recycling'] });
  });

  it('adds a newly shared interest to an existing skill match instead of creating a second one', async () => {
    const aliceDevice = await join('alice', { id: 'alice-id', name: 'Alice', skills: ['Neo4j'] });
    await join('bob', { id: 'bob-id', name: 'Bob', skills: ['Neo4j'], interests: ['ontology'] });
    const [before] = await matchesOf('alice');
    expect(before).toMatchObject({ sharedSkills: ['Neo4j'], sharedInterests: [] });

    await push('alice', meeting(aliceDevice, 'alice-id', ['ontology']));
    const after = await matchesOf('alice');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, sharedSkills: ['Neo4j'], sharedInterests: ['ontology'] });
    expect(ctx.push.sent.filter((s) => s.payload.event === 'MATCH_FOUND')).toHaveLength(0); // no tokens registered: nothing to send
  });

  it('shows the other person’s interests once both accepted', async () => {
    await join('alice', { id: 'alice-id', name: 'Alice', interests: ['Ontology'] });
    await join('bob', { id: 'bob-id', name: 'Bob', skills: ['Figma'], interests: ['Ontology', 'Sailing'] });
    const [{ id }] = await matchesOf('alice');
    const decide = (user: User) =>
      ctx.app.inject({ method: 'POST', url: `/api/v1/matches/${id}/decision`, headers: auth(user), payload: { accept: true } });
    await decide('bob');
    const res = await decide('alice');
    expect(res.json().person).toEqual({ name: 'Bob', headline: "Bob's headline", skills: ['Figma'], interests: ['Ontology', 'Sailing'] });
  });
});
