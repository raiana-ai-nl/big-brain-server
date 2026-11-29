import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { InvalidTokenError } from '../../src/types/identity.js';
import { FakePush, auth, createTestApp, registerDevice, tempDir, testConfig, type TestContext } from '../helpers/app.js';

describe('startup and health', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('serves /health without authentication', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('reports readiness with database and queue state', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ready', database: { ready: true }, queue: { closed: false }, shuttingDown: false });
  });

  it('propagates a caller-supplied request id', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/health', headers: { 'x-request-id': 'abc-123' } });
    expect(res.headers['x-request-id']).toBe('abc-123');
  });

  it('returns JSON errors for unknown routes', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ statusCode: 404, code: 'NOT_FOUND', requestId: expect.any(String) });
  });

  it('does not expose API docs unless enabled', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(404);
  });

  it('exposes Swagger UI when API_DOCS_ENABLED=true', async () => {
    const docs = await createTestApp({ env: { API_DOCS_ENABLED: 'true' } });
    try {
      const res = await docs.app.inject({ method: 'GET', url: '/docs/json' });
      expect(res.statusCode).toBe(200);
      const spec = res.json();
      expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/api/v1/sync/push', '/api/v1/devices/register', '/health']));
    } finally {
      await docs.app.close();
    }
  });
});

describe('authentication and authorisation', () => {
  let ctx: TestContext;
  beforeAll(async () => {
    // Only example.com accounts are admitted; mallory@evil.test is authenticated but not authorised.
    ctx = await createTestApp({ env: { ALLOWED_EMAIL_DOMAINS: 'example.com' } });
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  const protectedRoutes = [
    ['GET', '/api/v1/devices'],
    ['POST', '/api/v1/devices/register'],
    ['GET', '/api/v1/devices/x'],
    ['PATCH', '/api/v1/devices/x'],
    ['PUT', '/api/v1/devices/x/push-token'],
    ['DELETE', '/api/v1/devices/x'],
    ['POST', '/api/v1/sync/push'],
    ['GET', '/api/v1/sync/status/b1?deviceId=x'],
    ['GET', '/api/v1/sync/pull?deviceId=x'],
    ['GET', '/api/v1/brain/status'],
  ] as const;

  it.each(protectedRoutes)('%s %s requires a token (401)', async (method, url) => {
    const res = await ctx.app.inject({ method, url, payload: method === 'GET' || method === 'DELETE' ? undefined : {} });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it.each([
    ['malformed header', { authorization: 'Token abc' }],
    ['not a JWT', { authorization: 'Bearer abc' }],
    ['unknown token', { authorization: 'Bearer tok.nobody.sig' }],
    ['expired token', { authorization: 'Bearer tok.expired.sig' }],
  ])('rejects %s with 401', async (_name, headers) => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers });
    expect(res.statusCode).toBe(401);
  });

  it('accepts a valid token', async () => {
    await registerDevice(ctx.app, 'alice');
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
    expect(res.statusCode).toBe(200);
  });

  it('returns 403 for authenticated users outside the access policy', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth('mallory') });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('ignores user ids supplied in the body', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/devices/register',
      headers: auth('bob'),
      payload: { deviceId: 'bob-dev', name: 'x', platform: 'android', uid: 'uid-alice', ownerUid: 'uid-alice' },
    });
    expect(res.statusCode).toBe(201);
    const aliceDevices = (await ctx.app.inject({ method: 'GET', url: '/api/v1/devices', headers: auth('alice') })).json();
    expect(aliceDevices.devices.map((d: { id: string }) => d.id)).not.toContain('bob-dev');
  });

  it('returns 503 (not 401) when token verification infrastructure fails', async () => {
    const app = await buildApp(testConfig(`${tempDir()}/relate`), {
      logger: false,
      push: new FakePush(),
      verifier: {
        async verify() {
          throw Object.assign(new Error('network down'), { code: 'app/network-error' });
        },
      },
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
      expect(res.statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it('distinguishes InvalidTokenError from other failures', () => {
    expect(new InvalidTokenError('x', 'auth/id-token-expired').reason).toBe('auth/id-token-expired');
  });
});
