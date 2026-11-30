import type { FastifyBaseLogger } from 'fastify';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import type { Device, Platform, RegisterDeviceBody, UpdateDeviceBody } from '../schemas/devices.js';
import type { VerifiedIdentity } from '../types/identity.js';
import type { DatabaseService, Tx } from './database.js';

/** Raw Device properties as stored in Relate. */
interface DeviceRow {
  deviceId: string;
  ownerUid: string;
  name: string;
  platform: Platform;
  appVersion: string | null;
  active: boolean;
  registeredAt: string;
  lastSeenAt: string;
  deactivatedAt: string | null;
  pushToken: string | null;
  pushTokenUpdatedAt: string | null;
  lastSequence: number | null;
  lastPushedVersion: number | null;
  lastPulledVersion: number | null;
}

const DEVICE_RETURN = 'properties(d) AS d';

function toDevice(row: DeviceRow): Device {
  return {
    id: row.deviceId,
    name: row.name,
    platform: row.platform,
    appVersion: row.appVersion ?? null,
    active: row.active === true,
    registeredAt: row.registeredAt,
    lastSeenAt: row.lastSeenAt,
    deactivatedAt: row.deactivatedAt ?? null,
    hasPushToken: typeof row.pushToken === 'string' && row.pushToken.length > 0,
    pushTokenUpdatedAt: row.pushTokenUpdatedAt ?? null,
    lastSequence: row.lastSequence ?? null,
    lastPushedVersion: row.lastPushedVersion ?? null,
    lastPulledVersion: row.lastPulledVersion ?? null,
  };
}

/**
 * Load a device and enforce ownership. 404 when it does not exist, 403 when
 * it belongs to someone else, 403 DEVICE_INACTIVE when deactivated and an
 * active device is required. Runs inside the caller's queued operation.
 */
export async function loadOwnedDevice(
  tx: Tx,
  uid: string,
  deviceId: string,
  options: { requireActive: boolean },
): Promise<DeviceRow> {
  const row = await tx.one<{ d: DeviceRow }>(`MATCH (d:Device {deviceId: $deviceId}) RETURN ${DEVICE_RETURN}`, {
    deviceId,
  });
  if (!row) throw notFound(`Device ${deviceId} is not registered`);
  if (row.d.ownerUid !== uid) throw forbidden('This device belongs to another user');
  if (options.requireActive && row.d.active !== true) {
    throw new AppError(403, 'DEVICE_INACTIVE', 'This device has been deactivated; register it again to reactivate');
  }
  return row.d;
}

/** Hang the user's devices off their Person node, (:Person)-[:REGISTERED]->(:Device), once that node is in the brain. */
export async function linkDevicesToPerson(tx: Tx, uid: string): Promise<void> {
  await tx.query(
    `MATCH (u:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(d:Device)
     MATCH (p:Knowledge {bb_id: u.personId})
     MERGE (p)-[:REGISTERED]->(d)`,
    { uid },
  );
}

