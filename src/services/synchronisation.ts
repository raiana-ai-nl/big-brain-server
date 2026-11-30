import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError, conflict, forbidden, validationFailed } from '../errors.js';
import type {
  BrainStatus,
  PullQuery,
  PullResponse,
  PulledNode,
  PulledRelationship,
  SyncPushBody,
  SyncResult,
} from '../schemas/sync.js';
import type { VerifiedIdentity } from '../types/identity.js';
import type { DatabaseService, Tx } from './database.js';
import type { DeduplicationService } from './deduplication.js';
import { linkDevicesToPerson, loadOwnedDevice } from './devices.js';
import type { EntityResolver } from './entity-resolution.js';
import type { NotificationService } from './notifications.js';
import { INTERNAL_PROPERTY_PREFIX, ownerKey, publicProperties, type ReconciliationService } from './reconciliation.js';

const PROPERTY_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Device nodes and REGISTERED links are managed by the server, never sent by phones.
const RESERVED_LABELS = new Set(['Knowledge', 'Device']);
const RESERVED_REL_TYPES = new Set(['REGISTERED']);

/**
 * Semantic validation the JSON schema cannot express. Throws 400/413.
 * Pure: runs before the request enters the database queue.
 */
export function validatePushPayload(payload: SyncPushBody, limits: AppConfig['sync']): void {
  if (payload.nodes.length > limits.maxNodesPerBatch || payload.relationships.length > limits.maxRelationshipsPerBatch) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Batch exceeds the configured node/relationship limits', {
      details: { maxNodes: limits.maxNodesPerBatch, maxRelationships: limits.maxRelationshipsPerBatch },
    });
  }
  const problems: string[] = [];
  const checkProps = (props: Record<string, unknown> | undefined, where: string) => {
    for (const key of Object.keys(props ?? {})) {
      if (!PROPERTY_KEY.test(key)) problems.push(`${where}.properties: invalid property name "${key}"`);
      else if (key.toLowerCase().startsWith(INTERNAL_PROPERTY_PREFIX)) {
        problems.push(`${where}.properties: "${key}" uses the reserved prefix "${INTERNAL_PROPERTY_PREFIX}"`);
      }
    }
  };
  const nodeIds = new Set<string>();
  payload.nodes.forEach((node, i) => {
    const where = `nodes[${i}]`;
    if (nodeIds.has(node.id)) problems.push(`${where}: duplicate id "${node.id}"`);
    nodeIds.add(node.id);
    for (const label of node.labels) {
      if (RESERVED_LABELS.has(label) || label.startsWith('System')) problems.push(`${where}: label "${label}" is reserved`);
    }
    checkProps(node.properties, where);
  });
  payload.relationships.forEach((rel, i) => {
    const where = `relationships[${i}]`;
    if (RESERVED_REL_TYPES.has(rel.type) || rel.type.startsWith('SYSTEM_')) {
      problems.push(`${where}: relationship type "${rel.type}" is reserved`);
    }
    checkProps(rel.properties, where);
  });
  if (problems.length > 0) throw validationFailed('Invalid synchronisation payload', { problems: problems.slice(0, 100) });
}

export async function readGraphVersion(tx: Tx, brainId: string): Promise<{ version: number; updatedAt: string | null }> {
  const row = await tx.one<{ version: number; updatedAt: string | null }>(
    'MATCH (v:SystemGraphVersion {brainId: $brainId}) RETURN v.version AS version, v.updatedAt AS updatedAt',
    { brainId },
  );
  if (!row) throw new AppError(503, 'NOT_READY', `Brain ${brainId} is not initialised`);
  return row;
}

