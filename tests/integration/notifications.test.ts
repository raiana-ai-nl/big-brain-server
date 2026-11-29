import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, batch, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;

describe('push notifications', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const push = (user: 'alice' | 'bob', payload: object) =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth(user), payload });

  it('notifies the other authorised devices after a successful commit, with a content-free payload', async () => {
    const sender = await registerDevice(ctx.app, 'alice', { pushToken: token('sender') });
    await registerDevice(ctx.app, 'alice', { pushToken: token('alice-tablet') });
    await registerDevice(ctx.app, 'bob', { pushToken: token('bob-phone') });
    await registerDevice(ctx.app, 'bob'); // no token: skipped
    const inactive = await registerDevice(ctx.app, 'bob', { pushToken: token('bob-old') });
    await ctx.app.inject({ method: 'DELETE', url: `/api/v1/devices/${inactive.deviceId}`, headers: auth('bob') });

    const res = await push('alice', batch(sender.deviceId, 'b1'));
    expect(res.statusCode).toBe(200);
    await ctx.app.services.notifications.drain();

    expect(ctx.push.sent).toHaveLength(1);
    const [sent] = ctx.push.sent;
    expect(sent!.tokens.sort()).toEqual([token('alice-tablet'), token('bob-phone')].sort());
    expect(sent!.payload).toEqual({ event: 'GRAPH_UPDATED', data: { brainId: 'default', graphVersion: '1' }, collapseKey: 'graph-updated' });
    // No knowledge content leaks into the notification.
    expect(JSON.stringify(sent)).not.toContain('Ada');
  });

  it('does not notify for duplicate or no-op batches', async () => {
    const sender = await registerDevice(ctx.app, 'alice');
    await registerDevice(ctx.app, 'bob', { pushToken: token('bob') });
    await push('alice', batch(sender.deviceId, 'b1'));
    await push('alice', batch(sender.deviceId, 'b1')); // duplicate
    await push('alice', { ...batch(sender.deviceId, 'b2', { sequence: 2 }), relationships: [] }); // nothing new
    await ctx.app.services.notifications.drain();
    expect(ctx.push.sent).toHaveLength(1);
  });

  it('keeps committed knowledge when notification delivery fails', async () => {
    const sender = await registerDevice(ctx.app, 'alice');
    await registerDevice(ctx.app, 'bob', { pushToken: token('bob') });
    ctx.push.failWith = new Error('FCM unavailable');

    const res = await push('alice', batch(sender.deviceId, 'b1'));
    expect(res.statusCode).toBe(200);
    await ctx.app.services.notifications.drain();

    const status = (await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') })).json();
    expect(status).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 } });
  });

  it('forgets permanently invalid registration tokens', async () => {
    const sender = await registerDevice(ctx.app, 'alice');
    const stale = await registerDevice(ctx.app, 'bob', { pushToken: token('stale') });
    ctx.push.invalidTokens.add(token('stale'));

    await push('alice', batch(sender.deviceId, 'b1'));
    await ctx.app.services.notifications.drain();

    const device = (await ctx.app.inject({ method: 'GET', url: `/api/v1/devices/${stale.deviceId}`, headers: auth('bob') })).json();
    expect(device.hasPushToken).toBe(false);
  });

  it('supports direct sends to one or several devices', async () => {
    const a = await registerDevice(ctx.app, 'alice', { pushToken: token('a') });
    const b = await registerDevice(ctx.app, 'bob', { pushToken: token('b') });
    const svc = ctx.app.services.notifications;
    const one = await svc.sendToDevice(a.deviceId, { event: 'KNOWLEDGE_REQUESTED', data: { requestId: 'r1' } });
    expect(one).toMatchObject({ attempted: 1, delivered: 1 });
    const many = await svc.sendToDevices([a.deviceId, b.deviceId, 'unknown'], { event: 'SYNC_COMPLETED', data: {} });
    expect(many).toMatchObject({ attempted: 2, delivered: 2 });
  });
});
