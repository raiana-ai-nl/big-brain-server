import { Type, type Static } from 'typebox';
import { Identifier } from './common.js';

/**
 * Property values Relate can store: scalars and homogeneous lists of
 * scalars (verified: maps, nulls in lists and mixed lists are rejected by
 * the engine). Integer-valued numbers are stored as INTEGER.
 */
export const PropertyValue = Type.Union([
  Type.String({ maxLength: 65_536 }),
  Type.Number(),
  Type.Boolean(),
  Type.Array(Type.String({ maxLength: 65_536 }), { maxItems: 1000 }),
  Type.Array(Type.Number(), { maxItems: 1000 }),
  Type.Array(Type.Boolean(), { maxItems: 1000 }),
]);
export type PropertyValue = Static<typeof PropertyValue>;

export const Properties = Type.Record(Type.String({ maxLength: 64 }), PropertyValue, { maxProperties: 200 });
export type Properties = Static<typeof Properties>;

/**
 * A node's id in the phone's own graph, e.g. "Skill:neo4j" or "<personId>:role:0".
 * The same id from any phone is the same node, and Big Brain keeps it as the node's id.
 */
export const NodeId = Type.String({ minLength: 1, maxLength: 512 });

const Label = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Z][A-Za-z0-9_]*$' });
const RelType = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Z][A-Z0-9_]*$' });
const Confidence = Type.Number({ minimum: 0, maximum: 1 });

export const SyncNode = Type.Object(
  {
    id: NodeId,
    labels: Type.Array(Label, { minItems: 1, maxItems: 10, uniqueItems: true }),
    properties: Type.Optional(Properties),
    confidence: Type.Optional(Confidence),
  },
  { additionalProperties: false },
);
export type SyncNode = Static<typeof SyncNode>;

/** `from` and `to` are node ids, from this batch or already in the brain. */
export const SyncRelationship = Type.Object(
  {
    type: RelType,
    from: NodeId,
    to: NodeId,
    properties: Type.Optional(Properties),
    confidence: Type.Optional(Confidence),
  },
  { additionalProperties: false },
);
export type SyncRelationship = Static<typeof SyncRelationship>;

const Metadata = Type.Record(
  Type.String({ maxLength: 64 }),
  Type.Union([Type.String({ maxLength: 1024 }), Type.Number(), Type.Boolean()]),
  { maxProperties: 50 },
);

export const SyncPushBody = Type.Object(
  {
    deviceId: Identifier,
    /** The client's name for this push; echoed back and logged, not stored. */
    batchId: Identifier,
    sequence: Type.Integer({ minimum: 0 }),
    timestamp: Type.String({ format: 'date-time' }),
    nodes: Type.Array(SyncNode, { maxItems: 100_000 }),
    relationships: Type.Array(SyncRelationship, { maxItems: 100_000 }),
    /** Where the knowledge came from (app, model, import, ...). Logged, not stored. */
    source: Type.Optional(Metadata),
    /** Free-form provenance (e.g. document id, conversation id). Accepted, not stored. */
    provenance: Type.Optional(Metadata),
  },
  { additionalProperties: false },
);
export type SyncPushBody = Static<typeof SyncPushBody>;

export const SyncStats = Type.Object({
  nodesCreated: Type.Integer(),
  nodesMerged: Type.Integer(),
  nodesUnchanged: Type.Integer(),
  relationshipsCreated: Type.Integer(),
  relationshipsMerged: Type.Integer(),
  relationshipsUnchanged: Type.Integer(),
  relationshipsDeduplicatedInBatch: Type.Integer(),
  conflicts: Type.Integer(),
});
export type SyncStats = Static<typeof SyncStats>;

export const SyncResult = Type.Object(
  {
    deviceId: Type.String(),
    batchId: Type.String(),
    status: Type.Literal('COMMITTED'),
    graphVersion: Type.Integer(),
    /** True when this batch changed the central graph (and advanced graphVersion). */
    changed: Type.Boolean(),
    stats: SyncStats,
    committedAt: Type.String({ format: 'date-time' }),
  },
  { $id: 'SyncResult' },
);
export type SyncResult = Static<typeof SyncResult>;

export const PullQuery = Type.Object(
  {
    deviceId: Identifier,
    since: Type.Integer({ minimum: 0, default: 0 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  },
  { additionalProperties: false },
);
export type PullQuery = Static<typeof PullQuery>;

export const PulledNode = Type.Object({
  id: Type.String(),
  labels: Type.Array(Type.String()),
  properties: Type.Record(Type.String(), Type.Unknown()),
  version: Type.Integer(),
});
export type PulledNode = Static<typeof PulledNode>;

export const PulledRelationship = Type.Object({
  id: Type.String(),
  type: Type.String(),
  startId: Type.String(),
  endId: Type.String(),
  properties: Type.Record(Type.String(), Type.Unknown()),
  version: Type.Integer(),
});
export type PulledRelationship = Static<typeof PulledRelationship>;

export const PullResponse = Type.Object({
  since: Type.Integer(),
  /** Pass this as `since` on the next pull. */
  toVersion: Type.Integer(),
  currentVersion: Type.Integer(),
  hasMore: Type.Boolean(),
  nodes: Type.Array(PulledNode),
  relationships: Type.Array(PulledRelationship),
});
export type PullResponse = Static<typeof PullResponse>;

export const BrainStatus = Type.Object({
  brainId: Type.String(),
  graphVersion: Type.Integer(),
  lastCommittedAt: Type.Union([Type.String(), Type.Null()]),
  knowledge: Type.Object({ nodes: Type.Integer(), relationships: Type.Integer() }),
  members: Type.Integer(),
  activeDevices: Type.Integer(),
  openConflicts: Type.Integer(),
});
export type BrainStatus = Static<typeof BrainStatus>;
