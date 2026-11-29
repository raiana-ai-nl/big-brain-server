import { randomUUID } from 'node:crypto';
import type { PropertyValue, SyncStats } from '../schemas/sync.js';
import type { Params, Tx } from './database.js';
import { localMappingKey, type Resolution } from './entity-resolution.js';

/** Prefix of internal metadata properties on knowledge nodes/relationships (never returned to clients). */
export const INTERNAL_PROPERTY_PREFIX = 'bb_';

export interface FactConflict {
  entityKind: 'node' | 'relationship' | 'identity';
  entityId: string;
  property: string;
  existingValue: unknown;
  incomingValue: unknown;
  localId: string | null;
  resolution: 'KEPT_EXISTING' | 'REPLACED';
}

/**
 * Decides what happens when an incoming fact contradicts a stored one.
 * The default keeps the stored value and records the contradiction; it never
 * overwrites silently. Extension point for confidence scores, multi-source
 * corroboration and human/LLM review.
 */
export interface ConflictPolicy {
  decide(conflict: Omit<FactConflict, 'resolution'>, context: { incomingConfidence: number | undefined }): FactConflict['resolution'];
}

export class KeepExistingConflictPolicy implements ConflictPolicy {
  decide(): FactConflict['resolution'] {
    return 'KEPT_EXISTING';
  }
}

export interface ReconciliationContext {
  tx: Tx;
  brainId: string;
  deviceId: string;
  batchKey: string;
  /** Graph version that changed entities will carry if the batch commits with changes. */
  version: number;
  now: string;
  relationshipsDeduplicatedInBatch: number;
}

export interface ReconciliationOutcome {
  stats: SyncStats;
  changed: boolean;
  conflicts: FactConflict[];
  idMappings: Array<{ localId: string; id: string }>;
}

export interface ReconciliationService {
  apply(ctx: ReconciliationContext, resolution: Resolution): Promise<ReconciliationOutcome>;
}

type Props = Record<string, unknown>;

interface EntityWork {
  existed: boolean;
  props: Props;
  addProps: Props;
  labels: Set<string>;
  addLabels: Set<string>;
  created: boolean;
  touched: boolean;
}

export function valuesEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => valuesEqual(v, b[i]));
  if (typeof a === 'bigint' || typeof b === 'bigint') return String(a) === String(b);
  return a === b;
}

/** Strip internal bb_* metadata from stored properties. */
export function publicProperties(props: Props): Props {
  const out: Props = {};
  for (const [k, v] of Object.entries(props)) if (!k.startsWith(INTERNAL_PROPERTY_PREFIX)) out[k] = v;
  return out;
}

/**
 * Additive graph reconciliation:
 *  - new entities are created with all their labels/properties,
 *  - existing entities gain missing labels and properties,
 *  - differing values are contradictions handled by the ConflictPolicy,
 *  - relationships are deduplicated on (start, type, end),
 *  - provenance (batch -> entity) and local-id mappings are recorded.
 * Runs inside the caller's transaction; performs no external I/O.
 */
export class AdditiveReconciliationService implements ReconciliationService {
  constructor(private readonly policy: ConflictPolicy = new KeepExistingConflictPolicy()) {}

