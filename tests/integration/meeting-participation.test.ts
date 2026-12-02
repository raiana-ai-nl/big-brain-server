import { afterEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;
const MEETING = 'ada:meeting:mx5y8elf-v8hw27';

/** The organiser's push after topic extraction (src/features/meeting/meeting-graph.ts), with one participant. */
function meetingBatch(deviceId: string, participant: { id: string; name: string }) {
  return {
    deviceId,
    batchId: 'meeting-1',
    sequence: 1,
    timestamp: '2026-12-02T10:00:00Z',
    nodes: [
      { id: 'ada', labels: ['Person'], properties: { name: 'Ada' } },
      { id: participant.id, labels: ['Person'], properties: { name: participant.name } },
      { id: MEETING, labels: ['Meeting'], properties: { title: 'Meeting', durationMs: 60_000 } },
      { id: 'Interest:ontology', labels: ['Interest'], properties: { key: 'ontology', name: 'ontology' } },
    ],
    relationships: [
      { type: 'ORGANISED', from: 'ada', to: MEETING },
      { type: 'ATTENDED', from: 'ada', to: MEETING },
      { type: 'ATTENDED', from: participant.id, to: MEETING },
      { type: 'MET', from: 'ada', to: participant.id, properties: { via: MEETING } },
      { type: 'DISCUSSED', from: MEETING, to: 'Interest:ontology', properties: { rank: 1, frequency: 3, depth: 4 } },
      { type: 'INTERESTED_IN', from: 'ada', to: 'Interest:ontology' },
    ],
  };
}

describe('meeting participation by QR code', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  const call = (user: 'alice' | 'bob' | 'mallory', method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const meetingPath = `/meetings/${encodeURIComponent(MEETING)}`;
  const sent = async (event: string) => {
    await ctx.app.services.notifications.drain();
    return ctx.push.sent.filter((s) => s.payload.event === event);
  };

  async function setup() {
    ctx = await createTestApp({ env: { PUBLIC_BASE_URL: 'https://192.168.1.100:8443/' } });
    const alice = await registerDevice(ctx.app, 'alice', { personId: 'ada', pushToken: token('alice') });
    const bob = await registerDevice(ctx.app, 'bob', { personId: 'bea', pushToken: token('bob') });
    const registered = await call('alice', 'POST', '/meetings', { meetingId: MEETING });
    expect(registered.statusCode).toBe(201);
    return { alice, bob, registered: registered.json() };
  }

  it('registers a meeting once, with a join link on PUBLIC_BASE_URL', async () => {
    const { registered } = await setup();
    expect(registered).toMatchObject({
      meetingId: MEETING,
      joinUrl: `https://192.168.1.100:8443/join/${encodeURIComponent(MEETING)}`,
    });
    expect((await call('alice', 'POST', '/meetings', { meetingId: MEETING })).statusCode).toBe(200);
    expect((await call('bob', 'POST', '/meetings', { meetingId: MEETING })).statusCode).toBe(409);
    expect((await call('mallory', 'POST', '/meetings', { meetingId: 'x:meeting:1' })).statusCode).toBe(403); // no device: not a member
  });

  it('uses the request’s own address without PUBLIC_BASE_URL', async () => {
    ctx = await createTestApp();
    await registerDevice(ctx.app, 'alice', { personId: 'ada' });
    const res = await call('alice', 'POST', '/meetings', { meetingId: MEETING });
    expect(res.json().joinUrl).toBe(`http://localhost:80/join/${encodeURIComponent(MEETING)}`);
  });

  it('the join link redirects to the app without authentication', async () => {
    ctx = await createTestApp();
    const res = await ctx.app.inject({ method: 'GET', url: `/join/${encodeURIComponent(MEETING)}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`bigbrain://join?meeting=${encodeURIComponent(MEETING)}`);
  });

  it('a participant joins; the organiser gets a signal and sees who joined', async () => {
    await setup();
    const joined = await call('bob', 'POST', `${meetingPath}/join`, { name: 'Bea' });
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toMatchObject({ meetingId: MEETING, joinedAt: expect.any(String) });

    const pushes = await sent('MEETING_PARTICIPANT_JOINED');
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.tokens).toEqual([token('alice')]);
    expect(pushes[0]!.payload.data).toEqual({ meetingId: MEETING }); // a signal: no name, no person id

    const list = await call('alice', 'GET', `${meetingPath}/participants`);
    expect(list.json().participants).toEqual([{ personId: 'bea', name: 'Bea', joinedAt: joined.json().joinedAt }]);
    expect((await call('bob', 'GET', `${meetingPath}/participants`)).statusCode).toBe(404); // only the organiser

    // Scanning again changes nothing and tells nobody again.
    expect((await call('bob', 'POST', `${meetingPath}/join`, { name: 'Bea' })).json().joinedAt).toBe(joined.json().joinedAt);
    expect(await sent('MEETING_PARTICIPANT_JOINED')).toHaveLength(1);
  });

  it('refuses joining your own meeting, an unknown meeting, or without a registered person', async () => {
    await setup();
    expect((await call('alice', 'POST', `${meetingPath}/join`, {})).statusCode).toBe(409);
    expect((await call('bob', 'POST', `/meetings/${encodeURIComponent('nope:meeting:1')}/join`, {})).statusCode).toBe(404);
    await registerDevice(ctx.app, 'mallory'); // member, but no personId
    expect((await call('mallory', 'POST', `${meetingPath}/join`, {})).statusCode).toBe(409);
  });

  it('after the organiser syncs the meeting, every participant is told once', async () => {
    const { alice } = await setup();
    await call('bob', 'POST', `${meetingPath}/join`, { name: 'Bea' });
    expect(await sent('MEETING_SHARED')).toHaveLength(0);

    const push = () => call('alice', 'POST', '/sync/push', meetingBatch(alice.deviceId, { id: 'bea', name: 'Bea' }));
    expect((await push()).statusCode).toBe(200);
    const shared = await sent('MEETING_SHARED');
    expect(shared).toHaveLength(1);
    expect(shared[0]!.tokens).toEqual([token('bob')]);
    expect(shared[0]!.payload.data).toEqual({ meetingId: MEETING });

    await push(); // syncing again does not repeat it
    expect(await sent('MEETING_SHARED')).toHaveLength(1);
  });

  it('does not tell participants when someone else pushes the meeting', async () => {
    const { bob } = await setup();
    await call('bob', 'POST', `${meetingPath}/join`, { name: 'Bea' });
    const batch = meetingBatch(bob.deviceId, { id: 'bea', name: 'Bea' });
    batch.nodes = batch.nodes.filter((n) => n.id !== 'ada');
    batch.relationships = batch.relationships.filter((r) => r.from !== 'ada');
    expect((await call('bob', 'POST', '/sync/push', batch)).statusCode).toBe(200);
    expect(await sent('MEETING_SHARED')).toHaveLength(0);
  });

  it('a participant reads the meeting once the organiser shared it, and adds its topics as their own', async () => {
    const { alice, bob } = await setup();
    await call('bob', 'POST', `${meetingPath}/join`, { name: 'Bea' });
    expect((await call('bob', 'GET', meetingPath)).statusCode).toBe(404); // not synced yet
    expect((await call('bob', 'GET', '/meetings/joined')).json().meetings).toEqual([]);

    await call('alice', 'POST', '/sync/push', meetingBatch(alice.deviceId, { id: 'bea', name: 'Bea' }));
    const joined = (await call('bob', 'GET', '/meetings/joined')).json().meetings;
    expect(joined).toEqual([{ meetingId: MEETING, joinedAt: expect.any(String) }]);

    const res = await call('bob', 'GET', meetingPath);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      meetingId: MEETING,
      title: 'Meeting',
      startedAt: null,
      endedAt: null,
      durationMs: 60_000,
      languages: [],
      organiser: { personId: 'ada', name: 'Ada' },
      joinedAt: joined[0].joinedAt,
      topics: [{ key: 'ontology', name: 'ontology', rank: 1, frequency: 3, depth: 4 }],
    });
    expect((await call('alice', 'GET', meetingPath)).json().joinedAt).toBeNull(); // the organiser may read it too
    await registerDevice(ctx.app, 'mallory', { personId: 'mal' });
    expect((await call('mallory', 'GET', meetingPath)).statusCode).toBe(404); // did not join

    // Bea's phone saves the meeting and its topics as her interests, then syncs (participation.ts).
    const mine = {
      deviceId: bob.deviceId,
      batchId: 'joined-1',
      sequence: 1,
      timestamp: '2026-12-02T11:00:00Z',
      nodes: [
        { id: 'bea', labels: ['Person'], properties: { name: 'Bea' } },
        { id: MEETING, labels: ['Meeting'], properties: { title: 'Meeting', durationMs: 60_000 } },
        { id: 'Interest:ontology', labels: ['Interest'], properties: { key: 'ontology', name: 'ontology' } },
      ],
      relationships: [
        { type: 'ATTENDED', from: 'bea', to: MEETING },
        { type: 'DISCUSSED', from: MEETING, to: 'Interest:ontology', properties: { rank: 1, frequency: 3, depth: 4 } },
        { type: 'INTERESTED_IN', from: 'bea', to: 'Interest:ontology' },
      ],
    };
    expect((await call('bob', 'POST', '/sync/push', mine)).statusCode).toBe(200);
    const matches = (await call('bob', 'GET', '/matches')).json().matches;
    expect(matches[0]).toMatchObject({ sharedInterests: ['ontology'] });
  });
});
