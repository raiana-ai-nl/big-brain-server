import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerDevice, storedNodes, type TestContext } from '../helpers/app.js';

/** A finished meeting in the shape the app pushes it (src/features/meeting/meeting-graph.ts). */
function meetingBatch(deviceId: string, personId: string, meetingId: string, topics: { key: string; depth: number }[]) {
  const id = `${personId}:meeting:${meetingId}`;
  return {
    deviceId,
    batchId: `meeting-${meetingId}`,
    sequence: 1,
    timestamp: '2026-12-02T10:00:00Z',
    nodes: [
      { id: personId, labels: ['Person'], properties: { name: personId } },
      {
        id,
        labels: ['Meeting'],
        properties: { title: 'Meeting 2/12', startedAt: '2026-12-02T09:00:00Z', endedAt: '2026-12-02T09:30:00Z', durationMs: 1_800_000, languages: ['nl'] },
      },
      ...topics.map((t) => ({ id: `Interest:${t.key}`, labels: ['Interest'], properties: { key: t.key, name: t.key } })),
    ],
    relationships: [
      { type: 'ORGANISED', from: personId, to: id },
      { type: 'ATTENDED', from: personId, to: id },
      ...topics.flatMap((t, i) => [
        { type: 'DISCUSSED', from: id, to: `Interest:${t.key}`, properties: { rank: i + 1, frequency: 3, depth: t.depth } },
        { type: 'INTERESTED_IN', from: personId, to: `Interest:${t.key}` },
      ]),
    ],
  };
}

describe('meetings in the brain', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: 'alice' | 'bob', payload: object) =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload });

  it('stores a meeting with its organiser and topics, and joins topics from different people on one Interest', async () => {
    const alice = await registerDevice(ctx.app, 'alice', { personId: 'ada' });
    const bob = await registerDevice(ctx.app, 'bob', { personId: 'bea' });

    const first = await push('alice', meetingBatch(alice.deviceId, 'ada', 'm1', [{ key: 'paper recycling', depth: 5 }, { key: 'ontology', depth: 3 }]));
    expect(first.statusCode).toBe(200);
    expect(first.json().stats).toMatchObject({ nodesCreated: 4, relationshipsCreated: 6, conflicts: 0 });

    const second = await push('bob', meetingBatch(bob.deviceId, 'bea', 'm7', [{ key: 'ontology', depth: 4 }]));
    expect(second.statusCode).toBe(200);
    expect(second.json().stats).toMatchObject({ nodesCreated: 2, nodesUnchanged: 1, conflicts: 0 }); // Interest:ontology is shared

    const ids = (await storedNodes(ctx.app)).map((n) => n.id);
    expect(ids).toEqual(['Interest:ontology', 'Interest:paper recycling', 'ada', 'ada:meeting:m1', 'bea', 'bea:meeting:m7']);

    const people = await ctx.app.services.db.read('test.meeting-interest', (tx) =>
      tx.query<{ person: string }>(
        `MATCH (p:Knowledge)-[:INTERESTED_IN]->(:Interest {bb_id: 'Interest:ontology'})<-[:DISCUSSED]-(:Meeting)
         RETURN DISTINCT p.bb_id AS person ORDER BY person`,
      ),
    );
    expect(people.map((r) => r.person)).toEqual(['ada', 'bea']);
  });

  it('re-sending the same meeting changes nothing', async () => {
    const alice = await registerDevice(ctx.app, 'alice', { personId: 'ada' });
    const payload = meetingBatch(alice.deviceId, 'ada', 'm1', [{ key: 'paper recycling', depth: 5 }]);
    expect((await push('alice', payload)).json().changed).toBe(true);
    expect((await push('alice', payload)).json()).toMatchObject({ changed: false, stats: { conflicts: 0 } });
  });
});
