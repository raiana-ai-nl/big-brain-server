import { validationFailed } from '../errors.js';
import type { SyncNode, SyncRelationship } from '../schemas/sync.js';
import type { Tx } from './database.js';
import { sha256 } from './deduplication.js';

/** Stored state of a canonical knowledge node. */
export interface KnowledgeNodeState {
  labels: string[];
  /** All stored properties, including internal bb_* metadata. */
  properties: Record<string, unknown>;
}

export interface EntityMatch {
  canonicalId: string;
  /** Which rule matched (e.g. "same-id"). */
  matchedBy: string;
  /** 1.0 for deterministic matches; future probabilistic rules report lower values. */
  confidence: number;
}

export interface ResolutionContext {
  tx: Tx;
  deviceId: string;
}

/**
 * A matching rule that maps an incoming node onto a different existing node
 * (e.g. name variants of one company). Rules run in order; each sees only the
 * nodes earlier rules did not match. Non-deterministic rules should return
 * confidence < 1 so that reconciliation can treat them as proposals.
 */
export interface EntityResolutionStrategy {
  readonly name: string;
  resolve(ctx: ResolutionContext, nodes: SyncNode[]): Promise<Map<string, EntityMatch>>;
}

export interface ResolvedNode {
  node: SyncNode;
  canonicalId: string;
  match: EntityMatch | null;
  /** Stored state before this batch, or null when the entity is new. */
  existing: KnowledgeNodeState | null;
}

export interface ResolvedRelationship {
  rel: SyncRelationship;
  startId: string;
  endId: string;
  /** Deterministic: same (start, type, end) => same relationship. */
  canonicalId: string;
}

export interface Resolution {
  nodes: ResolvedNode[];
  relationships: ResolvedRelationship[];
}

export function relationshipCanonicalId(startId: string, type: string, endId: string): string {
  return `r_${sha256(`${startId}\u0000${type}\u0000${endId}`).slice(0, 40)}`;
}

/**
 * Maps incoming nodes and relationship endpoints to Big Brain ids. A node's
 * own id is its Big Brain id, so the same id from any phone is one node;
 * matching rules (none by default) may map a node onto another one.
 */
export class EntityResolver {
  constructor(private readonly strategies: EntityResolutionStrategy[] = []) {}

  async resolve(tx: Tx, deviceId: string, nodes: SyncNode[], relationships: SyncRelationship[]): Promise<Resolution> {
    // 1. Run matching rules over still-unmatched nodes; the rest keep their own id.
    const ctx: ResolutionContext = { tx, deviceId };
    const matches = new Map<string, EntityMatch>();
    let unmatched = nodes;
    for (const strategy of this.strategies) {
      if (unmatched.length === 0) break;
      const found = await strategy.resolve(ctx, unmatched);
      for (const [id, match] of found) matches.set(id, match);
      unmatched = unmatched.filter((n) => !matches.has(n.id));
    }
    const batchIds = new Map(nodes.map((n) => [n.id, matches.get(n.id)?.canonicalId ?? n.id]));

    // 2. Relationship endpoints: a node in this batch, or one already in the brain.
    const endpointIdsToCheck = new Set<string>();
    const resolveRef = (id: string): string => {
      const inBatch = batchIds.get(id);
      if (inBatch !== undefined) return inBatch;
      endpointIdsToCheck.add(id);
      return id;
    };
    const rels: ResolvedRelationship[] = relationships.map((rel) => {
      const startId = resolveRef(rel.from);
      const endId = resolveRef(rel.to);
      return { rel, startId, endId, canonicalId: relationshipCanonicalId(startId, rel.type, endId) };
    });

    // 3. Load stored state for every candidate entity (also verifies endpoints outside the batch exist).
    const existing = await this.loadNodes(tx, [...new Set([...batchIds.values(), ...endpointIdsToCheck])]);
    const unresolved = [...endpointIdsToCheck]
      .filter((id) => !existing.has(id))
      .map((id) => `relationship endpoint "${id}" is neither in this batch nor in the brain`);
    if (unresolved.length > 0) {
      throw validationFailed('Some relationship endpoints could not be resolved', { unresolved: unresolved.slice(0, 50) });
    }

    return {
      nodes: nodes.map((node) => {
        const canonicalId = batchIds.get(node.id)!;
        const stored = existing.get(canonicalId) ?? null;
        const match = matches.get(node.id) ?? (stored ? { canonicalId, matchedBy: 'same-id', confidence: 1 } : null);
        return { node, canonicalId, match, existing: stored };
      }),
      relationships: rels,
    };
  }

  private async loadNodes(tx: Tx, ids: string[]): Promise<Map<string, KnowledgeNodeState>> {
    if (ids.length === 0) return new Map();
    const rows = await tx.query<{ id: string; labels: string[]; props: Record<string, unknown> }>(
      `UNWIND $ids AS id MATCH (n:Knowledge {bb_id: id}) RETURN id, labels(n) AS labels, properties(n) AS props`,
      { ids },
    );
    return new Map(rows.map((r) => [r.id, { labels: r.labels, properties: r.props }]));
  }
}
