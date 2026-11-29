import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';
import { AccessPolicy } from '../../src/services/access-policy.js';
import { ExactDeduplicationService, canonicalJson } from '../../src/services/deduplication.js';
import { keyCanonicalId, relationshipCanonicalId } from '../../src/services/entity-resolution.js';
import { publicProperties, valuesEqual } from '../../src/services/reconciliation.js';
import { validatePushPayload } from '../../src/services/synchronisation.js';
import type { SyncPushBody } from '../../src/schemas/sync.js';

describe('config', () => {
  it('applies defaults', () => {
    const c = loadConfig({});
    expect(c).toMatchObject({ host: '0.0.0.0', port: 8443, tls: { enabled: false }, brainId: 'default', apiDocsEnabled: true });
  });
  it('parses env values and disables docs in production by default', () => {
    const c = loadConfig({ NODE_ENV: 'production', PORT: '9443', TLS_ENABLED: 'true', ALLOWED_EMAILS: 'A@x.com, b@y.com' });
    expect(c).toMatchObject({ port: 9443, tls: { enabled: true }, apiDocsEnabled: false, access: { allowedEmails: ['a@x.com', 'b@y.com'] } });
  });
  it.each([
    [{ PORT: 'abc' }],
    [{ TLS_ENABLED: 'maybe' }],
    [{ NODE_ENV: 'staging' }],
    [{ BRAIN_ID: 'bad id!' }],
    [{ LOG_LEVEL: 'loud' }],
  ])('rejects invalid %o', (env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });
});

describe('AccessPolicy', () => {
  const id = (uid: string, email?: string, emailVerified = true) => ({ uid, email, emailVerified, signInProvider: undefined });
  const base = { allowedUids: [], allowedEmails: [], allowedEmailDomains: [], requireEmailVerified: false };
  it('admits everyone when no allow-list is configured', () => {
    expect(new AccessPolicy(base).isAllowed(id('u1'))).toBe(true);
  });
  it('admits by uid, verified email or verified email domain', () => {
    const p = new AccessPolicy({ ...base, allowedUids: ['u1'], allowedEmails: ['a@x.com'], allowedEmailDomains: ['corp.com'] });
    expect(p.isAllowed(id('u1'))).toBe(true);
    expect(p.isAllowed(id('u2', 'A@x.com'))).toBe(true);
    expect(p.isAllowed(id('u3', 'z@corp.com'))).toBe(true);
    expect(p.isAllowed(id('u4', 'z@corp.com', false))).toBe(false);
    expect(p.isAllowed(id('u5', 'z@other.com'))).toBe(false);
  });
  it('can require verified email', () => {
    expect(new AccessPolicy({ ...base, requireEmailVerified: true }).isAllowed(id('u1', 'a@b.c', false))).toBe(false);
  });
});

describe('deduplication primitives', () => {
  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canonicalJson({ a: [1, { c: 3, d: 2 }], b: 1 }));
  });
  it('fingerprints payloads by content', () => {
    const d = new ExactDeduplicationService();
    const p = { deviceId: 'd', batchId: 'b', sequence: 1, timestamp: 't', nodes: [], relationships: [] } as SyncPushBody;
    expect(d.fingerprint(p).key).toBe('d|b');
    expect(d.fingerprint(p).payloadHash).toBe(d.fingerprint({ ...p }).payloadHash);
    expect(d.fingerprint(p).payloadHash).not.toBe(d.fingerprint({ ...p, sequence: 2 }).payloadHash);
  });
  it('derives deterministic canonical ids', () => {
    expect(keyCanonicalId({ namespace: 'isbn', id: '1' })).toBe(keyCanonicalId({ namespace: 'isbn', id: '1' }));
    expect(keyCanonicalId({ namespace: 'isbn', id: '1' })).not.toBe(keyCanonicalId({ namespace: 'doi', id: '1' }));
    expect(relationshipCanonicalId('a', 'T', 'b')).not.toBe(relationshipCanonicalId('b', 'T', 'a'));
  });
});

describe('reconciliation helpers', () => {
  it('compares property values structurally', () => {
    expect(valuesEqual([1, 2], [1, 2])).toBe(true);
    expect(valuesEqual([1, 2], [2, 1])).toBe(false);
    expect(valuesEqual('1', 1)).toBe(false);
  });
  it('strips internal metadata', () => {
    expect(publicProperties({ bb_id: 'x', bb_version: 1, name: 'n' })).toEqual({ name: 'n' });
  });
});

describe('validatePushPayload', () => {
  const limits = { maxNodesPerBatch: 10, maxRelationshipsPerBatch: 10, pullMaxVersions: 10 };
  const payload = (over: Partial<SyncPushBody>): SyncPushBody => ({
    deviceId: 'd', batchId: 'b', sequence: 0, timestamp: '2026-01-01T00:00:00Z', nodes: [], relationships: [], ...over,
  });
  it('accepts a clean payload', () => {
    expect(() => validatePushPayload(payload({ nodes: [{ localId: 'a', labels: ['A'], properties: { ok: 1 } }] }), limits)).not.toThrow();
  });
  it('rejects reserved names and duplicates', () => {
    expect(() => validatePushPayload(payload({ nodes: [{ localId: 'a', labels: ['Knowledge'] }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ localId: 'a', labels: ['A'], properties: { BB_x: 1 } }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ localId: 'a', labels: ['A'], properties: { 'bad-key': 1 } }] }), limits)).toThrow();
  });
  it('enforces batch size limits with 413', () => {
    const nodes = Array.from({ length: 11 }, (_, i) => ({ localId: `n${i}`, labels: ['A'] }));
    expect(() => validatePushPayload(payload({ nodes }), limits)).toThrow(expect.objectContaining({ statusCode: 413 }));
  });
});
