import { Connection } from '@relate/relate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auth, batch, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

describe('serialised database access', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.app.close();
  });

  it('never overlaps Relate statements under concurrent requests, and versions advance monotonically', async () => {
    const devices = await Promise.all([registerDevice(ctx.app, 'alice'), registerDevice(ctx.app, 'bob')]);

    // Instrument the real Relate connection: count statements in flight.
    let inFlight = 0;
    let maxInFlight = 0;
    const original = Connection.prototype.queryAsync;
    vi.spyOn(Connection.prototype, 'queryAsync').mockImplementation(async function (this: Connection, ...args: unknown[]) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      } finally {
        inFlight--;
      }
    } as typeof original);

    const requests = Array.from({ length: 30 }, (_, i) => {
      const user = i % 2 === 0 ? 'alice' : 'bob';
      const device = devices[i % 2]!;
      const kind = i % 3;
      if (kind === 0) {
        return ctx.app.inject({
          method: 'POST',
          url: '/api/v1/sync/push',
          headers: auth(user),
          payload: batch(device.deviceId, `batch-${i}`, {
            sequence: i,
            nodes: [{ localId: `n${i}`, labels: ['Note'], key: { namespace: 'test', id: `note-${i}` }, properties: { i } }],
            relationships: [],
          }),
        });
      }
      if (kind === 1) return ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth(user) });
      return ctx.app.inject({ method: 'GET', url: `/api/v1/sync/pull?deviceId=${device.deviceId}&since=0`, headers: auth(user) });
    });
    const responses = await Promise.all(requests);
    expect(responses.map((r) => r.statusCode)).toEqual(responses.map(() => 200));
    expect(maxInFlight).toBe(1);

    const versions = responses
      .filter((r) => r.json().batchId !== undefined)
      .map((r) => r.json().graphVersion as number)
      .sort((a, b) => a - b);
    expect(versions).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status).toMatchObject({ graphVersion: 10, knowledge: { nodes: 10 } });
  });

  it('answers 503 with Retry-After when the queue is saturated', async () => {
    const small = await createTestApp({ env: { DB_QUEUE_MAX_PENDING: '1' } });
    try {
      await registerDevice(small.app, 'alice');
      let release!: () => void;
      const blocker = small.app.services.queue.run('blocker', () => new Promise<void>((r) => (release = r)));
      const res = await small.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'QUEUE_FULL' });
      expect(res.headers['retry-after']).toBe('2');
      release();
      await blocker;
    } finally {
      await small.app.close();
    }
  });
});