  async apply(ctx: ReconciliationContext, resolution: Resolution): Promise<ReconciliationOutcome> {
    const conflicts: FactConflict[] = [];
    const stats: SyncStats = {
      nodesCreated: 0,
      nodesMerged: 0,
      nodesUnchanged: 0,
      relationshipsCreated: 0,
      relationshipsMerged: 0,
      relationshipsUnchanged: 0,
      relationshipsDeduplicatedInBatch: ctx.relationshipsDeduplicatedInBatch,
      conflicts: 0,
    };

    // ---- Nodes -----------------------------------------------------------
    const nodeWork = new Map<string, EntityWork & { keyNamespace?: string; keyId?: string }>();
    const provenance: Array<{ id: string; localId: string; effect: string; confidence: number | null; matchedBy: string | null }> = [];
    const mappings: Array<{ key: string; localId: string; canonicalId: string }> = [];

    for (const r of resolution.nodes) {
      let w = nodeWork.get(r.canonicalId);
      if (!w) {
        w = {
          existed: r.existing !== null,
          props: { ...(r.existing?.properties ?? {}) },
          addProps: {},
          labels: new Set(r.existing?.labels ?? ['Knowledge']),
          addLabels: new Set(),
          created: false,
          touched: false,
          ...(r.node.key ? { keyNamespace: r.node.key.namespace, keyId: r.node.key.id } : {}),
        };
        nodeWork.set(r.canonicalId, w);
      }
      const createsEntity = !w.existed && !w.created;
      let changed = false;
      for (const label of r.node.labels) {
        if (!w.labels.has(label)) {
          w.labels.add(label);
          if (w.existed) w.addLabels.add(label);
          changed = true;
        }
      }
      changed =
        this.mergeProperties(w, r.node.properties ?? {}, 'node', r.canonicalId, r.node.localId, r.node.confidence, conflicts) || changed;

      if (r.remappedFrom) {
        conflicts.push({
          entityKind: 'identity',
          entityId: r.canonicalId,
          property: 'localId',
          existingValue: r.remappedFrom,
          incomingValue: r.canonicalId,
          localId: r.node.localId,
          resolution: 'REPLACED',
        });
      }

      let effect: string;
      if (createsEntity) {
        w.created = true;
        effect = 'created';
        stats.nodesCreated++;
      } else if (changed) {
        w.touched = true;
        effect = 'merged';
        stats.nodesMerged++;
      } else {
        effect = 'unchanged';
        stats.nodesUnchanged++;
      }
      provenance.push({
        id: r.canonicalId,
        localId: r.node.localId,
        effect,
        confidence: r.node.confidence ?? null,
        matchedBy: r.match?.matchedBy ?? null,
      });
      mappings.push({ key: localMappingKey(ctx.deviceId, 'n', r.node.localId), localId: r.node.localId, canonicalId: r.canonicalId });
    }

    const nodeCreates: Params[] = [];
    const nodeUpdates: Params[] = [];
    for (const [id, w] of nodeWork) {
      if (w.created) {
        const props: Props = {
          ...w.props,
          bb_id: id,
          bb_version: ctx.version,
          bb_createdVersion: ctx.version,
          bb_createdAt: ctx.now,
          bb_updatedAt: ctx.now,
        };
        if (w.keyNamespace) {
          props.bb_keyNamespace = w.keyNamespace;
          props.bb_keyId = w.keyId;
        }
        nodeCreates.push({ labels: [...w.labels], props: props as Params });
      } else if (w.touched) {
        nodeUpdates.push({
          id,
          labels: [...w.addLabels],
          props: { ...w.addProps, bb_version: ctx.version, bb_updatedAt: ctx.now } as Params,
        });
      }
    }

    const { tx } = ctx;
    if (nodeCreates.length > 0) {
      await tx.query('UNWIND $rows AS row CREATE (n:$(row.labels)) SET n += row.props', { rows: nodeCreates });
    }
    if (nodeUpdates.length > 0) {
      await tx.query(
        'UNWIND $rows AS row MATCH (n:Knowledge {bb_id: row.id}) SET n:$(row.labels) SET n += row.props',
        { rows: nodeUpdates },
      );
    }

    // ---- Relationships ---------------------------------------------------
    const existingRels = await this.loadRelationships(tx, resolution);
    const relWork = new Map<string, EntityWork & { startId: string; endId: string; type: string; maxConfidence: number | null }>();
    const relMappings: Array<{ key: string; localId: string; canonicalId: string }> = [];

    for (const r of resolution.relationships) {
      let w = relWork.get(r.canonicalId);
      if (!w) {
        const stored = existingRels.get(r.canonicalId);
        w = {
          existed: stored !== undefined,
          props: { ...(stored ?? {}) },
          addProps: {},
          labels: new Set(),
          addLabels: new Set(),
          created: false,
          touched: false,
          startId: r.startId,
          endId: r.endId,
          type: r.rel.type,
          maxConfidence: null,
        };
        relWork.set(r.canonicalId, w);
      }
      if (r.rel.confidence !== undefined) w.maxConfidence = Math.max(w.maxConfidence ?? 0, r.rel.confidence);
      const createsEntity = !w.existed && !w.created;
      const changed = this.mergeProperties(
        w,
        r.rel.properties ?? {},
        'relationship',
        r.canonicalId,
        r.rel.localId ?? null,
        r.rel.confidence,
        conflicts,
      );
      if (createsEntity) {
        w.created = true;
        stats.relationshipsCreated++;
      } else if (changed) {
        w.touched = true;
        stats.relationshipsMerged++;
      } else {
        stats.relationshipsUnchanged++;
      }
      if (r.rel.localId) {
        relMappings.push({ key: localMappingKey(ctx.deviceId, 'r', r.rel.localId), localId: r.rel.localId, canonicalId: r.canonicalId });
      }
    }

    const relCreates: Params[] = [];
    const relUpdates: Params[] = [];
    for (const [id, w] of relWork) {
      if (w.created) {
        const props: Props = {
          ...w.props,
          bb_id: id,
          bb_version: ctx.version,
          bb_createdVersion: ctx.version,
          bb_createdAt: ctx.now,
          bb_updatedAt: ctx.now,
          bb_sources: [ctx.batchKey],
        };
        if (w.maxConfidence !== null) props.bb_maxConfidence = w.maxConfidence;
        relCreates.push({ s: w.startId, e: w.endId, type: w.type, props: props as Params });
      } else {
        // Existing relationship: always record provenance; bump version only if it changed.
        const props: Props = w.touched ? { ...w.addProps, bb_version: ctx.version, bb_updatedAt: ctx.now } : {};
        relUpdates.push({ s: w.startId, e: w.endId, id, props: props as Params });
      }
    }
    if (relCreates.length > 0) {
      await tx.query(
        `UNWIND $rows AS row
         MATCH (a:Knowledge {bb_id: row.s}), (b:Knowledge {bb_id: row.e})
         CREATE (a)-[r:$(row.type)]->(b) SET r += row.props`,
        { rows: relCreates },
      );
    }
    if (relUpdates.length > 0) {
      await tx.query(
        `UNWIND $rows AS row
         MATCH (a:Knowledge {bb_id: row.s})-[r]->(b:Knowledge {bb_id: row.e}) WHERE r.bb_id = row.id
         SET r += row.props
         SET r.bb_sources = CASE WHEN $batchKey IN coalesce(r.bb_sources, []) THEN r.bb_sources
                                 ELSE coalesce(r.bb_sources, []) + $batchKey END`,
        { rows: relUpdates, batchKey: ctx.batchKey },
      );
    }

    // ---- Local id mappings, provenance, conflicts -------------------------
    const allMappings = [
      ...mappings.map((m) => ({ ...m, kind: 'n' })),
      ...relMappings.map((m) => ({ ...m, kind: 'r' })),
    ];
    if (allMappings.length > 0) {
      await tx.query(
        `UNWIND $rows AS row
         MERGE (m:SystemLocalId {key: row.key})
           ON CREATE SET m.deviceId = $deviceId, m.kind = row.kind, m.localId = row.localId, m.createdAt = $now
         SET m.canonicalId = row.canonicalId, m.updatedAt = $now`,
        { rows: allMappings, deviceId: ctx.deviceId, now: ctx.now },
      );
    }
    if (provenance.length > 0) {
      await tx.query(
        `MATCH (b:SystemSyncBatch {key: $batchKey})
         UNWIND $rows AS row
         MATCH (n:Knowledge {bb_id: row.id})
         CREATE (b)-[:SYSTEM_ASSERTED {localId: row.localId, effect: row.effect, confidence: row.confidence, matchedBy: row.matchedBy}]->(n)`,
        { batchKey: ctx.batchKey, rows: provenance },
      );
    }
    if (conflicts.length > 0) {
      await tx.query(
        `MATCH (b:SystemSyncBatch {key: $batchKey})
         UNWIND $rows AS row
         CREATE (b)-[:SYSTEM_RAISED]->(:SystemFactConflict {
           conflictId: row.conflictId, brainId: $brainId, entityKind: row.entityKind, entityId: row.entityId,
           property: row.property, existingValue: row.existingValue, incomingValue: row.incomingValue,
           localId: row.localId, resolution: row.resolution, status: 'OPEN', createdAt: $now })`,
        {
          batchKey: ctx.batchKey,
          brainId: ctx.brainId,
          now: ctx.now,
          rows: conflicts.map((c) => ({
            conflictId: randomUUID(),
            entityKind: c.entityKind,
            entityId: c.entityId,
            property: c.property,
            existingValue: JSON.stringify(c.existingValue),
            incomingValue: JSON.stringify(c.incomingValue),
            localId: c.localId,
            resolution: c.resolution,
          })),
        },
      );
    }
    stats.conflicts = conflicts.length;

    const changed =
      stats.nodesCreated + stats.nodesMerged + stats.relationshipsCreated + stats.relationshipsMerged > 0;
    const idMappings = resolution.nodes.map((r) => ({ localId: r.node.localId, id: r.canonicalId }));
    return { stats, changed, conflicts, idMappings };
  }

