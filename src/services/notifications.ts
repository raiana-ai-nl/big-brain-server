import type { FastifyBaseLogger } from 'fastify';
import type { AccessPolicy } from './access-policy.js';
import type { DatabaseService } from './database.js';

export const NOTIFICATION_EVENTS = ['GRAPH_UPDATED', 'SYNC_COMPLETED', 'SYNC_FAILED', 'KNOWLEDGE_REQUESTED'] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/**
 * A push is only a signal ("something changed, come and fetch it"). Values
 * must be identifiers/cursors, never knowledge content or personal data.
 */
export interface PushPayload {
  event: NotificationEvent;
  data: Record<string, string>;
  collapseKey?: string;
}

export interface PushDeliveryResult {
  token: string;
  ok: boolean;
  /** True when the token is permanently invalid and should be forgotten. */
  permanentFailure: boolean;
  errorCode?: string;
}

/** Delivery mechanism (Firebase Cloud Messaging in production, a fake in tests). */
export interface PushTransport {
  readonly enabled: boolean;
  send(tokens: string[], payload: PushPayload): Promise<PushDeliveryResult[]>;
}

export interface DispatchSummary {
  attempted: number;
  delivered: number;
  failed: number;
  invalidTokensRemoved: number;
}

interface Target {
  deviceId: string;
  pushToken: string;
}

/**
 * Sends notifications. Token lookups and invalid-token cleanup are short
 * queued database operations; FCM delivery itself runs outside the queue.
 * A failure here never affects already-committed knowledge.
 */
export class NotificationService {
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly db: DatabaseService,
    private readonly transport: PushTransport,
    private readonly access: AccessPolicy,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Send to one device (if it is active and has a push token). */
  async sendToDevice(deviceId: string, payload: PushPayload): Promise<DispatchSummary> {
    return this.sendToDevices([deviceId], payload);
  }

  /** Send to several devices (inactive devices and devices without token are skipped). */
  async sendToDevices(deviceIds: string[], payload: PushPayload): Promise<DispatchSummary> {
    const targets = await this.db.read('notifications.targets.devices', (tx) =>
      tx.query<{ deviceId: string; pushToken: string }>(
        `MATCH (d:SystemDevice) WHERE d.deviceId IN $ids AND d.active = true AND d.pushToken IS NOT NULL
         RETURN d.deviceId AS deviceId, d.pushToken AS pushToken`,
        { ids: deviceIds },
      ),
    );
    return this.deliver(targets, payload);
  }

  /** Send to every active device of every currently authorised member of a brain. */
  async sendToBrain(brainId: string, payload: PushPayload, options: { excludeDeviceId?: string } = {}): Promise<DispatchSummary> {
    const rows = await this.db.read('notifications.targets.brain', (tx) =>
      tx.query<{ deviceId: string; pushToken: string; uid: string; email: string | null; emailVerified: boolean | null }>(
        `MATCH (:SystemBrain {brainId: $brainId})<-[:SYSTEM_MEMBER_OF]-(u:SystemUser)-[:SYSTEM_OWNS]->(d:SystemDevice)
         WHERE d.active = true AND d.pushToken IS NOT NULL AND d.deviceId <> $exclude
         RETURN d.deviceId AS deviceId, d.pushToken AS pushToken, u.uid AS uid, u.email AS email, u.emailVerified AS emailVerified`,
        { brainId, exclude: options.excludeDeviceId ?? '' },
      ),
    );
    const targets = rows.filter((r) =>
      this.access.isAllowed({
        uid: r.uid,
        email: r.email ?? undefined,
        emailVerified: r.emailVerified === true,
        signInProvider: undefined,
      }),
    );
    return this.deliver(targets, payload);
  }

  /**
   * Run a notification task in the background (never awaited by the request).
   * Errors are logged, not thrown. `drain()` waits for these during shutdown.
   */
  dispatch(label: string, task: () => Promise<DispatchSummary>): void {
    const started = Date.now();
    const p = task()
      .then((summary) => this.log.info({ notification: label, ...summary, durationMs: Date.now() - started }, 'Notification dispatched'))
      .catch((err: unknown) => this.log.error({ err, notification: label, errorCategory: 'notification' }, 'Notification dispatch failed'))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /** Wait (bounded) for background notification work to finish. */
  async drain(timeoutMs = 10_000): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.log.warn({ pending: this.inFlight.size }, 'Gave up waiting for notifications during shutdown');
        resolve();
      }, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...this.inFlight]), timeout]);
    clearTimeout(timer);
  }

  get pending(): number {
    return this.inFlight.size;
  }

  private async deliver(targets: Target[], payload: PushPayload): Promise<DispatchSummary> {
    const summary: DispatchSummary = { attempted: targets.length, delivered: 0, failed: 0, invalidTokensRemoved: 0 };
    if (targets.length === 0) return summary;
    if (!this.transport.enabled) {
      summary.failed = targets.length;
      this.log.debug({ event: payload.event, targets: targets.length }, 'Push transport disabled; skipping delivery');
      return summary;
    }

    const results = await this.transport.send(
      targets.map((t) => t.pushToken),
      payload,
    );
    const invalid: string[] = [];
    for (const r of results) {
      if (r.ok) summary.delivered++;
      else {
        summary.failed++;
        if (r.permanentFailure) invalid.push(r.token);
      }
    }
    if (invalid.length > 0) {
      summary.invalidTokensRemoved = await this.removeInvalidTokens(invalid);
    }
    return summary;
  }

  /** Forget permanently invalid tokens (only where the device still holds that exact token). */
  async removeInvalidTokens(tokens: string[]): Promise<number> {
    const now = new Date().toISOString();
    const rows = await this.db.write('notifications.removeInvalidTokens', (tx) =>
      tx.query<{ deviceId: string }>(
        `MATCH (d:SystemDevice) WHERE d.pushToken IN $tokens
         SET d.pushToken = null, d.pushTokenInvalidatedAt = $now
         RETURN d.deviceId AS deviceId`,
        { tokens, now },
      ),
    );
    if (rows.length > 0) {
      this.log.info({ deviceIds: rows.map((r) => r.deviceId) }, 'Removed invalid push registration tokens');
    }
    return rows.length;
  }
}
