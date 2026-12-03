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
  const events = () => ctx.app.services.matchStore.events();
  /** Per device and notification: when it was sent and when the phone confirmed it, from the log. */
  const notified = () => {
    const log = events();
    return log
      .filter((e) => e.event === 'NOTIFICATION_SENT')
      .map((sent) => ({
        device: sent.deviceId,
        event: sent.notification,
        sentAt: sent.createdAt,
        receivedAt:
          log.find((e) => e.event === 'NOTIFICATION_RECEIVED' && e.deviceId === sent.deviceId && e.notification === sent.notification)
            ?.createdAt ?? null,
      }))
      .sort((a, b) => `${a.device}${a.event}`.localeCompare(`${b.device}${b.event}`));
  };
  const connections = () =>
    ctx.app.services.db.read('test.connections', (tx) =>
      tx.query<{ a: string; b: string; since: string }>(
        'MATCH (p:Person)-[r:MATCHED_WITH]->(q:Person) RETURN p.bb_id AS a, q.bb_id AS b, r.since AS since',
      ),
    );
  const systemMatchData = () =>
    ctx.app.services.db.read('test.systemMatch', (tx) =>
      tx.one<{ nodes: number; rels: number }>(
        `CALL () { MATCH (n:SystemMatch) RETURN count(n) AS nodes }
         CALL () { MATCH ()-[r:SYSTEM_NOTIFIED|SYSTEM_IN_MATCH]->() RETURN count(r) AS rels }
         RETURN nodes, rels`,
      ),
    );

  /** Registers a phone for the person and pushes their graph; waits for the notifications. */
  async function join(user: User, person: typeof ALICE & { languages?: string[] }, options: { pushToken?: string; batchId?: string } = {}) {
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
    expect(mine).toMatchObject({ status: 'PENDING', myDecision: 'PENDING', personName: 'Bob', score: 1, sharedSkills: ['Neo4j'], sharedInterests: [], sharedLanguages: [], person: null });
    expect((await matchesOf('bob'))[0]).toMatchObject({ personName: 'Alice', person: null });
    expect((await matchesOf('bob'))[0].id).toBe(mine.id);

    expect(ctx.push.sent).toHaveLength(1);
    const [sent] = ctx.push.sent;
    expect(sent!.tokens.sort()).toEqual([token('alice'), token('bob')].sort());
    expect(sent!.payload).toEqual({
      event: 'MATCH_FOUND',
      data: { matchId: mine.id, score: '1', fit: '40' },
      alert: { title: 'Big Brain', body: 'You have a new match (40% fit)' },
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

  it('still creates the match when a phone has no push token, and logs that it was skipped', async () => {
    await join('alice', ALICE);
    await join('bob', BOB, { pushToken: token('bob') });
    expect(await matchesOf('alice')).toHaveLength(1);
    expect((await notified()).map((r) => r.device)).toEqual(['bob-phone']);
    expect(events().filter((e) => e.event === 'NOTIFICATION_SKIPPED')).toEqual([
      expect.objectContaining({ deviceId: 'alice-phone', uid: 'uid-alice', notification: 'MATCH_FOUND', detail: 'no push token' }),
    ]);
  });

  it('records nothing as sent when delivery fails, and keeps the knowledge', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    ctx.push.failWith = new Error('FCM unavailable');
    await join('bob', BOB, { pushToken: token('bob') });
    expect(await matchesOf('bob')).toHaveLength(1);
    expect(await notified()).toEqual([]);
    expect(events().filter((e) => e.event === 'NOTIFICATION_FAILED')).toEqual([
      expect.objectContaining({ deviceId: 'alice-phone', uid: 'uid-alice', notification: 'MATCH_FOUND', detail: 'FCM unavailable' }),
      expect.objectContaining({ deviceId: 'bob-phone', uid: 'uid-bob', notification: 'MATCH_FOUND', detail: 'FCM unavailable' }),
    ]);
  });

  it('logs every step of a match in order, and keeps none of it in the graph', async () => {
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    const [{ id }] = await matchesOf('alice');
    await call('alice', 'POST', `/matches/${id}/received`, { deviceId: 'alice-phone', event: 'MATCH_FOUND' });
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true }); // repeated: not logged again
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    await ctx.app.services.notifications.drain();

    const log = events();
    expect(log.every((e) => e.matchId === id)).toBe(true);
    expect(log.map((e) => [e.event, e.uid, e.deviceId, e.notification])).toEqual([
      ['MATCH_CREATED', null, null, null],
      ['NOTIFICATION_SENT', 'uid-alice', 'alice-phone', 'MATCH_FOUND'],
      ['NOTIFICATION_SENT', 'uid-bob', 'bob-phone', 'MATCH_FOUND'],
      ['NOTIFICATION_RECEIVED', 'uid-alice', 'alice-phone', 'MATCH_FOUND'],
      ['ACCEPTED', 'uid-alice', null, null],
      ['ACCEPTED', 'uid-bob', null, null],
      ['MATCH_REVEALED', null, null, null],
      ['NOTIFICATION_SENT', 'uid-alice', 'alice-phone', 'MATCH_ACCEPTED'],
      ['NOTIFICATION_SENT', 'uid-bob', 'bob-phone', 'MATCH_ACCEPTED'],
    ]);
    // No names, headlines or skill names in the log.
    expect(JSON.stringify(log)).not.toMatch(/Alice|Bob|Neo4j/);
    expect(await systemMatchData()).toEqual({ nodes: 0, rels: 0 });
  });

  it('connects the two people in the graph only once both accepted', async () => {
    await join('alice', ALICE);
    await join('bob', BOB);
    const [{ id }] = await matchesOf('alice');
    expect(await connections()).toEqual([]);
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(await connections()).toEqual([]);
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(await connections()).toEqual([{ a: 'alice-id', b: 'bob-id', since: expect.any(String) }]);
    // Accepting again adds no second connection.
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(await connections()).toHaveLength(1);
  });

  it('never connects people when one of them declined', async () => {
    await join('alice', ALICE);
    await join('bob', BOB);
    const [{ id }] = await matchesOf('alice');
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: false });
    expect(await connections()).toEqual([]);
    // Neither phone has a push token here, so both sends are logged as skipped.
    expect(events().map((e) => e.event)).toEqual(['MATCH_CREATED', 'NOTIFICATION_SKIPPED', 'NOTIFICATION_SKIPPED', 'ACCEPTED', 'DECLINED']);
  });

  it('rejects a MATCHED_WITH connection sent by a phone', async () => {
    const deviceId = await join('alice', ALICE);
    const forged = personBatch(deviceId, 'b2', ALICE);
    const res = await call('alice', 'POST', '/sync/push', {
      ...forged,
      relationships: [...forged.relationships, { type: 'MATCHED_WITH', from: ALICE.id, to: 'Skill:neo4j' }],
    });
    expect(res.statusCode).toBe(400);
  });

  it('on revoke, deletes the person\'s matches, their log and their connections, and nothing of anyone else', async () => {
    const CAROL = { id: 'mallory-id', name: 'Carol', skills: ['Figma'] };
    await join('alice', ALICE, { pushToken: token('alice') });
    await join('bob', BOB, { pushToken: token('bob') });
    await join('mallory', CAROL, { pushToken: token('carol') }); // shares Figma with Bob only
    const [{ id: withBob }] = await matchesOf('alice');
    const carolMatch = (await matchesOf('mallory'))[0].id;
    for (const user of ['alice', 'bob'] as const) await call(user, 'POST', `/matches/${withBob}/decision`, { accept: true });
    for (const user of ['mallory', 'bob'] as const) await call(user, 'POST', `/matches/${carolMatch}/decision`, { accept: true });
    await ctx.app.services.notifications.drain();
    expect(await connections()).toHaveLength(2);

    const removed = await ctx.app.services.matching.forget(USERS.alice.uid);
    expect(removed).toMatchObject({ matches: 1, connections: 1 });
    expect(await matchesOf('alice')).toEqual([]);
    expect((await matchesOf('bob')).map((m: { id: string }) => m.id)).toEqual([carolMatch]);
    expect(events().some((e) => e.matchId === withBob)).toBe(false);
    expect(events().some((e) => e.matchId === carolMatch)).toBe(true);
    expect(await connections()).toEqual([{ a: 'bob-id', b: 'mallory-id', since: expect.any(String) }]);
    expect((await call('bob', 'GET', `/matches/${withBob}`)).statusCode).toBe(404);
  });

  it('scores a match by everything the two share, and shows it before anyone decides', async () => {
    await join('alice', { ...ALICE, languages: ['English', 'Dutch', 'French'] });
    await join('bob', { ...BOB, languages: ['English', 'Dutch'] });
    const [mine] = await matchesOf('alice');
    // 1 shared skill + 2 shared languages.
    expect(mine).toMatchObject({ status: 'PENDING', score: 3, sharedSkills: ['Neo4j'], sharedLanguages: ['Dutch', 'English'], person: null });
    expect((await matchesOf('bob'))[0]).toMatchObject({ score: 3, sharedLanguages: ['Dutch', 'English'] });

    // A later push that adds a shared skill raises the score, without a new match.
    await join('alice', { ...ALICE, skills: ['Neo4j', 'Rust', 'Figma'], languages: ['English', 'Dutch', 'French'] }, { batchId: 'b2' });
    const after = await matchesOf('alice');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ score: 4, sharedSkills: ['Figma', 'Neo4j'] });
  });

  it('does not match people who only share a language', async () => {
    await join('alice', { ...ALICE, languages: ['English'] });
    await join('mallory', { ...MALLORY, languages: ['English'] });
    expect(await matchesOf('alice')).toEqual([]);
    expect(await matchesOf('mallory')).toEqual([]);
  });

  it('keeps matches and their log across a restart of the store', async () => {
    await join('alice', ALICE);
    await join('bob', BOB);
    const { MatchStore } = await import('../../src/services/match-store.js');
    const reopened = new MatchStore(ctx.app.services.config.matchDbPath);
    expect(reopened.forUser(USERS.alice.uid)).toHaveLength(1);
    expect(reopened.events().map((e) => e.event)).toEqual(['MATCH_CREATED', 'NOTIFICATION_SKIPPED', 'NOTIFICATION_SKIPPED']);
    reopened.close();
  });
});
