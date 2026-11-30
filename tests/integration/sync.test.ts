import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHash, ownerKey } from '../../src/services/reconciliation.js';
import { auth, batch, createTestApp, registerDevice, USERS, type TestContext } from '../helpers/app.js';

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
    expect(body).toMatchObject({ status: 'COMMITTED', changed: true, graphVersion: 1 });
    expect(body.stats).toMatchObject({ nodesCreated: 2, relationshipsCreated: 1, conflicts: 0 });

    const status = await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
    expect(status.json()).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 } });
  });

  it('re-sending a batch changes nothing', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    await push('alice', batch(deviceId, 'b1'));
    const again = await push('alice', batch(deviceId, 'b1'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({
      changed: false,
      graphVersion: 1,
      stats: { nodesCreated: 0, nodesUnchanged: 2, relationshipsCreated: 0, relationshipsUnchanged: 1, conflicts: 0 },
    });

    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 } });
  });

  describe('owners and content hashes on the merged nodes', () => {
    const stored = () =>
      ctx.app.services.db.read('test.stored', async (tx) => ({
        nodes: await tx.query<{ id: string; owners: string[]; hash: string; labels: string[]; props: Record<string, unknown> }>(
          'MATCH (n:Knowledge) RETURN n.bb_id AS id, n.bb_owners AS owners, n.bb_hash AS hash, labels(n) AS labels, properties(n) AS props ORDER BY id',
        ),
        rels: await tx.query<{ type: string; owners: string[] }>('MATCH (:Knowledge)-[r]->(:Knowledge) RETURN type(r) AS type, r.bb_owners AS owners ORDER BY type'),
        batches: await tx.query('MATCH (b:SystemSyncBatch) RETURN b'),
      }));
    const alice = ownerKey(USERS.alice.uid);
    const bob = ownerKey(USERS.bob.uid);

    it('lists every sending account once, as a hash, on nodes and relationships', async () => {
      const a = await registerDevice(ctx.app, 'alice');
      const b = await registerDevice(ctx.app, 'bob');
      await push('alice', batch(a.deviceId, 'b1'));
      await push('alice', batch(a.deviceId, 'b2')); // the same account again: no second entry
      await push('bob', {
        ...batch(b.deviceId, 'x1'),
        nodes: [{ id: 'bob', labels: ['Person'], properties: { name: 'Bob' } }, { id: 'Concept:analytical engine', labels: ['Concept'], properties: { name: 'Analytical Engine' } }],
        relationships: [{ type: 'WROTE_ABOUT', from: 'bob', to: 'Concept:analytical engine' }],
      });

      const { nodes, rels, batches } = await stored();
      expect(Object.fromEntries(nodes.map((n) => [n.id, n.owners]))).toEqual({
        'Concept:analytical engine': [alice, bob],
        'ada-lovelace': [alice],
        bob: [bob],
      });
      expect(rels.map((r) => r.owners)).toEqual([[alice], [bob]]);
      expect(JSON.stringify(nodes)).not.toContain(USERS.alice.uid);
      expect(batches).toEqual([]);
    });

    it('keeps bb_hash in step with what the node holds', async () => {
      const a = await registerDevice(ctx.app, 'alice');
      const b = await registerDevice(ctx.app, 'bob');
      await push('alice', batch(a.deviceId, 'b1'));
      const before = (await stored()).nodes.find((n) => n.id === 'ada-lovelace')!;
      expect(before.hash).toBe(contentHash(before.labels, before.props));

      // Bob adds a property: the merged node changes, so does its hash.
      await push('bob', { ...batch(b.deviceId, 'x1'), nodes: [{ id: 'ada-lovelace', labels: ['Person'], properties: { died: 1852 } }], relationships: [] });
      const after = (await stored()).nodes.find((n) => n.id === 'ada-lovelace')!;
      expect(after.hash).not.toBe(before.hash);
      expect(after.hash).toBe(contentHash(after.labels, after.props));
      expect(after.props).toMatchObject({ name: 'Ada Lovelace', born: 1815, died: 1852 });
    });
  });

  it('merges nodes with the same id across devices and users, never by name', async () => {
    const a = await registerDevice(ctx.app, 'alice');
    const b = await registerDevice(ctx.app, 'bob');
    await push('alice', batch(a.deviceId, 'b1'));
    const r2 = (
      await push('bob', {
        ...batch(b.deviceId, 'x1'),
        nodes: [
          // Same id -> same node, new label and property merged.
          { id: 'ada-lovelace', labels: ['Person', 'Mathematician'], properties: { died: 1852 } },
          // Same name, different id -> a different node.
          { id: 'Concept:engine-2', labels: ['Concept'], properties: { name: 'Analytical Engine' } },
        ],
        relationships: [],
      })
    ).json();
    expect(r2.stats).toMatchObject({ nodesCreated: 1, nodesMerged: 1 });
    expect(r2.graphVersion).toBe(2);

    const pulled = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${b.deviceId}&since=0`, headers: auth('bob') })
    ).json();
    const ada = pulled.nodes.find((n: { id: string }) => n.id === 'ada-lovelace');
    expect(ada.labels.sort()).toEqual(['Mathematician', 'Person']);
    expect(ada.properties).toMatchObject({ name: 'Ada Lovelace', born: 1815, died: 1852 });
    const engines = pulled.nodes.filter((n: { properties: { name?: string } }) => n.properties.name === 'Analytical Engine');
    expect(engines.map((n: { id: string }) => n.id).sort()).toEqual(['Concept:analytical engine', 'Concept:engine-2']);
  });

  it('accepts a relationship to a node another phone already sent', async () => {
    const a = await registerDevice(ctx.app, 'alice');
    const b = await registerDevice(ctx.app, 'bob');
    await push('alice', batch(a.deviceId, 'b1'));
    const res = await push('bob', {
      ...batch(b.deviceId, 'x1'),
      nodes: [{ id: 'bob', labels: ['Person'], properties: { name: 'Bob' } }],
      relationships: [{ type: 'WROTE_ABOUT', from: 'bob', to: 'Concept:analytical engine' }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().stats).toMatchObject({ nodesCreated: 1, relationshipsCreated: 1 });
  });

  it('records contradictory facts instead of overwriting them', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    await push('alice', batch(deviceId, 'b1'));
    const res = (
      await push('alice', {
        ...batch(deviceId, 'b2', { sequence: 2 }),
        nodes: [{ id: 'ada-lovelace', labels: ['Person'], properties: { born: 1816 } }],
        relationships: [],
      })
    ).json();
    expect(res.stats).toMatchObject({ conflicts: 1, nodesUnchanged: 1 });
    expect(res.changed).toBe(false);
    expect(res.graphVersion).toBe(1);

    const pulled = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${deviceId}&since=0`, headers: auth('alice') })
    ).json();
    const ada = pulled.nodes.find((n: { id: string }) => n.id === 'ada-lovelace');
    expect(ada.properties.born).toBe(1815);
    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status.openConflicts).toBe(1);
  });

  it('deduplicates relationships within a batch and across batches', async () => {
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const rel = { type: 'WROTE_ABOUT', from: 'ada-lovelace', to: 'Concept:analytical engine', properties: { year: 1843 } };
    const r1 = (await push('alice', batch(deviceId, 'b1', { relationships: [rel, rel] }))).json();
    expect(r1.stats).toMatchObject({ relationshipsCreated: 1, relationshipsDeduplicatedInBatch: 1 });
    // A later batch referencing nodes already in the brain re-asserts the same relationship.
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
      nodes: [{ id: 'Concept:difference engine', labels: ['Concept'], properties: { name: 'Difference Engine' } }],
      relationships: [{ type: 'RELATED_TO', from: 'Concept:analytical engine', to: 'Concept:difference engine' }],
    });

    const all = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${bob.deviceId}&since=0`, headers: auth('bob') })
    ).json();
    expect(all).toMatchObject({ since: 0, toVersion: 2, currentVersion: 2, hasMore: false });
    // Pulled ids are the ids the phones sent.
    expect(all.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
      'Concept:analytical engine',
      'Concept:difference engine',
      'ada-lovelace',
    ]);
    expect(all.relationships).toHaveLength(2);
    expect(all.relationships.find((r: { type: string }) => r.type === 'RELATED_TO')).toMatchObject({
      startId: 'Concept:analytical engine',
      endId: 'Concept:difference engine',
    });
    for (const n of all.nodes) {
      expect(Object.keys(n.properties).some((k) => k.startsWith('bb_'))).toBe(false);
      expect(n.labels).not.toContain('Knowledge');
    }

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

  describe('payload validation', () => {
    it.each([
      ['missing batchId', (d: string) => ({ ...batch(d, 'x'), batchId: undefined })],
      ['bad label', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['lowercase'] }] })],
      ['reserved label', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['SystemUser'] }], relationships: [] })],
      ['Device label', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['Device'] }], relationships: [] })],
      ['reserved property', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['A'], properties: { bb_id: 'x' } }], relationships: [] })],
      ['nested property', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['A'], properties: { m: { a: 1 } } }], relationships: [] })],
      ['mixed list', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['A'], properties: { m: [1, 'a'] } }], relationships: [] })],
      ['duplicate id', (d: string) => batch(d, 'x', { nodes: [{ id: 'a', labels: ['A'] }, { id: 'a', labels: ['B'] }], relationships: [] })],
      ['node without id', (d: string) => batch(d, 'x', { nodes: [{ localId: 'a', labels: ['A'] }], relationships: [] })],
      ['reserved rel type', (d: string) => batch(d, 'x', { relationships: [{ type: 'SYSTEM_OWNS', from: 'ada-lovelace', to: 'Concept:analytical engine' }] })],
      ['REGISTERED rel type', (d: string) => batch(d, 'x', { relationships: [{ type: 'REGISTERED', from: 'ada-lovelace', to: 'Concept:analytical engine' }] })],
      ['unresolvable endpoint', (d: string) => batch(d, 'x', { relationships: [{ type: 'KNOWS', from: 'ada-lovelace', to: 'ghost' }] })],
      ['object endpoint', (d: string) => batch(d, 'x', { relationships: [{ type: 'KNOWS', from: { localId: 'p1' }, to: 'Concept:analytical engine' }] })],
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
          payload: batch(deviceId, 'b1', { nodes: [{ id: 'a', labels: ['A'], properties: { text: 'x'.repeat(5000) } }], relationships: [] }),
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