  /** Add missing properties; route differing values through the conflict policy. Returns true if anything changed. */
  private mergeProperties(
    w: EntityWork,
    incoming: Record<string, PropertyValue>,
    entityKind: 'node' | 'relationship',
    entityId: string,
    localId: string | null,
    confidence: number | undefined,
    conflicts: FactConflict[],
  ): boolean {
    let changed = false;
    for (const [key, value] of Object.entries(incoming)) {
      if (!(key in w.props)) {
        w.props[key] = value;
        if (w.existed || w.created) w.addProps[key] = value;
        changed = true;
        continue;
      }
      const existingValue = w.props[key];
      if (valuesEqual(existingValue, value)) continue;
      const base = { entityKind, entityId, property: key, existingValue, incomingValue: value, localId };
      const resolution = this.policy.decide(base, { incomingConfidence: confidence });
      conflicts.push({ ...base, resolution });
      if (resolution === 'REPLACED') {
        w.props[key] = value;
        if (w.existed || w.created) w.addProps[key] = value;
        changed = true;
      }
    }
    return changed;
  }

  private async loadRelationships(tx: Tx, resolution: Resolution): Promise<Map<string, Props>> {
    const unique = new Map(resolution.relationships.map((r) => [r.canonicalId, { s: r.startId, e: r.endId, id: r.canonicalId }]));
    if (unique.size === 0) return new Map();
    const rows = await tx.query<{ id: string; props: Props }>(
      `UNWIND $rows AS row
       MATCH (a:Knowledge {bb_id: row.s})-[r]->(b:Knowledge {bb_id: row.e}) WHERE r.bb_id = row.id
       RETURN row.id AS id, properties(r) AS props`,
      { rows: [...unique.values()] },
    );
    return new Map(rows.map((r) => [r.id, r.props]));
  }
}
