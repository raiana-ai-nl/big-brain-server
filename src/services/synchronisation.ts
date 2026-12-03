import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError, forbidden, validationFailed } from '../errors.js';
import type { BrainStatus, SyncPushBody, SyncResult } from '../schemas/sync.js';
import type { VerifiedIdentity } from '../types/identity.js';
import type { DatabaseService, Tx } from './database.js';
import type { DeduplicationService } from './deduplication.js';
import { linkDevicesToPerson, loadOwnedDevice } from './devices.js';
import type { EntityResolver } from './entity-resolution.js';
import type { MatchCandidate, MatchingService } from './matching.js';
import type { MeetupService } from './meetups.js';
import type { MeetingService } from './meetings.js';
import { INTERNAL_PROPERTY_PREFIX, ownerKey, type ReconciliationService } from './reconciliation.js';

const PROPERTY_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Device nodes, REGISTERED and MATCHED_WITH links are managed by the server, never sent by phones.
const RESERVED_LABELS = new Set(['Knowledge', 'Device']);
const RESERVED_REL_TYPES = new Set(['REGISTERED', 'MATCHED_WITH']);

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
    private readonly matching: MatchingService,
    private readonly meetups: MeetupService,
    private readonly meetings: MeetingService,
    private readonly agent: { dispatch(uid: string): void },
    private readonly config: Pick<AppConfig, 'brainId' | 'sync'>,
    private readonly log: FastifyBaseLogger,
  ) {}

  /**
   * Apply one batch. The response is produced only after the database
   * commit; match notifications are dispatched afterwards, outside the queue.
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

    const { result, candidates, syncedMeetings } = await this.db.write('sync.push', async (tx) => {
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
      // Anyone who now shares a Skill or an Interest with this person becomes a match, once this commits.
      const candidates = await this.matching.findCandidates(tx, identity.uid);
      // Meetings this person organises whose knowledge is now in the brain: their participants get told.
      const syncedMeetings = await this.meetings.syncedMeetings(tx, identity.uid, payload.nodes.map((n) => n.id));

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
      return { result: syncResult, candidates, syncedMeetings };
    });

    const newMatches = this.recordMatches(identity.uid, candidates, result.committedAt, log);
    log.info(
      { ...logCtx, graphVersion: result.graphVersion, changed: result.changed, stats: result.stats, newMatches: newMatches.length, durationMs: Date.now() - started },
      'Sync batch committed',
    );

    for (const matchId of newMatches) this.matching.dispatch(matchId, 'MATCH_FOUND');
    // The pusher, or people who were waiting for one more, may now fit a meetup group.
    this.meetups.dispatch();
    // The agent links similar names, weighs targets and writes why each pair matches. Off without an OpenAI key.
    this.agent.dispatch(identity.uid);
    for (const meetingId of syncedMeetings) this.meetings.notifyParticipants(meetingId);
    return result;
  }

  /** The knowledge is committed already, so a failure here must not fail the push; the next push retries. */
  private recordMatches(uid: string, candidates: MatchCandidate[], now: string, log: FastifyBaseLogger): string[] {
    try {
      return this.matching.record(uid, candidates, now);
    } catch (err) {
      log.error({ err, errorCategory: 'matching' }, 'Recording matches failed');
      return [];
    }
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
