import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, storedNodes, tempDir, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;
type Person = Omit<Parameters<typeof personBatch>[2], 'id' | 'name'>;
const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;

describe('deleting your data from Big Brain', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  async function start() {
    const dir = tempDir();
    const slotsPath = path.join(dir, 'slots.json');
    fs.writeFileSync(slotsPath, JSON.stringify({ venue: 'Hall', timezone: 'UTC', slots: [{ id: 'a', room: 'Room A', start: '2099-06-01T10:00', end: '2099-06-01T10:30' }] }));
    ctx = await createTestApp({ dbPath: path.join(dir, 'relate'), env: { MEETUP_SLOTS_PATH: slotsPath, MEETUP_MIN_SIZE: '2' } });
  }

  const call = (user: User, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const ids = async () => (await storedNodes(ctx.app)).map((n) => n.id).sort();
  const count = async (cypher: string, params: Record<string, string> = {}) =>
    Number((await ctx.app.services.db.read('test.count', (tx) => tx.one<{ n: unknown }>(cypher, params)))!.n);

  async function join(user: User, person: Person, batchId = 'b1') {
    const deviceId = `${user}-phone`;
    await registerDevice(ctx.app, user, { deviceId, personId: `${user}-id`, pushToken: token(user) });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, batchId, { id: `${user}-id`, name: user, ...person }))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  it('removes everything about the person, and leaves the others and what they share intact', async () => {
    await start();
    await join('alice', { skills: ['Neo4j', 'Rust'], interests: ['Sailing'], job: { company: 'Raiana', title: 'Engineer' } });
    await join('bob', { skills: ['Neo4j'], job: { company: 'Elsewhere', title: 'Designer' } });
    const [match] = (await call('alice', 'GET', '/matches')).json().matches;
    await call('alice', 'POST', `/matches/${match.id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${match.id}/decision`, { accept: true });
    await call('alice', 'POST', `/matches/${match.id}/messages`, { text: 'Hi Bob' });
    expect((await call('alice', 'GET', '/meetups')).json().meetups).toHaveLength(1);
    const before = (await call('alice', 'GET', '/brain/status')).json().graphVersion;

    const res = await call('alice', 'DELETE', '/me');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ devices: 1, matches: 1, meetups: 1, nodesKept: 1 });
    expect(res.json().nodesDeleted).toBeGreaterThanOrEqual(5);

    // Her own knowledge is gone; the skill Bob also has stays, and so does everything of Bob's.
    expect(await ids()).toEqual(['Company:elsewhere', 'Skill:neo4j', 'bob-id', 'bob-id:role:0']);
    // The account record stays, but no longer points at a profile; her phone and its push token are gone.
    expect(await count('MATCH (u:SystemUser {uid: $uid}) RETURN count(u) AS n', { uid: 'uid-alice' })).toBe(1);
    expect(await count('MATCH (u:SystemUser {uid: $uid}) WHERE u.personId IS NULL AND u.dataDeletedAt IS NOT NULL RETURN count(u) AS n', { uid: 'uid-alice' })).toBe(1);
    expect(await count('MATCH (:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(d:Device) RETURN count(d) AS n', { uid: 'uid-alice' })).toBe(0);
    expect(await count("MATCH (d:Device {deviceId: 'alice-phone'}) RETURN count(d) AS n")).toBe(0);
    expect(await count("MATCH (n:Knowledge {bb_id: 'Skill:neo4j'}) RETURN size(n.bb_owners) AS n")).toBe(1);
    expect(await count('MATCH ()-[r:MATCHED_WITH]->() RETURN count(r) AS n')).toBe(0);

    // Bob no longer has the match, the chat or her at his table; his own data and place are untouched.
    expect((await call('bob', 'GET', '/matches')).json().matches).toEqual([]);
    expect(ctx.app.services.matchStore.messages(match.id)).toEqual([]);
    expect((await call('bob', 'GET', '/meetups')).json().meetups).toMatchObject([{ people: 1 }]);
    expect((await call('bob', 'GET', '/brain/status')).json().graphVersion).toBeGreaterThan(before);
  });

  it('keeps only the name of a person someone else also sent, because they met', async () => {
    await start();
    await join('alice', { skills: ['Rust'], headline: 'alice, engineer, alice@example.com' });
    // Bob's phone sends Alice by name, as the end of his MET link.
    await registerDevice(ctx.app, 'bob', { deviceId: 'bob-phone', personId: 'bob-id' });
    const batch = personBatch('bob-phone', 'b1', { id: 'bob-id', name: 'bob', skills: ['Figma'] });
    batch.nodes.push({ id: 'alice-id', labels: ['Person'], properties: { name: 'alice' } } as never);
    batch.relationships.push({ type: 'MET', from: 'bob-id', to: 'alice-id' } as never);
    expect((await call('bob', 'POST', '/sync/push', batch)).statusCode).toBe(200);

    expect((await call('alice', 'DELETE', '/me')).statusCode).toBe(200);
    const alice = (await storedNodes(ctx.app)).find((n) => n.id === 'alice-id');
    expect(alice).toMatchObject({ labels: ['Person'], properties: { name: 'alice' } });
    expect(JSON.stringify(await storedNodes(ctx.app))).not.toMatch(/engineer|example\.com|Rust/);
    // Bob's own record that he met her is his, and stays.
    expect(await count('MATCH ()-[r:MET]->() RETURN count(r) AS n')).toBe(1);
  });

  it('lets the person start again afterwards, and is harmless to repeat', async () => {
    await start();
    await join('alice', { skills: ['Neo4j'] });
    expect((await call('alice', 'DELETE', '/me')).statusCode).toBe(200);
    const again = await call('alice', 'DELETE', '/me');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ nodesDeleted: 0, devices: 0, matches: 0 });
    // The old device is gone, so a push from it is refused until the phone registers again.
    expect((await call('alice', 'POST', '/sync/push', personBatch('alice-phone', 'b2', { id: 'alice-id', name: 'alice', skills: ['Neo4j'] }))).statusCode).toBe(404);
    await join('alice', { skills: ['Neo4j'] }, 'b3');
    expect(await ids()).toEqual(['Skill:neo4j', 'alice-id']);
  });

  it('needs a signed-in person and only ever deletes their own data', async () => {
    await start();
    await join('alice', { skills: ['Neo4j'] });
    expect((await ctx.app.inject({ method: 'DELETE', url: '/api/v1/me' })).statusCode).toBe(401);
    expect((await call('bob', 'DELETE', '/me')).json()).toMatchObject({ nodesDeleted: 0, devices: 0 });
    expect(await ids()).toEqual(['Skill:neo4j', 'alice-id']);
  });
});
