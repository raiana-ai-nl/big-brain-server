import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, batch, createTestApp, personBatch, registerDevice, type TestContext } from '../helpers/app.js';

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

  it('sends nothing for pushes that create no match', async () => {
    const sender = await registerDevice(ctx.app, 'alice', { pushToken: token('alice') });
    await registerDevice(ctx.app, 'bob', { pushToken: token('bob') });
    await push('alice', batch(sender.deviceId, 'b1'));
    await push('alice', batch(sender.deviceId, 'b1')); // re-sent
    await ctx.app.services.notifications.drain();
    expect(ctx.push.sent).toHaveLength(0);
  });

  it('skips inactive devices and devices without a token', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a-phone', personId: 'alice-id', pushToken: token('a-phone') });
    await registerDevice(ctx.app, 'alice', { deviceId: 'a-tablet' }); // no token
    await registerDevice(ctx.app, 'alice', { deviceId: 'a-old', pushToken: token('a-old') });
    await ctx.app.inject({ method: 'DELETE', url: '/api/v1/devices/a-old', headers: auth('alice') });
    await registerDevice(ctx.app, 'bob', { deviceId: 'b-phone', personId: 'bob-id', pushToken: token('b-phone') });

    await push('alice', personBatch('a-phone', 'b1', { id: 'alice-id', name: 'Alice', skills: ['Neo4j'] }));
    await push('bob', personBatch('b-phone', 'b1', { id: 'bob-id', name: 'Bob', skills: ['Neo4j'] }));
    await ctx.app.services.notifications.drain();

    expect(ctx.push.sent).toHaveLength(1);
    expect(ctx.push.sent[0]!.tokens.sort()).toEqual([token('a-phone'), token('b-phone')].sort());
  });

  it('forgets permanently invalid registration tokens', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a-phone', personId: 'alice-id', pushToken: token('stale') });
    await registerDevice(ctx.app, 'bob', { deviceId: 'b-phone', personId: 'bob-id', pushToken: token('b-phone') });
    ctx.push.invalidTokens.add(token('stale'));

    await push('alice', personBatch('a-phone', 'b1', { id: 'alice-id', name: 'Alice', skills: ['Neo4j'] }));
    await push('bob', personBatch('b-phone', 'b1', { id: 'bob-id', name: 'Bob', skills: ['Neo4j'] }));
    await ctx.app.services.notifications.drain();

    const device = (await ctx.app.inject({ method: 'GET', url: '/api/v1/devices/a-phone', headers: auth('alice') })).json();
    expect(device.hasPushToken).toBe(false);
  });

  it('supports direct sends to one or several devices', async () => {
    const a = await registerDevice(ctx.app, 'alice', { pushToken: token('a') });
    const b = await registerDevice(ctx.app, 'bob', { pushToken: token('b') });
    const svc = ctx.app.services.notifications;
    const one = await svc.sendToDevice(a.deviceId, { event: 'MATCH_FOUND', data: { matchId: 'm1' } });
    expect(one).toMatchObject({ attempted: 1, delivered: 1, deliveredDeviceIds: [a.deviceId] });
    const many = await svc.sendToDevices([a.deviceId, b.deviceId, 'unknown'], { event: 'MATCH_ACCEPTED', data: { matchId: 'm1' } });
    expect(many).toMatchObject({ attempted: 2, delivered: 2 });
  });
});
