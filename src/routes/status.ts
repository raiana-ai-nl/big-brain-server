import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { BRAIVE_FAVICON_SVG } from '../status/brand.js';
import { STATUS_PAGE_HTML } from '../status/status-page.js';
import type { StatusService } from '../services/status.js';

const CloudWord = Type.Object({ text: Type.String(), weight: Type.Integer() });

const EventStatusResponse = Type.Object({
  generatedAt: Type.String(),
  counters: Type.Object({
    people: Type.Integer({ description: 'Accounts that joined this brain' }),
    meetings: Type.Integer({ description: 'Meetings whose knowledge was synced' }),
    topicsDiscussed: Type.Integer({ description: 'Distinct interests discussed in at least one meeting' }),
    matches: Type.Integer({ description: 'Matches found between two people' }),
  }),
  topics: Type.Array(CloudWord, { description: 'Up to 50 interests, weighted by INTERESTED_IN + DISCUSSED connections' }),
  skills: Type.Array(CloudWord, { description: 'Up to 50 skills, weighted by the number of people who have them' }),
  graph: Type.Object(
    {
      nodes: Type.Array(CloudWord),
      links: Type.Array(
        Type.Object({
          source: Type.String(),
          target: Type.String(),
          meetings: Type.Integer({ description: 'Meetings that discussed both topics' }),
          people: Type.Integer({ description: 'People interested in both topics' }),
        }),
      ),
    },
    { description: 'Up to 24 topics and 36 links: topics discussed together or shared by the same people' },
  ),
});

/**
 * The public Braive event status board. No authentication: it shows only aggregate
 * counts and skill / interest names, never who has them.
 *
 *   GET /             the live status page (polls /status.json every 10 s)
 *   GET /status.json  the data behind it
 *   GET /favicon.svg  the Braive mark for the browser tab
 */
export const statusRoutes: FastifyPluginAsyncTypebox<{ status: StatusService }> = async (app, { status }) => {
  app.get('/', { schema: { hide: true } }, async (_request, reply) => {
    void reply.header('cache-control', 'no-store').type('text/html; charset=utf-8');
    return STATUS_PAGE_HTML;
  });

  app.get('/favicon.svg', { schema: { hide: true } }, async (_request, reply) => {
    void reply.header('cache-control', 'public, max-age=86400').type('image/svg+xml');
    return BRAIVE_FAVICON_SVG;
  });

  app.get(
    '/status.json',
    {
      schema: {
        tags: ['status'],
        summary: 'Public event status: counters and the topic / skill word clouds',
        response: { 200: EventStatusResponse },
      },
    },
    async (_request, reply) => {
      void reply.header('cache-control', 'no-store');
      return status.snapshot();
    },
  );
};
