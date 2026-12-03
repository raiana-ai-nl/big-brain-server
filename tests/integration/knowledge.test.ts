import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerDevice, USERS, type TestContext } from '../helpers/app.js';

type User = 'alice' | 'bob' | 'mallory';
const key = (name: string) => name.toLowerCase();

type Person = { id: string; name: string; skills?: string[]; interests?: string[] };

function profile(deviceId: string, person: Person, sequence = 1) {
  const skills = person.skills ?? [];
  const interests = person.interests ?? [];
  return {
    deviceId,
    batchId: `profile-${person.id}-${sequence}`,
    sequence,
    timestamp: '2026-12-03T10:00:00Z',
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
    sequence: 5,
    timestamp: '2026-12-03T11:00:00Z',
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

describe('interests, skills and the match count', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: User, payload: object) => ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload });
  const get = (user: User, url: string) => ctx.app.inject({ method: 'GET', url: `/api/v1${url}`, headers: auth(user) });
  const join = async (user: User, person: Person) => {
    const { deviceId } = await registerDevice(ctx.app, user, { personId: person.id });
    expect((await push(user, profile(deviceId, person))).statusCode).toBe(200);
    return deviceId;
  };

  it('lists every interest and skill with the number of people who have it', async () => {
    const alice = await join('alice', { id: 'alice-id', name: 'Alice Secretname', skills: ['Rust', 'Cypher'], interests: ['Graph RAG', 'Sailing'] });
    await join('bob', { id: 'bob-id', name: 'Bob Secretname', skills: ['Cypher'], interests: ['graph rag'] });
    await join('mallory', { id: 'mallory-id', name: 'Mallory Secretname', skills: ['cypher'] });
    // "Agents" is only discussed in a meeting: nobody has it on their profile.
    expect((await push('alice', meeting(alice, 'alice-id', ['Graph RAG', 'Agents']))).statusCode).toBe(200);
    // The same person syncing again does not count twice.
    expect((await push('alice', profile(alice, { id: 'alice-id', name: 'Alice Secretname', interests: ['Graph RAG'] }, 9))).statusCode).toBe(200);

    const interests = await get('mallory', '/interests');
    expect(interests.statusCode).toBe(200);
    expect(interests.json()).toEqual({
      interests: [
        { key: 'graph rag', name: expect.stringMatching(/^graph rag$/i), score: 2 },
        { key: 'sailing', name: 'Sailing', score: 1 },
        { key: 'agents', name: 'Agents', score: 0 },
      ],
    });

    const skills = await get('mallory', '/skills');
    expect(skills.statusCode).toBe(200);
    expect(skills.json()).toEqual({
      skills: [
        { key: 'cypher', name: expect.stringMatching(/^cypher$/i), score: 3 },
        { key: 'rust', name: 'Rust', score: 1 },
      ],
    });

    // Nothing in either answer points at a person.
    for (const body of [interests.body, skills.body]) {
      expect(body).not.toMatch(/Secretname|alice-id|bob-id|mallory-id|bb_|owner/i);
      for (const user of Object.values(USERS)) expect(body).not.toContain(user.uid);
    }
  });

  it('is empty on a fresh brain', async () => {
    await registerDevice(ctx.app, 'alice', { personId: 'alice-id' });
    expect((await get('alice', '/interests')).json()).toEqual({ interests: [] });
    expect((await get('alice', '/skills')).json()).toEqual({ skills: [] });
  });

  it("counts the caller's own matches", async () => {
    await join('alice', { id: 'alice-id', name: 'Alice', skills: ['Cypher'] });
    expect((await get('alice', '/matches/count')).json()).toEqual({ total: 0 });

    await join('bob', { id: 'bob-id', name: 'Bob', skills: ['Cypher'] });
    await join('mallory', { id: 'mallory-id', name: 'Mallory', skills: ['Knitting'] });

    expect((await get('alice', '/matches/count')).json()).toEqual({ total: 1 });
    expect((await get('bob', '/matches/count')).json()).toEqual({ total: 1 });
    expect((await get('mallory', '/matches/count')).json()).toEqual({ total: 0 });
  });

  it('needs a signed-in member', async () => {
    for (const url of ['/interests', '/skills', '/matches/count']) {
      expect((await ctx.app.inject({ method: 'GET', url: `/api/v1${url}` })).statusCode).toBe(401);
    }
  });
});
