import { createHash } from 'node:crypto';
import type { SyncPushBody, SyncRelationship, SyncResult } from '../schemas/sync.js';
import type { Tx } from './database.js';

export interface BatchFingerprint {
  /** Idempotency key: "<deviceId>|<batchId>" (unique constraint on SystemSyncBatch.key). */
  key: string;
  /** SHA-256 over the canonical JSON of the whole payload. */
  payloadHash: string;
}

export interface ExistingBatch {
  status: 'COMMITTED' | 'FAILED';
  payloadHash: string;
  result: SyncResult | null;
}

export interface RelationshipDedupResult {
  relationships: SyncRelationship[];
  duplicatesRemoved: number;
}

/**
 * Exact deduplication: batch-level idempotency and exact-duplicate
 * relationships within a batch. Node-level matching lives in entity
 * resolution; cross-batch relationship dedup in reconciliation.
 */
export interface DeduplicationService {
  fingerprint(payload: SyncPushBody): BatchFingerprint;
  findExistingBatch(tx: Tx, key: string): Promise<ExistingBatch | undefined>;
  dedupeRelationshipsInBatch(relationships: SyncRelationship[]): RelationshipDedupResult;
}

export function batchKey(deviceId: string, batchId: string): string {
  return `${deviceId}|${batchId}`;
}

/** Deterministic JSON: object keys sorted recursively, so equal payloads hash equally regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export class ExactDeduplicationService implements DeduplicationService {
  fingerprint(payload: SyncPushBody): BatchFingerprint {
    return { key: batchKey(payload.deviceId, payload.batchId), payloadHash: sha256(canonicalJson(payload)) };
  }

  async findExistingBatch(tx: Tx, key: string): Promise<ExistingBatch | undefined> {
    const row = await tx.one<{ status: 'COMMITTED' | 'FAILED'; payloadHash: string; resultJson: string | null }>(
      `MATCH (b:SystemSyncBatch {key: $key})
       RETURN b.status AS status, b.payloadHash AS payloadHash, b.resultJson AS resultJson`,
      { key },
    );
    if (!row) return undefined;
    return {
      status: row.status,
      payloadHash: row.payloadHash,
      result: row.resultJson ? (JSON.parse(row.resultJson) as SyncResult) : null,
    };
  }

  dedupeRelationshipsInBatch(relationships: SyncRelationship[]): RelationshipDedupResult {
    const seen = new Set<string>();
    const unique: SyncRelationship[] = [];
    for (const rel of relationships) {
      const fingerprint = canonicalJson({
        localId: rel.localId ?? null,
        type: rel.type,
        from: rel.from,
        to: rel.to,
        properties: rel.properties ?? {},
        confidence: rel.confidence ?? null,
      });
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      unique.push(rel);
    }
    return { relationships: unique, duplicatesRemoved: relationships.length - unique.length };
  }
}
