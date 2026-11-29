import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { BrainStatus } from '../schemas/sync.js';
import type { SynchronisationService } from '../services/synchronisation.js';

export const brainRoutes: FastifyPluginAsyncTypebox<{ sync: SynchronisationService }> = async (app, { sync }) => {
  app.get(
    '/brain/status',
    {
      schema: {
        tags: ['brain'],
        summary: 'Brain status and current graph version',
        security,
        response: { 200: BrainStatus, ...authErrors },
      },
    },
    async (request) => sync.brainStatus(identityOf(request)),
  );
};
