import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.js';
import { AccessPolicy } from '../../src/services/access-policy.js';
import { ExactDeduplicationService, canonicalJson } from '../../src/services/deduplication.js';
import { relationshipCanonicalId } from '../../src/services/entity-resolution.js';
import { contentHash, ownerKey, publicProperties, valuesEqual } from '../../src/services/reconciliation.js';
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
  it('drops exact duplicate relationships within a push', () => {
    const rel = { type: 'T', from: 'a', to: 'b' };
    expect(new ExactDeduplicationService().dedupeRelationshipsInBatch([rel, { ...rel }])).toMatchObject({ duplicatesRemoved: 1 });
  });
  it('derives deterministic relationship ids', () => {
    expect(relationshipCanonicalId('a', 'T', 'b')).toBe(relationshipCanonicalId('a', 'T', 'b'));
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
  it('fingerprints node content regardless of order and bookkeeping', () => {
    const hash = contentHash(['Knowledge', 'Skill'], { name: 'Neo4j', key: 'neo4j', bb_owners: ['x'] });
    expect(hash).toBe(contentHash(['Skill'], { key: 'neo4j', name: 'Neo4j' }));
    expect(hash).not.toBe(contentHash(['Skill'], { key: 'neo4j', name: 'neo4j' }));
    expect(hash).not.toBe(contentHash(['Language'], { key: 'neo4j', name: 'Neo4j' }));
    expect(contentHash(['A'], { born: 1815 })).toBe(contentHash(['A'], { born: 1815n }));
  });
  it('hashes owners so login ids never sit on the data', () => {
    expect(ownerKey('uid-alice')).toBe(ownerKey('uid-alice'));
    expect(ownerKey('uid-alice')).not.toBe(ownerKey('uid-bob'));
    expect(ownerKey('uid-alice')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('validatePushPayload', () => {
  const limits = { maxNodesPerBatch: 10, maxRelationshipsPerBatch: 10, pullMaxVersions: 10 };
  const payload = (over: Partial<SyncPushBody>): SyncPushBody => ({
    deviceId: 'd', batchId: 'b', sequence: 0, timestamp: '2026-01-01T00:00:00Z', nodes: [], relationships: [], ...over,
  });
  it('accepts a clean payload', () => {
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'Skill:neo4j', labels: ['A'], properties: { ok: 1 } }] }), limits)).not.toThrow();
  });
  it('rejects reserved names and duplicates', () => {
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'a', labels: ['Knowledge'] }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'a', labels: ['Device'] }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'a', labels: ['A'], properties: { BB_x: 1 } }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'a', labels: ['A'], properties: { 'bad-key': 1 } }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ nodes: [{ id: 'a', labels: ['A'] }, { id: 'a', labels: ['B'] }] }), limits)).toThrow();
    expect(() => validatePushPayload(payload({ relationships: [{ type: 'REGISTERED', from: 'a', to: 'b' }] }), limits)).toThrow();
  });
  it('enforces batch size limits with 413', () => {
    const nodes = Array.from({ length: 11 }, (_, i) => ({ id: `n${i}`, labels: ['A'] }));
    expect(() => validatePushPayload(payload({ nodes }), limits)).toThrow(expect.objectContaining({ statusCode: 413 }));
  });
});
