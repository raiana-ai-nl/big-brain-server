import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import type { DatabaseService } from '../services/database.js';
import type { NotificationService } from '../services/notifications.js';
import type { SerialQueue } from '../services/queue.js';

export interface HealthRouteOptions {
  db: DatabaseService;
  queue: SerialQueue;
  notifications: NotificationService;
  isShuttingDown: () => boolean;
}

const QueueStatsSchema = Type.Object({
  waiting: Type.Integer(),
  running: Type.Integer(),
  maxPending: Type.Integer(),
  closed: Type.Boolean(),
  completed: Type.Integer(),
  failed: Type.Integer(),
  rejected: Type.Integer(),
});

const ReadyResponse = Type.Object({
  status: Type.Union([Type.Literal('ready'), Type.Literal('not_ready')]),
  database: Type.Object({ ready: Type.Boolean(), openedAt: Type.Union([Type.String(), Type.Null()]) }),
  queue: QueueStatsSchema,
  notificationsInFlight: Type.Integer(),
  shuttingDown: Type.Boolean(),
});

/** Unauthenticated liveness/readiness probes. They reveal no knowledge or user data. */
export const healthRoutes: FastifyPluginAsyncTypebox<HealthRouteOptions> = async (app, opts) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['health'],
        summary: 'Liveness: the process is up and serving HTTP',
        response: { 200: Type.Object({ status: Type.Literal('ok'), uptimeSeconds: Type.Number() }) },
      },
    },
    async () => ({ status: 'ok' as const, uptimeSeconds: Math.round(process.uptime()) }),
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['health'],
        summary: 'Readiness: database open, queue accepting work, not shutting down',
        response: { 200: ReadyResponse, 503: ReadyResponse },
      },
    },
    async (_request, reply) => {
      const db = opts.db.status();
      const queue = opts.queue.stats();
      const shuttingDown = opts.isShuttingDown();
      const ready = db.ready && !queue.closed && !shuttingDown;
      reply.code(ready ? 200 : 503);
      return {
        status: ready ? ('ready' as const) : ('not_ready' as const),
        database: { ready: db.ready, openedAt: db.openedAt },
        queue,
        notificationsInFlight: opts.notifications.pending,
        shuttingDown,
      };
    },
  );
};
