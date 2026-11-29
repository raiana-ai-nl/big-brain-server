#!/usr/bin/env node
/**
 * End-to-end smoke test against a running Big Brain server.
 *
 *   NODE_EXTRA_CA_CERTS=certs/rootCA.pem \
 *   ID_TOKEN=<Firebase ID token> [ID_TOKEN_2=<token of a second user>] \
 *   node scripts/smoke-test.mjs https://192.168.1.100:8443 [--read-only]
 *
 * TLS verification stays ON: trust the local CA via NODE_EXTRA_CA_CERTS.
 * Creates a device "smoke-<random>" and one sync batch, then deactivates the device.
 * --read-only only checks health, readiness and brain status.
 */
const base = process.argv[2];
const readOnly = process.argv.includes('--read-only');
const token = process.env.ID_TOKEN;
const token2 = process.env.ID_TOKEN_2;
if (!base || !token) {
  console.error('usage: ID_TOKEN=... node scripts/smoke-test.mjs https://<host>:<port> [--read-only]');
  process.exit(2);
}

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
};
const call = async (method, path, { body, auth = token } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
};

const health = await call('GET', '/health', { auth: null });
check('GET /health', health.status === 200);
const ready = await call('GET', '/ready', { auth: null });
check('GET /ready', ready.status === 200, ready.json?.status);
const noAuth = await call('GET', '/api/v1/brain/status', { auth: null });
check('protected endpoint without token -> 401', noAuth.status === 401);
const badAuth = await call('GET', '/api/v1/brain/status', { auth: 'not.a.token' });
check('protected endpoint with invalid token -> 401', badAuth.status === 401);

const before = await call('GET', '/api/v1/brain/status');
check('GET /api/v1/brain/status', before.status === 200 || before.status === 403, `status ${before.status}`);

if (!readOnly) {
  const deviceId = `smoke-${Math.random().toString(36).slice(2, 10)}`;
  const reg = await call('POST', '/api/v1/devices/register', { body: { deviceId, name: 'Smoke test', platform: 'other' } });
  check('register device', reg.status === 201, `status ${reg.status}`);

  const batchId = `smoke-batch-${Date.now()}`;
  const payload = {
    deviceId, batchId, sequence: 1, timestamp: new Date().toISOString(),
    nodes: [
      { localId: 'n1', labels: ['SmokeTest'], key: { namespace: 'smoke', id: deviceId }, properties: { createdBy: 'smoke-test' } },
      { localId: 'n2', labels: ['SmokeTest'], properties: { note: 'second node' } },
    ],
    relationships: [{ type: 'RELATES_TO', from: { localId: 'n1' }, to: { localId: 'n2' } }],
    source: { app: 'smoke-test' },
  };
  const pushed = await call('POST', '/api/v1/sync/push', { body: payload });
  check('push batch', pushed.status === 200 && pushed.json.status === 'COMMITTED', `graphVersion ${pushed.json.graphVersion}`);
  const again = await call('POST', '/api/v1/sync/push', { body: payload });
  check('re-push is idempotent', again.status === 200 && again.json.duplicate === true && again.json.graphVersion === pushed.json.graphVersion);
  const reused = await call('POST', '/api/v1/sync/push', { body: { ...payload, sequence: 2 } });
  check('reused batchId with different payload -> 409', reused.status === 409);
  const status = await call('GET', `/api/v1/sync/status/${batchId}?deviceId=${deviceId}`);
  check('batch status', status.status === 200 && status.json.status === 'COMMITTED');
  const since = Math.max(0, pushed.json.graphVersion - 1);
  const pulled = await call('GET', `/api/v1/sync/pull?deviceId=${deviceId}&since=${since}`);
  check('pull since previous version', pulled.status === 200 && pulled.json.nodes.length >= 2, `${pulled.json.nodes?.length} nodes`);

  if (token2) {
    const other = await call('GET', `/api/v1/devices/${deviceId}`, { auth: token2 });
    check("second user cannot read first user's device -> 403", other.status === 403);
  }
  const del = await call('DELETE', `/api/v1/devices/${deviceId}`);
  check('deactivate device', del.status === 200 && del.json.active === false);
}

const after = await call('GET', '/api/v1/brain/status');
if (after.status === 200) console.log('brain status:', JSON.stringify(after.json));
console.log(failures === 0 ? '\nAll checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
