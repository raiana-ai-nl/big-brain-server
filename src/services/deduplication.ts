import { createHash } from 'node:crypto';
import type { SyncRelationship } from '../schemas/sync.js';

export interface RelationshipDedupResult {
  relationships: SyncRelationship[];
  duplicatesRemoved: number;
}

/**
 * Exact-duplicate relationships within one push. Re-sending a whole push is
 * already harmless: equal ids land on the same nodes, equal (start, type, end)
 * on the same relationships. Node matching lives in entity resolution.
 */
export interface DeduplicationService {
  dedupeRelationshipsInBatch(relationships: SyncRelationship[]): RelationshipDedupResult;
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
  dedupeRelationshipsInBatch(relationships: SyncRelationship[]): RelationshipDedupResult {
    const seen = new Set<string>();
    const unique: SyncRelationship[] = [];
    for (const rel of relationships) {
      const fingerprint = canonicalJson({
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
