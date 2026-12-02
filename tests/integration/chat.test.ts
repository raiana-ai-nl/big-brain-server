import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;

const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;

describe('chat between two matched people', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const say = (user: User, id: string, text: string) => call(user, 'POST', `/matches/${id}/messages`, { text });
  const chatOf = async (user: User, id: string, after?: number) =>
    (await call(user, 'GET', `/matches/${id}/messages${after === undefined ? '' : `?after=${after}`}`)).json().messages as { id: number; mine: boolean; text: string }[];
  const messagePushes = () => ctx.push.sent.filter((s) => s.payload.event === 'MATCH_MESSAGE');

  async function join(user: User, skills: string[]) {
    const deviceId = `${user}-phone`;
    const person = { id: `${user}-id`, name: user, skills };
    await registerDevice(ctx.app, user, { deviceId, personId: person.id, pushToken: token(user) });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, 'b1', person))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  /** Alice and Bob share a skill and both accept. Returns their match id. */
  async function matched(): Promise<string> {
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    const id = (await call('alice', 'GET', '/matches')).json().matches[0].id as string;
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    await ctx.app.services.notifications.drain();
    return id;
  }

  it('opens only once both accepted', async () => {
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    const id = (await call('alice', 'GET', '/matches')).json().matches[0].id as string;
    expect((await say('alice', id, 'Hi')).statusCode).toBe(403);
    expect((await call('alice', 'GET', `/matches/${id}/messages`)).statusCode).toBe(403);

    // One yes is not enough, for either side.
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    expect((await say('alice', id, 'Hi')).statusCode).toBe(403);
    expect((await say('bob', id, 'Hi')).statusCode).toBe(403);

    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    const sent = await say('alice', id, 'Hi');
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ mine: true, text: 'Hi', sentAt: expect.any(String) });
  });

  it('shows each person the same chat, in order, from their own side', async () => {
    const id = await matched();
    await say('alice', id, 'Hi Bob, shall we meet at the coffee bar?');
    await say('bob', id, '  Yes, in ten minutes  ');
    await say('alice', id, 'See you there');

    expect((await chatOf('alice', id)).map((m) => [m.mine, m.text])).toEqual([
      [true, 'Hi Bob, shall we meet at the coffee bar?'],
      [false, 'Yes, in ten minutes'],
      [true, 'See you there'],
    ]);
    expect((await chatOf('bob', id)).map((m) => m.mine)).toEqual([false, true, false]);
    // No account ids in what the phones get.
    expect(JSON.stringify(await chatOf('bob', id))).not.toMatch(/uid-/);
  });

  it('returns only newer messages when asked for those after an id', async () => {
    const id = await matched();
    await say('alice', id, 'one');
    const [first] = await chatOf('bob', id);
    expect(await chatOf('bob', id, first!.id)).toEqual([]);
    await say('alice', id, 'two');
    await say('bob', id, 'three');
    expect((await chatOf('bob', id, first!.id)).map((m) => m.text)).toEqual(['two', 'three']);
  });

  it('pushes a signal to the other person only, without the text', async () => {
    const id = await matched();
    await say('alice', id, 'A secret plan for lunch');
    await ctx.app.services.notifications.drain();

    expect(messagePushes()).toHaveLength(1);
    expect(messagePushes()[0]!.tokens).toEqual([token('bob')]);
    expect(messagePushes()[0]!.payload).toEqual({
      event: 'MATCH_MESSAGE',
      data: { matchId: id },
      alert: { title: 'Big Brain', body: 'New message from your match' },
    });
    expect(JSON.stringify(messagePushes())).not.toMatch(/secret|lunch|alice/i);
  });

  it('rejects an empty or oversized message', async () => {
    const id = await matched();
    expect((await say('alice', id, '')).statusCode).toBe(400);
    expect((await say('alice', id, '   ')).statusCode).toBe(400);
    expect((await say('alice', id, 'x'.repeat(2001))).statusCode).toBe(400);
    expect((await say('alice', id, 'x'.repeat(2000))).statusCode).toBe(200);
    expect(await chatOf('alice', id)).toHaveLength(1);
  });

  it('keeps the chat from anyone who is not in the match', async () => {
    const id = await matched();
    await say('alice', id, 'Hi');
    await join('mallory', ['Cobol']);
    expect((await call('mallory', 'GET', `/matches/${id}/messages`)).statusCode).toBe(404);
    expect((await say('mallory', id, 'Let me in')).statusCode).toBe(404);
    expect((await say('alice', 'unknown', 'Hi')).statusCode).toBe(404);
    expect(await chatOf('bob', id)).toHaveLength(1);
  });

  it('deletes the chat with the match on revoke', async () => {
    const id = await matched();
    await say('alice', id, 'Hi');
    await say('bob', id, 'Hello');
    await ctx.app.services.matching.forget(USERS.alice.uid);
    expect(ctx.app.services.matchStore.messages(id)).toEqual([]);
    expect((await call('bob', 'GET', `/matches/${id}/messages`)).statusCode).toBe(404);
  });
});
