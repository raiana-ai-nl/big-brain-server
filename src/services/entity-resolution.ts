import { randomUUID } from 'node:crypto';
import { validationFailed } from '../errors.js';
import type { NodeRef, StableKey, SyncNode, SyncRelationship } from '../schemas/sync.js';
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
  /** Which strategy matched (e.g. "stable-key", "local-mapping"). */
  matchedBy: string;
  /** 1.0 for deterministic matches; future probabilistic strategies report lower values. */
  confidence: number;
}

export interface ResolutionContext {
  tx: Tx;
  deviceId: string;
  /** device-local node id -> canonical id, from earlier batches of this device. */
  localMappings: Map<string, string>;
}

/**
 * One way of matching incoming nodes to existing canonical entities.
 * Strategies run in order; each sees only the nodes earlier strategies did
 * not match. Extension point for future strategies:
 *  - vector similarity search over node embeddings,
 *  - semantic entity resolution (aliases, normalised names + context),
 *  - LLM-assisted deduplication proposals.
 * Non-deterministic strategies should return confidence < 1 so that
 * reconciliation can treat them as proposals rather than facts.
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
  /** Set when the device's earlier mapping for this localId pointed to a different entity. */
  remappedFrom: string | null;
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

/** Canonical id of a node carrying a stable key: identical on every device. */
export function keyCanonicalId(key: StableKey): string {
  return `k_${sha256(`${key.namespace}\u0000${key.id}`).slice(0, 40)}`;
}

export function relationshipCanonicalId(startId: string, type: string, endId: string): string {
  return `r_${sha256(`${startId}\u0000${type}\u0000${endId}`).slice(0, 40)}`;
}

export function localMappingKey(deviceId: string, kind: 'n' | 'r', localId: string): string {
  return `${deviceId}|${kind}|${localId}`;
}

/** Deterministic: nodes with a stable key map to the key-derived canonical id. */
export class StableKeyStrategy implements EntityResolutionStrategy {
  readonly name = 'stable-key';
  async resolve(_ctx: ResolutionContext, nodes: SyncNode[]): Promise<Map<string, EntityMatch>> {
    const matches = new Map<string, EntityMatch>();
    for (const node of nodes) {
      if (node.key) matches.set(node.localId, { canonicalId: keyCanonicalId(node.key), matchedBy: this.name, confidence: 1 });
    }
    return matches;
  }
}

/** Deterministic: a localId this device already synchronised maps to the same entity again. */
export class LocalMappingStrategy implements EntityResolutionStrategy {
  readonly name = 'local-mapping';
  async resolve(ctx: ResolutionContext, nodes: SyncNode[]): Promise<Map<string, EntityMatch>> {
    const matches = new Map<string, EntityMatch>();
    for (const node of nodes) {
      const canonicalId = ctx.localMappings.get(node.localId);
      if (canonicalId) matches.set(node.localId, { canonicalId, matchedBy: this.name, confidence: 1 });
    }
    return matches;
  }
}

/**
 * Maps incoming nodes and relationship endpoints to canonical ids. Entities
 * are never merged on name equality: only stable keys and the device's own
 * earlier mappings identify an existing entity; everything else is new.
 */
export class EntityResolver {
  constructor(
    private readonly strategies: EntityResolutionStrategy[] = [new StableKeyStrategy(), new LocalMappingStrategy()],
  ) {}

  async resolve(tx: Tx, deviceId: string, nodes: SyncNode[], relationships: SyncRelationship[]): Promise<Resolution> {
    // 1. Load this device's existing local-id mappings for every local id the batch mentions.
    const referencedLocalIds = new Set<string>(nodes.map((n) => n.localId));
    for (const rel of relationships) {
      if (rel.from.localId) referencedLocalIds.add(rel.from.localId);
      if (rel.to.localId) referencedLocalIds.add(rel.to.localId);
    }
    const localMappings = await this.loadMappings(tx, deviceId, [...referencedLocalIds]);
    const ctx: ResolutionContext = { tx, deviceId, localMappings };

    // 2. Run strategies in order over still-unmatched nodes.
    const matches = new Map<string, EntityMatch>();
    let unmatched = nodes;
    for (const strategy of this.strategies) {
      if (unmatched.length === 0) break;
      const found = await strategy.resolve(ctx, unmatched);
      for (const [localId, match] of found) matches.set(localId, match);
      unmatched = unmatched.filter((n) => !matches.has(n.localId));
    }

    // 3. Assign canonical ids; new entities get a fresh id.
    const batchIds = new Map<string, string>();
    const partial = nodes.map((node) => {
      const match = matches.get(node.localId) ?? null;
      const canonicalId = match?.canonicalId ?? `n_${randomUUID()}`;
      batchIds.set(node.localId, canonicalId);
      const previous = localMappings.get(node.localId);
      return { node, canonicalId, match, remappedFrom: previous && previous !== canonicalId ? previous : null };
    });

    // 4. Resolve relationship endpoints.
    const batchCanonicalIds = new Set(batchIds.values());
    const unresolved: string[] = [];
    const endpointIdsToCheck = new Set<string>();
    const resolveRef = (ref: NodeRef, where: string): string | undefined => {
      if (ref.localId !== undefined) {
        const id = batchIds.get(ref.localId) ?? localMappings.get(ref.localId);
        if (!id) unresolved.push(`${where}: localId "${ref.localId}" is neither in this batch nor previously synchronised by this device`);
        return id;
      }
      const id = ref.key ? keyCanonicalId(ref.key) : ref.id!;
      if (!batchCanonicalIds.has(id)) endpointIdsToCheck.add(id);
      return id;
    };
    const rels: ResolvedRelationship[] = [];
    relationships.forEach((rel, i) => {
      const startId = resolveRef(rel.from, `relationships[${i}].from`);
      const endId = resolveRef(rel.to, `relationships[${i}].to`);
      if (startId && endId) rels.push({ rel, startId, endId, canonicalId: relationshipCanonicalId(startId, rel.type, endId) });
    });

    // 5. Load stored state for every candidate entity (also verifies key/id endpoints exist).
    const existing = await this.loadNodes(tx, [...new Set([...batchIds.values(), ...endpointIdsToCheck])]);
    for (const id of endpointIdsToCheck) {
      if (!existing.has(id)) unresolved.push(`relationship endpoint ${id} does not exist in the central graph`);
    }
    if (unresolved.length > 0) {
      throw validationFailed('Some relationship endpoints could not be resolved', { unresolved: unresolved.slice(0, 50) });
    }

    return {
      nodes: partial.map((p) => ({ ...p, existing: existing.get(p.canonicalId) ?? null })),
      relationships: rels,
    };
  }

  private async loadMappings(tx: Tx, deviceId: string, localIds: string[]): Promise<Map<string, string>> {
    if (localIds.length === 0) return new Map();
    const rows = await tx.query<{ localId: string; canonicalId: string }>(
      `UNWIND $keys AS k MATCH (m:SystemLocalId {key: k}) RETURN m.localId AS localId, m.canonicalId AS canonicalId`,
      { keys: localIds.map((id) => localMappingKey(deviceId, 'n', id)) },
    );
    return new Map(rows.map((r) => [r.localId, r.canonicalId]));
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