export class SynchronisationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly dedup: DeduplicationService,
    private readonly resolver: EntityResolver,
    private readonly reconciler: ReconciliationService,
    private readonly notifications: NotificationService,
    private readonly config: Pick<AppConfig, 'brainId' | 'sync'>,
    private readonly log: FastifyBaseLogger,
  ) {}

  /**
   * Apply one batch. The response is produced only after the database
   * commit; notifications are dispatched afterwards, outside the queue.
   * Re-sending a batch is harmless: everything in it is already there, so nothing changes.
   */
  async push(identity: VerifiedIdentity, payload: SyncPushBody, log: FastifyBaseLogger = this.log): Promise<SyncResult> {
    validatePushPayload(payload, this.config.sync);
    const brainId = this.config.brainId;
    const started = Date.now();
    const logCtx = {
      deviceId: payload.deviceId,
      batchId: payload.batchId,
      nodes: payload.nodes.length,
      relationships: payload.relationships.length,
      source: payload.source,
    };

    const result = await this.db.write('sync.push', async (tx) => {
      await loadOwnedDevice(tx, identity.uid, payload.deviceId, { requireActive: true });
      await this.assertMember(tx, identity.uid);

      const now = new Date().toISOString();
      const current = await readGraphVersion(tx, brainId);
      const nextVersion = current.version + 1;

      const { relationships, duplicatesRemoved } = this.dedup.dedupeRelationshipsInBatch(payload.relationships);
      const resolution = await this.resolver.resolve(tx, payload.deviceId, payload.nodes, relationships);
      const outcome = await this.reconciler.apply(
        {
          tx,
          brainId,
          deviceId: payload.deviceId,
          owner: ownerKey(identity.uid),
          version: nextVersion,
          now,
          relationshipsDeduplicatedInBatch: duplicatesRemoved,
        },
        resolution,
      );
      // This batch may have brought in the user's Person node.
      await linkDevicesToPerson(tx, identity.uid);

      const graphVersion = outcome.changed ? nextVersion : current.version;
      if (outcome.changed) {
        await tx.query('MATCH (v:SystemGraphVersion {brainId: $brainId}) SET v.version = $version, v.updatedAt = $now', {
          brainId,
          version: nextVersion,
          now,
        });
      }
      await tx.query(
        `MATCH (d:Device {deviceId: $deviceId})
         SET d.lastSeenAt = $now, d.lastPushedVersion = $graphVersion,
             d.lastSequence = CASE WHEN d.lastSequence IS NULL OR d.lastSequence < $sequence THEN $sequence ELSE d.lastSequence END`,
        { deviceId: payload.deviceId, now, graphVersion, sequence: payload.sequence },
      );
      const syncResult: SyncResult = {
        deviceId: payload.deviceId,
        batchId: payload.batchId,
        status: 'COMMITTED',
        graphVersion,
        changed: outcome.changed,
        stats: outcome.stats,
        committedAt: now,
      };
      return syncResult;
    });

    log.info(
      { ...logCtx, graphVersion: result.graphVersion, changed: result.changed, stats: result.stats, durationMs: Date.now() - started },
      'Sync batch committed',
    );

    if (result.changed) {
      const graphVersion = String(result.graphVersion);
      this.notifications.dispatch('GRAPH_UPDATED', () =>
        this.notifications.sendToBrain(
          brainId,
          { event: 'GRAPH_UPDATED', data: { brainId, graphVersion }, collapseKey: 'graph-updated' },
          { excludeDeviceId: payload.deviceId },
        ),
      );
    }
    return result;
  }

  /** Changes with since < version <= toVersion, whole versions at a time. */
  async pull(identity: VerifiedIdentity, query: PullQuery): Promise<PullResponse> {
    const brainId = this.config.brainId;
    const maxVersions = Math.min(query.limit ?? this.config.sync.pullMaxVersions, this.config.sync.pullMaxVersions);
    return this.db.write('sync.pull', async (tx) => {
      await loadOwnedDevice(tx, identity.uid, query.deviceId, { requireActive: true });
      await this.assertMember(tx, identity.uid);
      const { version: current } = await readGraphVersion(tx, brainId);
      if (query.since > current) {
        throw conflict('Cursor is ahead of the central graph version; pull again from since=0', {
          since: query.since,
          currentVersion: current,
        });
      }
      const to = Math.min(current, query.since + maxVersions);
      const params = { since: query.since, to };

      const nodeRows = await tx.query<{ labels: string[]; props: Record<string, unknown> }>(
        `MATCH (n:Knowledge) WHERE n.bb_version > $since AND n.bb_version <= $to
         RETURN labels(n) AS labels, properties(n) AS props
         ORDER BY n.bb_version, n.bb_id`,
        params,
      );
      const relRows = await tx.query<{ type: string; props: Record<string, unknown>; startId: string; endId: string }>(
        `MATCH (a:Knowledge)-[r]->(b:Knowledge) WHERE r.bb_version > $since AND r.bb_version <= $to
         RETURN type(r) AS type, properties(r) AS props, a.bb_id AS startId, b.bb_id AS endId
         ORDER BY r.bb_version, r.bb_id`,
        params,
      );
      await tx.query('MATCH (d:Device {deviceId: $deviceId}) SET d.lastPulledVersion = $to, d.lastSeenAt = $now', {
        deviceId: query.deviceId,
        to,
        now: new Date().toISOString(),
      });

      const nodes: PulledNode[] = nodeRows.map((r) => ({
        id: String(r.props.bb_id),
        labels: r.labels.filter((l) => l !== 'Knowledge'),
        properties: publicProperties(r.props),
        version: Number(r.props.bb_version),
      }));
      const relationships: PulledRelationship[] = relRows.map((r) => ({
        id: String(r.props.bb_id),
        type: r.type,
        startId: r.startId,
        endId: r.endId,
        properties: publicProperties(r.props),
        version: Number(r.props.bb_version),
      }));
      return { since: query.since, toVersion: to, currentVersion: current, hasMore: to < current, nodes, relationships };
    });
  }

  async brainStatus(identity: VerifiedIdentity): Promise<BrainStatus> {
    const brainId = this.config.brainId;
    return this.db.read('brain.status', async (tx) => {
      await this.assertMember(tx, identity.uid);
      const v = await readGraphVersion(tx, brainId);
      const counts = await tx.one<{ nodes: number; members: number; devices: number; conflicts: number }>(
        `CALL () { MATCH (n:Knowledge) RETURN count(n) AS nodes }
         CALL () { MATCH (:SystemBrain {brainId: $brainId})<-[:SYSTEM_MEMBER_OF]-(u:SystemUser) RETURN count(u) AS members }
         CALL () { MATCH (d:Device) WHERE d.active = true RETURN count(d) AS devices }
         CALL () { MATCH (c:SystemFactConflict {brainId: $brainId}) WHERE c.status = 'OPEN' RETURN count(c) AS conflicts }
         RETURN nodes, members, devices, conflicts`,
        { brainId },
      );
      const rels = await tx.one<{ c: number }>('MATCH (:Knowledge)-[r]->(:Knowledge) RETURN count(r) AS c');
      return {
        brainId,
        graphVersion: v.version,
        lastCommittedAt: v.updatedAt ?? null,
        knowledge: { nodes: counts?.nodes ?? 0, relationships: rels?.c ?? 0 },
        members: counts?.members ?? 0,
        activeDevices: counts?.devices ?? 0,
        openConflicts: counts?.conflicts ?? 0,
      };
    });
  }

  private async assertMember(tx: Tx, uid: string): Promise<void> {
    const row = await tx.one(
      'MATCH (:SystemUser {uid: $uid})-[:SYSTEM_MEMBER_OF]->(:SystemBrain {brainId: $brainId}) RETURN 1 AS ok',
      { uid, brainId: this.config.brainId },
    );
    if (!row) throw forbidden('You are not a member of this brain; register a device first');
  }
}
