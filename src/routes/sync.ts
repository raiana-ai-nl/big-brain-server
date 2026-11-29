import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { BatchStatus, BatchStatusParams, DeviceQuery, PullQuery, PullResponse, SyncPushBody } from '../schemas/sync.js';
import type { SynchronisationService } from '../services/synchronisation.js';

export const syncRoutes: FastifyPluginAsyncTypebox<{ sync: SynchronisationService }> = async (app, { sync }) => {
  app.post(
    '/sync/push',
    {
      schema: {
        tags: ['sync'],
        summary: 'Submit a batch of knowledge graph changes (idempotent per deviceId + batchId)',
        description:
          'Returns only after the batch is committed. Resubmitting the same batch returns the stored result with `duplicate: true`; ' +
          'reusing a batchId with a different payload fails with 409 BATCH_ID_REUSED.',
        security,
        body: SyncPushBody,
        response: { 200: Type.Ref('SyncResult'), ...authErrors },
      },
    },
    async (request) => {
      const log = request.log.child({ deviceId: request.body.deviceId, batchId: request.body.batchId });
      return sync.push(identityOf(request), request.body, log);
    },
  );

  app.get(
    '/sync/status/:batchId',
    {
      schema: {
        tags: ['sync'],
        summary: 'Get the processing status of a submitted batch',
        security,
        params: BatchStatusParams,
        querystring: DeviceQuery,
        response: { 200: BatchStatus, ...authErrors },
      },
    },
    async (request) => sync.status(identityOf(request), request.query.deviceId, request.params.batchId),
  );

  app.get(
    '/sync/pull',
    {
      schema: {
        tags: ['sync'],
        summary: 'Get graph changes committed after version `since`',
        description:
          'Returns the current state of every node/relationship changed in versions (since, toVersion]. ' +
          'Repeat with since=toVersion while hasMore is true.',
        security,
        querystring: PullQuery,
        response: { 200: PullResponse, ...authErrors },
      },
    },
    async (request) => sync.pull(identityOf(request), request.query),
  );
};
