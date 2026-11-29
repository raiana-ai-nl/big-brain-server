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
 * A stable identifier within a namespace, e.g. { namespace: "wikidata", id: "Q42" }
 * or { namespace: "isbn", id: "9780262033848" }. Nodes carrying the same
 * key are the same entity on every device. Names are never used as keys.
 */
export const StableKey = Type.Object(
  {
    namespace: Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9._-]*$' }),
    id: Type.String({ minLength: 1, maxLength: 512 }),
  },
  { additionalProperties: false },
);
export type StableKey = Static<typeof StableKey>;

/** Reference to a node: exactly one of localId (this device), key (stable) or id (central canonical id). */
export const NodeRef = Type.Object(
  {
    localId: Type.Optional(Identifier),
    key: Type.Optional(StableKey),
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false, minProperties: 1, maxProperties: 1 },
);
export type NodeRef = Static<typeof NodeRef>;

const Label = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Z][A-Za-z0-9_]*$' });
const RelType = Type.String({ minLength: 1, maxLength: 64, pattern: '^[A-Z][A-Z0-9_]*$' });
const Confidence = Type.Number({ minimum: 0, maximum: 1 });

export const SyncNode = Type.Object(
  {
    localId: Identifier,
    key: Type.Optional(StableKey),
    labels: Type.Array(Label, { minItems: 1, maxItems: 10, uniqueItems: true }),
    properties: Type.Optional(Properties),
    confidence: Type.Optional(Confidence),
  },
  { additionalProperties: false },
);
export type SyncNode = Static<typeof SyncNode>;

export const SyncRelationship = Type.Object(
  {
    localId: Type.Optional(Identifier),
    type: RelType,
    from: NodeRef,
    to: NodeRef,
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
    batchId: Identifier,
    sequence: Type.Integer({ minimum: 0 }),
    timestamp: Type.String({ format: 'date-time' }),
    nodes: Type.Array(SyncNode, { maxItems: 100_000 }),
    relationships: Type.Array(SyncRelationship, { maxItems: 100_000 }),
    /** Where the knowledge came from (app, model, import, ...). Stored with the batch. */
    source: Type.Optional(Metadata),
    /** Free-form provenance (e.g. document id, conversation id). Stored with the batch. */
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
    /** True when this batch had already been committed and the stored result is returned. */
    duplicate: Type.Boolean(),
    graphVersion: Type.Integer(),
    /** True when this batch changed the central graph (and advanced graphVersion). */
    changed: Type.Boolean(),
    stats: SyncStats,
    /** Device-local node ids mapped to central canonical ids. */
    idMappings: Type.Array(Type.Object({ localId: Type.String(), id: Type.String() })),
    committedAt: Type.String({ format: 'date-time' }),
  },
  { $id: 'SyncResult' },
);
export type SyncResult = Static<typeof SyncResult>;

export const BatchStatus = Type.Object({
  deviceId: Type.String(),
  batchId: Type.String(),
  status: Type.Union([Type.Literal('COMMITTED'), Type.Literal('FAILED')]),
  sequence: Type.Integer(),
  receivedAt: Type.String(),
  committedAt: Type.Union([Type.String(), Type.Null()]),
  graphVersion: Type.Union([Type.Integer(), Type.Null()]),
  errorCode: Type.Union([Type.String(), Type.Null()]),
  result: Type.Union([Type.Ref('SyncResult'), Type.Null()]),
});
export type BatchStatus = Static<typeof BatchStatus>;

export const BatchStatusParams = Type.Object({ batchId: Identifier });
export const DeviceQuery = Type.Object({ deviceId: Identifier }, { additionalProperties: false });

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
  key: Type.Union([StableKey, Type.Null()]),
  labels: Type.Array(Type.String()),
  properties: Type.Record(Type.String(), Type.Unknown()),
  version: Type.Integer(),
  /** This device's local id for the node, when it has one. */
  localId: Type.Union([Type.String(), Type.Null()]),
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
  committedBatches: Type.Integer(),
  openConflicts: Type.Integer(),
});
export type BrainStatus = Static<typeof BrainStatus>;
