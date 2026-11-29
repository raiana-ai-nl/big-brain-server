import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, batch, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

describe('synchronisation', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: 'alice' | 'bob', payload: unknown) =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload: payload as object });

  it('commits a valid batch and advances the graph version', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const res = await push('alice', batch(deviceId, 'b1'));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ status: 'COMMITTED', duplicate: false, changed: true, graphVersion: 1 });
    expect(body.stats).toMatchObject({ nodesCreated: 2, relationshipsCreated: 1, conflicts: 0 });
    expect(body.idMappings).toHaveLength(2);

    const status = await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
    expect(status.json()).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 }, committedBatches: 1 });
  });

  it('is idempotent: resubmitting the same batch returns the stored result without duplicating knowledge', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const first = (await push('alice', batch(deviceId, 'b1'))).json();
    const again = await push('alice', batch(deviceId, 'b1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ...first, duplicate: true });

    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 }, committedBatches: 1 });
  });

  it('rejects reuse of a batch id with a different payload', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    expect((await push('alice', batch(deviceId, 'b1'))).statusCode).toBe(200);
    const res = await push('alice', batch(deviceId, 'b1', { sequence: 2 }));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'BATCH_ID_REUSED' });
  });

  it('matches nodes by stable key across devices and users, never by name', async () => {
    const a = await registerDevice(ctx.app, 'alice');
    const b = await registerDevice(ctx.app, 'bob');
    const r1 = (await push('alice', batch(a.deviceId, 'b1'))).json();
    const r2 = (
      await push('bob', {
        ...batch(b.deviceId, 'x1'),
        nodes: [
          // Same stable key -> same entity, new property merged.
          { localId: 'mine-1', labels: ['Person', 'Mathematician'], key: { namespace: 'email', id: 'ada@example.com' }, properties: { died: 1852 } },
          // Same name, no key -> a different entity.
          { localId: 'mine-2', labels: ['Concept'], properties: { name: 'Analytical Engine' } },
        ],
        relationships: [],
      })
    ).json();
    expect(r2.stats).toMatchObject({ nodesCreated: 1, nodesMerged: 1 });
    const ada1 = r1.idMappings.find((m: { localId: string }) => m.localId === 'p1').id;
    const ada2 = r2.idMappings.find((m: { localId: string }) => m.localId === 'mine-1').id;
    expect(ada2).toBe(ada1);
    const engine1 = r1.idMappings.find((m: { localId: string }) => m.localId === 'c1').id;
    const engine2 = r2.idMappings.find((m: { localId: string }) => m.localId === 'mine-2').id;
    expect(engine2).not.toBe(engine1);
    expect(r2.graphVersion).toBe(2);
  });

  it('records contradictory facts instead of overwriting them', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    await push('alice', batch(deviceId, 'b1'));
    const res = (
      await push('alice', {
        ...batch(deviceId, 'b2', { sequence: 2 }),
        nodes: [{ localId: 'p1', labels: ['Person'], key: { namespace: 'email', id: 'ada@example.com' }, properties: { born: 1816 } }],
        relationships: [],
      })
    ).json();
    expect(res.stats).toMatchObject({ conflicts: 1, nodesUnchanged: 1 });
    expect(res.changed).toBe(false);
    expect(res.graphVersion).toBe(1);

    const pulled = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${deviceId}&since=0`, headers: auth('alice') })
    ).json();
    const ada = pulled.nodes.find((n: { localId: string }) => n.localId === 'p1');
    expect(ada.properties.born).toBe(1815);
    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status.openConflicts).toBe(1);
  });

  it('deduplicates relationships within a batch and across batches', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const rel = { type: 'WROTE_ABOUT', from: { localId: 'p1' }, to: { localId: 'c1' }, properties: { year: 1843 } };
    const r1 = (await push('alice', batch(deviceId, 'b1', { relationships: [rel, rel] }))).json();
    expect(r1.stats).toMatchObject({ relationshipsCreated: 1, relationshipsDeduplicatedInBatch: 1 });
    // A later batch referencing the earlier local ids re-asserts the same relationship.
    const r2 = (
      await push('alice', { ...batch(deviceId, 'b2', { sequence: 2 }), nodes: [], relationships: [rel] })
    ).json();
    expect(r2.stats).toMatchObject({ relationshipsCreated: 0, relationshipsUnchanged: 1 });
    expect(r2.changed).toBe(false);
  });

  it('pulls changes since a version cursor, without internal metadata', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const bob = await registerDevice(ctx.app, 'bob');
    await push('alice', batch(deviceId, 'b1'));
    await push('alice', {
      ...batch(deviceId, 'b2', { sequence: 2 }),
      nodes: [{ localId: 'c2', labels: ['Concept'], properties: { name: 'Difference Engine' } }],
      relationships: [{ type: 'RELATED_TO', from: { localId: 'c1' }, to: { localId: 'c2' } }],
    });

    const all = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${bob.deviceId}&since=0`, headers: auth('bob') })
    ).json();
    expect(all).toMatchObject({ since: 0, toVersion: 2, currentVersion: 2, hasMore: false });
    expect(all.nodes).toHaveLength(3);
    expect(all.relationships).toHaveLength(2);
    for (const n of all.nodes) {
      expect(Object.keys(n.properties).some((k) => k.startsWith('bb_'))).toBe(false);
      expect(n.labels).not.toContain('Knowledge');
      expect(n.localId).toBeNull(); // bob never sent these
    }
    expect(all.nodes.find((n: { key: unknown }) => n.key)?.key).toEqual({ namespace: 'email', id: 'ada@example.com' });

    const since1 = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${bob.deviceId}&since=1`, headers: auth('bob') })
    ).json();
    expect(since1.nodes.map((n: { properties: { name: string } }) => n.properties.name)).toEqual(['Difference Engine']);
    expect(since1.relationships).toHaveLength(1);

    const paged = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${bob.deviceId}&since=0&limit=1`, headers: auth('bob') })
    ).json();
    expect(paged).toMatchObject({ toVersion: 1, hasMore: true });

    const ahead = await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${bob.deviceId}&since=99`, headers: auth('bob') });
    expect(ahead.statusCode).toBe(409);

    const device = (await ctx.app.inject({ method: 'GET', url: `/api/v1/devices/${bob.deviceId}`, headers: auth('bob') })).json();
    expect(device.lastPulledVersion).toBe(1);
  });

  it('reports batch status', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    await push('alice', batch(deviceId, 'b1'));
    const res = await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/status/b1?deviceId=${deviceId}`, headers: auth('alice') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ batchId: 'b1', status: 'COMMITTED', graphVersion: 1, result: { graphVersion: 1 } });
    const missing = await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/status/nope?deviceId=${deviceId}`, headers: auth('alice') });
    expect(missing.statusCode).toBe(404);
  });

  describe('payload validation', () => {
    it.each([
      ['missing batchId', (d: string) => ({ ...batch(d, 'x'), batchId: undefined })],
      ['bad label', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['lowercase'] }] })],
      ['reserved label', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['SystemUser'] }], relationships: [] })],
      ['reserved property', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['A'], properties: { bb_id: 'x' } }], relationships: [] })],
      ['nested property', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['A'], properties: { m: { a: 1 } } }], relationships: [] })],
      ['mixed list', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['A'], properties: { m: [1, 'a'] } }], relationships: [] })],
      ['duplicate localId', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['A'] }, { localId: 'a', labels: ['B'] }], relationships: [] })],
      ['reserved rel type', (d: string) => batch(d, 'x', { relationships: [{ type: 'SYSTEM_OWNS', from: { localId: 'p1' }, to: { localId: 'c1' } }] })],
      ['unresolvable endpoint', (d: string) => batch(d, 'x', { relationships: [{ type: 'KNOWS', from: { localId: 'p1' }, to: { localId: 'ghost' } }] })],
      ['ambiguous ref', (d: string) => batch(d, 'x', { relationships: [{ type: 'KNOWS', from: { localId: 'p1', id: 'x' }, to: { localId: 'c1' } }] })],
    ])('rejects %s with 400', async (_name, make) => {
      const { deviceId } = await registerDevice(ctx.app, 'alice');
      const res = await push('alice', make(deviceId));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
      // Nothing was committed.
      const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
      expect(status).toMatchObject({ graphVersion: 0, knowledge: { nodes: 0 } });
    });

    it('rejects oversized batches with 413', async () => {
      const small = await createTestApp({ env: { SYNC_MAX_NODES: '1' } });
      try {
        const { deviceId } = await registerDevice(small.app, 'alice');
        const res = await small.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth('alice'), payload: batch(deviceId, 'b1') });
        expect(res.statusCode).toBe(413);
      } finally {
        await small.app.close();
      }
    });

    it('enforces the request body size limit', async () => {
      const small = await createTestApp({ env: { MAX_BODY_BYTES: '2048' } });
      try {
        const { deviceId } = await registerDevice(small.app, 'alice');
        const res = await small.app.inject({
          method: 'POST',
          url: '/api/v1/sync/push',
          headers: auth('alice'),
          payload: batch(deviceId, 'b1', { nodes: [{ localId: 'a', labels: ['A'], properties: { text: 'x'.repeat(5000) } }], relationships: [] }),
        });
        expect(res.statusCode).toBe(413);
        expect(res.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
      } finally {
        await small.app.close();
      }
    });
  });

  it('refuses sync from a device owned by someone else or deactivated', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    await registerDevice(ctx.app, 'bob');
    expect((await push('bob', batch(deviceId, 'b1'))).statusCode).toBe(403);
    await ctx.app.inject({ method: 'DELETE', url: `/api/v1/devices/${deviceId}`, headers: auth('alice') });
    const res = await push('alice', batch(deviceId, 'b1'));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'DEVICE_INACTIVE' });
  });
});
