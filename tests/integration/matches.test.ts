import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, USERS, type TestContext } from '../helpers/app.js';

const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;
type User = keyof typeof USERS;

const ALICE = { id: 'alice-id', name: 'Alice', skills: ['Neo4j', 'Rust'] };
const BOB = { id: 'bob-id', name: 'Bob', skills: ['Neo4j', 'Figma'] };
const MALLORY = { id: 'mallory-id', name: 'Mallory', skills: ['Cobol'] };

describe('matches', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const matchesOf = async (user: User) => (await call(user, 'GET', '/matches')).json().matches;
  const notified = () =>
    ctx.app.services.db.read('test.notified', (tx) =>
      tx.query<{ device: string; event: string; sentAt: string | null; receivedAt: string | null }>(
        `MATCH (d:Device)-[n:SYSTEM_NOTIFIED]->(:SystemMatch)
         RETURN d.deviceId AS device, n.event AS event, n.sentAt AS sentAt, n.receivedAt AS receivedAt ORDER BY device, event`,
      ),
    );

  /** Registers a phone for the person and pushes their graph; waits for the notifications. */
  async function join(user: User, person: typeof ALICE, options: { pushToken?: string; batchId?: string } = {}) {
    const deviceId = `${user}-phone`;
    await registerDevice(ctx.app, user, { deviceId, personId: person.id, ...(options.pushToken ? { pushToken: options.pushToken } : {}) });
    const res = await call(user, 'POST', '/sync/push', personBatch(deviceId, options.batchId ?? 'b1', person));
    expect(res.statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
    return deviceId;
  }

  it('matches two people who share a skill and notifies both, without personal data', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    expect(await matchesOf('alice')).toEqual([]);
    expect(ctx.push.sent).toHaveLength(0);

    await join('bob', BOB, { pushToken: token('bob') });
    const [mine] = await matchesOf('alice');
    expect(mine).toMatchObject({ status: 'PENDING', myDecision: 'PENDING', sharedSkills: ['Neo4j'], sharedInterests: [], person: null });
    expect((await matchesOf('bob'))[0].id).toBe(mine.id);

    expect(ctx.push.sent).toHaveLength(1);
    const [sent] = ctx.push.sent;
    expect(sent!.tokens.sort()).toEqual([token('alice'), token('bob')].sort());
    expect(sent!.payload).toEqual({
      event: 'MATCH_FOUND',
      data: { matchId: mine.id },
      alert: { title: 'Big Brain', body: 'You have a new match' },
    });
    expect(JSON.stringify(sent)).not.toMatch(/Alice|Bob|Neo4j/);
    expect(await notified()).toEqual([
      { device: 'alice-phone', event: 'MATCH_FOUND', sentAt: expect.any(String), receivedAt: null },
      { device: 'bob-phone', event: 'MATCH_FOUND', sentAt: expect.any(String), receivedAt: null },
    ]);
  });

  it('does not match people without a shared skill', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('mallory', MALLORY, { pushToken: token('mallory') });
    expect(await matchesOf('alice')).toEqual([]);
    expect(await matchesOf('mallory')).toEqual([]);
    expect(ctx.push.sent).toHaveLength(0);
  });

  it('keeps one match per pair and never notifies twice for it', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    await join('bob', BOB, { pushToken: token('bob'), batchId: 'b2' });
    await join('alice', { ...ALICE, skills: ['Neo4j', 'Rust', 'Figma'] }, { pushToken: token('alice'), batchId: 'b2' });

    const matches = await matchesOf('alice');
    expect(matches).toHaveLength(1);
    // A later push refreshes what they share.
    expect(matches[0].sharedSkills).toEqual(['Figma', 'Neo4j']);
    expect(ctx.push.sent).toHaveLength(1);
    expect(await notified()).toHaveLength(2);
  });

  it('records that a device confirmed receipt, for that device only', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    const [{ id }] = await matchesOf('alice');

    const res = await call('alice', 'POST', `/matches/${id}/received`, { deviceId: 'alice-phone', event: 'MATCH_FOUND' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ deviceId: 'alice-phone', event: 'MATCH_FOUND', receivedAt: expect.any(String) });
    // Confirming again keeps the first time.
    const again = await call('alice', 'POST', `/matches/${id}/received`, { deviceId: 'alice-phone', event: 'MATCH_FOUND' });
    expect(again.json().receivedAt).toBe(res.json().receivedAt);

    const records = await notified();
    expect(records.find((r) => r.device === 'alice-phone')!.receivedAt).toBe(res.json().receivedAt);
    expect(records.find((r) => r.device === 'bob-phone')!.receivedAt).toBeNull();

    // Somebody else's device, or an event that was never sent.
    expect((await call('alice', 'POST', `/matches/${id}/received`, { deviceId: 'bob-phone', event: 'MATCH_FOUND' })).statusCode).toBe(403);
    expect((await call('alice', 'POST', `/matches/${id}/received`, { deviceId: 'alice-phone', event: 'MATCH_ACCEPTED' })).statusCode).toBe(404);
  });

  it('reveals the other person only after both accept, and tells both once', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    const [{ id }] = await matchesOf('alice');

    const first = await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(first.json()).toMatchObject({ status: 'PENDING', myDecision: 'ACCEPTED', person: null });
    expect((await call('bob', 'GET', `/matches/${id}`)).json()).toMatchObject({ status: 'PENDING', myDecision: 'PENDING', person: null });

    const second = await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(second.json()).toMatchObject({
      status: 'ACCEPTED',
      person: { name: 'Alice', headline: "Alice's headline", skills: ['Neo4j', 'Rust'] },
    });
    expect((await call('alice', 'GET', `/matches/${id}`)).json().person).toEqual({
      name: 'Bob',
      headline: "Bob's headline",
      skills: ['Figma', 'Neo4j'],
      interests: [],
    });

    // Accepting again is harmless and sends nothing more.
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    await ctx.app.services.notifications.drain();
    const accepted = ctx.push.sent.filter((s) => s.payload.event === 'MATCH_ACCEPTED');
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.tokens.sort()).toEqual([token('alice'), token('bob')].sort());
    expect(JSON.stringify(accepted)).not.toMatch(/Alice|Bob|Neo4j/);
    expect((await notified()).filter((r) => r.event === 'MATCH_ACCEPTED')).toHaveLength(2);
  });

  it('keeps a declined match hidden for good, without telling the other person', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    const [{ id }] = await matchesOf('alice');

    expect((await call('bob', 'POST', `/matches/${id}/decision`, { accept: false })).json()).toMatchObject({ status: 'DECLINED', person: null });
    // Alice accepts: she still sees a pending match, and nobody is revealed or notified.
    expect((await call('alice', 'POST', `/matches/${id}/decision`, { accept: true })).json()).toMatchObject({ status: 'PENDING', person: null });
    expect((await call('bob', 'POST', `/matches/${id}/decision`, { accept: true })).statusCode).toBe(409);
    await ctx.app.services.notifications.drain();
    expect(ctx.push.sent.filter((s) => s.payload.event === 'MATCH_ACCEPTED')).toHaveLength(0);
  });

  it('hides a match from anyone who is not in it', async () => {
    await join('alice', ALICE);
    await join('bob', BOB);
    await join('mallory', MALLORY);
    const [{ id }] = await matchesOf('alice');
    expect((await call('mallory', 'GET', `/matches/${id}`)).statusCode).toBe(404);
    expect((await call('mallory', 'POST', `/matches/${id}/decision`, { accept: true })).statusCode).toBe(404);
    expect((await call('alice', 'GET', '/matches/unknown')).statusCode).toBe(404);
  });

  it('still creates the match when a phone has no push token, but records no send for it', async () => {
    await join('alice', ALICE);
    await join('bob', BOB, { pushToken: token('bob') });
    expect(await matchesOf('alice')).toHaveLength(1);
    expect((await notified()).map((r) => r.device)).toEqual(['bob-phone']);
  });

  it('records nothing as sent when delivery fails, and keeps the knowledge', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    ctx.push.failWith = new Error('FCM unavailable');
    await join('bob', BOB, { pushToken: token('bob') });
    expect(await matchesOf('bob')).toHaveLength(1);
    expect(await notified()).toEqual([]);
  });
});
