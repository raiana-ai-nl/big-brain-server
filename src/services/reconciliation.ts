import { randomUUID } from 'node:crypto';
import type { PropertyValue, SyncStats } from '../schemas/sync.js';
import type { Params, Tx } from './database.js';
import { canonicalJson, sha256 } from './deduplication.js';
import type { Resolution } from './entity-resolution.js';

/** Prefix of internal metadata properties on knowledge nodes/relationships (never returned to clients). */
export const INTERNAL_PROPERTY_PREFIX = 'bb_';

export interface FactConflict {
  entityKind: 'node' | 'relationship';
  entityId: string;
  property: string;
  existingValue: unknown;
  incomingValue: unknown;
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
  /** The pushing account as it appears in bb_owners (see ownerKey). */
  owner: string;
  /** Graph version that changed entities will carry if the batch commits with changes. */
  version: number;
  now: string;
  relationshipsDeduplicatedInBatch: number;
}

export interface ReconciliationOutcome {
  stats: SyncStats;
  changed: boolean;
  conflicts: FactConflict[];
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

const plain = (v: unknown): unknown => (typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v);

/** Fingerprint of a node's content: its own labels and properties in any order (Knowledge and bb_* left out). */
export function contentHash(labels: Iterable<string>, props: Props): string {
  const own = [...new Set(labels)].filter((l) => l !== 'Knowledge').sort();
  const values = Object.fromEntries(Object.entries(publicProperties(props)).map(([k, v]) => [k, plain(v)]));
  return sha256(canonicalJson({ labels: own, properties: values }));
}

/** How an account appears in bb_owners: a hash, so login ids never sit on the data. */
export function ownerKey(uid: string): string {
  return sha256(`owner\u0000${uid}`).slice(0, 16);
}

/**
 * Additive graph reconciliation:
 *  - new entities are created with all their labels/properties,
 *  - existing entities gain missing labels and properties,
 *  - differing values are contradictions handled by the ConflictPolicy,
 *  - relationships are deduplicated on (start, type, end),
 *  - every node and relationship lists the accounts that sent it in bb_owners,
 *  - every node carries bb_hash; an incoming node with the stored hash is skipped.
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
    const nodeWork = new Map<string, EntityWork & { maxConfidence: number | null }>();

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
          maxConfidence: null,
        };
        nodeWork.set(r.canonicalId, w);
      }
      if (r.node.confidence !== undefined) w.maxConfidence = Math.max(w.maxConfidence ?? 0, r.node.confidence);
      const createsEntity = !w.existed && !w.created;
      // Same fingerprint as the stored node: nothing to add and nothing to contradict.
      const sameAsStored =
        w.existed && !w.touched && w.props.bb_hash === contentHash(r.node.labels, r.node.properties ?? {});
      let changed = false;
      if (!sameAsStored) {
        for (const label of r.node.labels) {
          if (!w.labels.has(label)) {
            w.labels.add(label);
            if (w.existed) w.addLabels.add(label);
            changed = true;
          }
        }
        changed = this.mergeProperties(w, r.node.properties ?? {}, 'node', r.canonicalId, r.node.confidence, conflicts) || changed;
      }

      if (createsEntity) {
        w.created = true;
        stats.nodesCreated++;
      } else if (changed) {
        w.touched = true;
        stats.nodesMerged++;
      } else {
        stats.nodesUnchanged++;
      }
    }

    const nodeCreates: Params[] = [];
    const nodeUpdates: Params[] = [];
    const nodesOwned: string[] = [];
    for (const [id, w] of nodeWork) {
      if (w.created) {
        const props: Props = {
          ...w.props,
          bb_id: id,
          bb_hash: contentHash(w.labels, w.props),
          bb_owners: [ctx.owner],
          bb_version: ctx.version,
          bb_createdVersion: ctx.version,
          bb_createdAt: ctx.now,
          bb_updatedAt: ctx.now,
        };
        if (w.maxConfidence !== null) props.bb_maxConfidence = w.maxConfidence;
        nodeCreates.push({ labels: [...w.labels], props: props as Params });
        continue;
      }
      nodesOwned.push(id);
      if (w.touched) {
        nodeUpdates.push({
          id,
          labels: [...w.addLabels],
          props: {
            ...w.addProps,
            bb_hash: contentHash(w.labels, w.props),
            bb_version: ctx.version,
            bb_updatedAt: ctx.now,
          } as Params,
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
    // Ownership is bookkeeping: it does not change what phones see, so it does not bump bb_version.
    if (nodesOwned.length > 0) {
      await tx.query(
        `UNWIND $ids AS id MATCH (n:Knowledge {bb_id: id}) WHERE NOT $owner IN coalesce(n.bb_owners, [])
         SET n.bb_owners = coalesce(n.bb_owners, []) + $owner`,
        { ids: nodesOwned, owner: ctx.owner },
      );
    }

    // ---- Relationships ---------------------------------------------------
    const existingRels = await this.loadRelationships(tx, resolution);
    const relWork = new Map<string, EntityWork & { startId: string; endId: string; type: string; maxConfidence: number | null }>();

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
      const changed = this.mergeProperties(w, r.rel.properties ?? {}, 'relationship', r.canonicalId, r.rel.confidence, conflicts);
      if (createsEntity) {
        w.created = true;
        stats.relationshipsCreated++;
      } else if (changed) {
        w.touched = true;
        stats.relationshipsMerged++;
      } else {
        stats.relationshipsUnchanged++;
      }
    }

    const relCreates: Params[] = [];
    const relUpdates: Params[] = [];
    const relsOwned: Params[] = [];
    for (const [id, w] of relWork) {
      if (w.created) {
        const props: Props = {
          ...w.props,
          bb_id: id,
          bb_owners: [ctx.owner],
          bb_version: ctx.version,
          bb_createdVersion: ctx.version,
          bb_createdAt: ctx.now,
          bb_updatedAt: ctx.now,
        };
        if (w.maxConfidence !== null) props.bb_maxConfidence = w.maxConfidence;
        relCreates.push({ s: w.startId, e: w.endId, type: w.type, props: props as Params });
        continue;
      }
      relsOwned.push({ s: w.startId, e: w.endId, id });
      if (w.touched) {
        const props: Props = { ...w.addProps, bb_version: ctx.version, bb_updatedAt: ctx.now };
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
         SET r += row.props`,
        { rows: relUpdates },
      );
    }
    if (relsOwned.length > 0) {
      await tx.query(
        `UNWIND $rows AS row
         MATCH (a:Knowledge {bb_id: row.s})-[r]->(b:Knowledge {bb_id: row.e})
         WHERE r.bb_id = row.id AND NOT $owner IN coalesce(r.bb_owners, [])
         SET r.bb_owners = coalesce(r.bb_owners, []) + $owner`,
        { rows: relsOwned, owner: ctx.owner },
      );
    }

    // ---- Conflicts --------------------------------------------------------
    if (conflicts.length > 0) {
      await tx.query(
        `UNWIND $rows AS row
         CREATE (:SystemFactConflict {
           conflictId: row.conflictId, brainId: $brainId, owner: $owner, deviceId: $deviceId,
           entityKind: row.entityKind, entityId: row.entityId,
           property: row.property, existingValue: row.existingValue, incomingValue: row.incomingValue,
           resolution: row.resolution, status: 'OPEN', createdAt: $now })`,
        {
          brainId: ctx.brainId,
          owner: ctx.owner,
          deviceId: ctx.deviceId,
          now: ctx.now,
          rows: conflicts.map((c) => ({
            conflictId: randomUUID(),
            entityKind: c.entityKind,
            entityId: c.entityId,
            property: c.property,
            existingValue: JSON.stringify(c.existingValue),
            incomingValue: JSON.stringify(c.incomingValue),
            resolution: c.resolution,
          })),
        },
      );
    }
    stats.conflicts = conflicts.length;

    const changed =
      stats.nodesCreated + stats.nodesMerged + stats.relationshipsCreated + stats.relationshipsMerged > 0;
    return { stats, changed, conflicts };
  }

  /** Add missing properties; route differing values through the conflict policy. Returns true if anything changed. */
  private mergeProperties(
    w: EntityWork,
    incoming: Record<string, PropertyValue>,
    entityKind: 'node' | 'relationship',
    entityId: string,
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
      const base = { entityKind, entityId, property: key, existingValue, incomingValue: value };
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
