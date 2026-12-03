import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { authErrors, security } from '../schemas/common.js';
import { EventList } from '../schemas/events.js';
import type { EventStore } from '../services/event-store.js';

export const eventRoutes: FastifyPluginAsyncTypebox<{ events: EventStore }> = async (app, { events }) => {
  app.get(
    '/events',
    {
      schema: {
        tags: ['events'],
        summary: "The events, in the organisers' order",
        description: 'From config/events.json. `current` marks the event that is on now; a new match is linked to it.',
        security,
        response: { 200: EventList, ...authErrors },
      },
    },
    async () => ({ events: events.all() }),
  );
};