export class DeviceService {
  constructor(
    private readonly db: DatabaseService,
    private readonly brainId: string,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Ensure the configured brain and its version counter exist. */
  async ensureBrain(): Promise<void> {
    const now = new Date().toISOString();
    await this.db.write('brain.ensure', async (tx) => {
      await tx.query(
        `MERGE (b:SystemBrain {brainId: $brainId}) ON CREATE SET b.createdAt = $now
         MERGE (v:SystemGraphVersion {brainId: $brainId}) ON CREATE SET v.version = 0, v.updatedAt = $now
         MERGE (b)-[:SYSTEM_HAS_VERSION]->(v)`,
        { brainId: this.brainId, now },
      );
    });
  }

  /**
   * Register (or re-register) a device for the caller. Idempotent for the
   * same owner; reactivates a deactivated device. 409 if the device id is
   * owned by another user.
   */
  async register(identity: VerifiedIdentity, body: RegisterDeviceBody): Promise<{ device: Device; created: boolean }> {
    const now = new Date().toISOString();
    return this.db.write('devices.register', async (tx) => {
      await this.upsertMember(tx, identity, now);

      const existing = await tx.one<{ d: DeviceRow }>(`MATCH (d:Device {deviceId: $deviceId}) RETURN ${DEVICE_RETURN}`, {
        deviceId: body.deviceId,
      });
      if (existing && existing.d.ownerUid !== identity.uid) {
        throw conflict('This device id is already registered to another user');
      }
      if (body.personId !== undefined) await this.claimPerson(tx, identity.uid, body.personId);

      if (body.pushToken) await this.releaseTokenFromOtherDevices(tx, body.pushToken, body.deviceId);

      const props: Record<string, string | boolean | null> = {
        name: body.name,
        platform: body.platform,
        appVersion: body.appVersion ?? existing?.d.appVersion ?? null,
        active: true,
        lastSeenAt: now,
        deactivatedAt: null,
      };
      if (body.pushToken) {
        props.pushToken = body.pushToken;
        props.pushTokenUpdatedAt = now;
      }

      const row = await tx.one<{ d: DeviceRow }>(
        `MATCH (u:SystemUser {uid: $uid})
         MERGE (d:Device {deviceId: $deviceId})
           ON CREATE SET d.ownerUid = $uid, d.registeredAt = $now
         SET d += $props
         MERGE (u)-[:SYSTEM_OWNS]->(d)
         RETURN ${DEVICE_RETURN}`,
        { uid: identity.uid, deviceId: body.deviceId, now, props },
      );
      await linkDevicesToPerson(tx, identity.uid);
      this.log.info({ deviceId: body.deviceId, uid: identity.uid, created: !existing }, 'Device registered');
      return { device: toDevice(row!.d), created: !existing };
    });
  }

  async list(uid: string, includeInactive: boolean): Promise<Device[]> {
    const rows = await this.db.read('devices.list', (tx) =>
      tx.query<{ d: DeviceRow }>(
        `MATCH (d:Device {ownerUid: $uid}) WHERE $all OR d.active = true
         RETURN ${DEVICE_RETURN} ORDER BY d.registeredAt`,
        { uid, all: includeInactive },
      ),
    );
    return rows.map((r) => toDevice(r.d));
  }

  async get(uid: string, deviceId: string): Promise<Device> {
    return this.db.read('devices.get', async (tx) => toDevice(await loadOwnedDevice(tx, uid, deviceId, { requireActive: false })));
  }

  async update(uid: string, deviceId: string, body: UpdateDeviceBody): Promise<Device> {
    const now = new Date().toISOString();
    return this.db.write('devices.update', async (tx) => {
      await loadOwnedDevice(tx, uid, deviceId, { requireActive: true });
      const props: Record<string, string> = { lastSeenAt: now };
      if (body.name !== undefined) props.name = body.name;
      if (body.appVersion !== undefined) props.appVersion = body.appVersion;
      const row = await tx.one<{ d: DeviceRow }>(
        `MATCH (d:Device {deviceId: $deviceId}) SET d += $props RETURN ${DEVICE_RETURN}`,
        { deviceId, props },
      );
      return toDevice(row!.d);
    });
  }

  /** Register or replace the device's FCM registration token. */
  async setPushToken(uid: string, deviceId: string, pushToken: string): Promise<Device> {
    const now = new Date().toISOString();
    return this.db.write('devices.pushToken', async (tx) => {
      await loadOwnedDevice(tx, uid, deviceId, { requireActive: true });
      await this.releaseTokenFromOtherDevices(tx, pushToken, deviceId);
      const row = await tx.one<{ d: DeviceRow }>(
        `MATCH (d:Device {deviceId: $deviceId})
         SET d.pushToken = $pushToken, d.pushTokenUpdatedAt = $now, d.lastSeenAt = $now
         RETURN ${DEVICE_RETURN}`,
        { deviceId, pushToken, now },
      );
      this.log.info({ deviceId }, 'Push token updated');
      return toDevice(row!.d);
    });
  }

  /** Deactivate a device: it can no longer sync and receives no pushes. History is kept. */
  async deactivate(uid: string, deviceId: string): Promise<Device> {
    const now = new Date().toISOString();
    return this.db.write('devices.deactivate', async (tx) => {
      await loadOwnedDevice(tx, uid, deviceId, { requireActive: false });
      const row = await tx.one<{ d: DeviceRow }>(
        `MATCH (d:Device {deviceId: $deviceId})
         SET d.active = false, d.deactivatedAt = coalesce(d.deactivatedAt, $now), d.pushToken = null
         RETURN ${DEVICE_RETURN}`,
        { deviceId, now },
      );
      this.log.info({ deviceId }, 'Device deactivated');
      return toDevice(row!.d);
    });
  }

  private async upsertMember(tx: Tx, identity: VerifiedIdentity, now: string): Promise<void> {
    await tx.query(
      `MATCH (b:SystemBrain {brainId: $brainId})
       MERGE (u:SystemUser {uid: $uid}) ON CREATE SET u.createdAt = $now
       SET u.email = $email, u.emailVerified = $emailVerified, u.lastSeenAt = $now
       MERGE (u)-[m:SYSTEM_MEMBER_OF]->(b) ON CREATE SET m.since = $now`,
      {
        brainId: this.brainId,
        uid: identity.uid,
        email: identity.email ?? null,
        emailVerified: identity.emailVerified,
        now,
      },
    );
  }

  /** One account, one Person: 409 if another account claimed this id. A new id moves the devices over. */
  private async claimPerson(tx: Tx, uid: string, personId: string): Promise<void> {
    const taken = await tx.one(`MATCH (o:SystemUser {personId: $personId}) WHERE o.uid <> $uid RETURN o.uid AS uid`, {
      personId,
      uid,
    });
    if (taken) throw conflict('This person is already registered to another account');
    await tx.query(
      `MATCH (u:SystemUser {uid: $uid})-[:SYSTEM_OWNS]->(:Device)<-[r:REGISTERED]-(p) WHERE p.bb_id <> $personId DELETE r`,
      { uid, personId },
    );
    await tx.query('MATCH (u:SystemUser {uid: $uid}) SET u.personId = $personId', { uid, personId });
  }

  /** An FCM token identifies one app install; if another device record holds it, that record is stale. */
  private async releaseTokenFromOtherDevices(tx: Tx, pushToken: string, deviceId: string): Promise<void> {
    await tx.query(
      `MATCH (o:Device {pushToken: $pushToken}) WHERE o.deviceId <> $deviceId SET o.pushToken = null`,
      { pushToken, deviceId },
    );
  }
}
