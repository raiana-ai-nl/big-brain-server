import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, registerDevice, type TestContext } from '../helpers/app.js';

const TOKEN_A = 'fcm-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_B = 'fcm-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('device management', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const req = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, user: 'alice' | 'bob', payload?: object) =>
    ctx.app.inject({ method, url, headers: auth(user), ...(payload ? { payload } : {}) });

  it('registers a device (201) and re-registers idempotently (200)', async () => {
    const body = { deviceId: 'phone-1', name: 'Pixel', platform: 'android', appVersion: '1.0.0' };
    const first = await req('POST', '/api/v1/devices/register', 'alice', body);
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ id: 'phone-1', name: 'Pixel', platform: 'android', active: true, hasPushToken: false });
    const again = await req('POST', '/api/v1/devices/register', 'alice', { ...body, name: 'Pixel 9' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ name: 'Pixel 9', registeredAt: first.json().registeredAt });
  });

  it('validates registration payloads', async () => {
    const res = await req('POST', '/api/v1/devices/register', 'alice', { deviceId: 'x', name: 'y', platform: 'nokia' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('lists, gets and updates only the caller’s devices', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a1' });
    await registerDevice(ctx.app, 'alice', { deviceId: 'a2' });
    await registerDevice(ctx.app, 'bob', { deviceId: 'b1' });

    const list = (await req('GET', '/api/v1/devices', 'alice')).json();
    expect(list.devices.map((d: { id: string }) => d.id).sort()).toEqual(['a1', 'a2']);

    expect((await req('GET', '/api/v1/devices/a1', 'alice')).statusCode).toBe(200);
    expect((await req('GET', '/api/v1/devices/a1', 'bob')).statusCode).toBe(403);
    expect((await req('GET', '/api/v1/devices/unknown', 'alice')).statusCode).toBe(404);
    expect((await req('PATCH', '/api/v1/devices/a1', 'bob', { name: 'stolen' })).statusCode).toBe(403);
    expect((await req('PUT', '/api/v1/devices/a1/push-token', 'bob', { pushToken: TOKEN_A })).statusCode).toBe(403);
    expect((await req('DELETE', '/api/v1/devices/a1', 'bob')).statusCode).toBe(403);

    const patched = await req('PATCH', '/api/v1/devices/a1', 'alice', { name: 'Work phone' });
    expect(patched.json()).toMatchObject({ id: 'a1', name: 'Work phone' });
    expect((await req('PATCH', '/api/v1/devices/a1', 'alice', {})).statusCode).toBe(400);
  });

  it('refuses to register a device id owned by another user', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'shared' });
    const res = await req('POST', '/api/v1/devices/register', 'bob', { deviceId: 'shared', name: 'x', platform: 'ios' });
    expect(res.statusCode).toBe(409);
  });

  it('registers and updates push tokens without ever returning them', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a1' });
    const res = await req('PUT', '/api/v1/devices/a1/push-token', 'alice', { pushToken: TOKEN_A });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ hasPushToken: true, pushTokenUpdatedAt: expect.any(String) });
    expect(res.body).not.toContain(TOKEN_A);

    // Token rotation.
    const rotated = await req('PUT', '/api/v1/devices/a1/push-token', 'alice', { pushToken: TOKEN_B });
    expect(rotated.json().hasPushToken).toBe(true);

    // The same token moving to another device (app reinstall) is released from the old record.
    await registerDevice(ctx.app, 'alice', { deviceId: 'a2', pushToken: TOKEN_B });
    expect((await req('GET', '/api/v1/devices/a1', 'alice')).json().hasPushToken).toBe(false);
    expect((await req('GET', '/api/v1/devices/a2', 'alice')).json().hasPushToken).toBe(true);
  });

  it('rejects malformed push tokens', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a1' });
    expect((await req('PUT', '/api/v1/devices/a1/push-token', 'alice', { pushToken: 'short' })).statusCode).toBe(400);
  });

  it('deactivates devices and reactivates them on re-registration', async () => {
    await registerDevice(ctx.app, 'alice', { deviceId: 'a1', pushToken: TOKEN_A });
    const del = await req('DELETE', '/api/v1/devices/a1', 'alice');
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ active: false, hasPushToken: false, deactivatedAt: expect.any(String) });

    expect((await req('GET', '/api/v1/devices', 'alice')).json().devices).toHaveLength(0);
    expect((await req('GET', '/api/v1/devices?includeInactive=true', 'alice')).json().devices).toHaveLength(1);
    expect((await req('PUT', '/api/v1/devices/a1/push-token', 'alice', { pushToken: TOKEN_A })).statusCode).toBe(403);

    const re = await req('POST', '/api/v1/devices/register', 'alice', { deviceId: 'a1', name: 'back', platform: 'ios' });
    expect(re.statusCode).toBe(200);
    expect(re.json()).toMatchObject({ active: true, deactivatedAt: null });
  });
});
