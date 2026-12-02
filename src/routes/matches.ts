import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { MatchDecisionBody, MatchGraph, MatchList, MatchParams, MatchReceived, MatchReceivedBody } from '../schemas/matches.js';
import type { MatchingService } from '../services/matching.js';

const matchRef = Type.Ref('Match');

export const matchRoutes: FastifyPluginAsyncTypebox<{ matching: MatchingService }> = async (app, { matching }) => {
  app.get(
    '/matches',
    {
      schema: {
        tags: ['matches'],
        summary: 'People who share a skill with you',
        description: "Each match has the other person's name and a score. Their headline and skills are included only when both of you accepted.",
        security,
        response: { 200: MatchList, ...authErrors },
      },
    },
    async (request) => ({ matches: await matching.list(identityOf(request).uid) }),
  );

  app.get(
    '/matches/:id',
    {
      schema: { tags: ['matches'], summary: 'One of your matches', security, params: MatchParams, response: { 200: matchRef, ...authErrors } },
    },
    async (request) => matching.get(identityOf(request).uid, request.params.id),
  );

  app.get(
    '/matches/:id/graph',
    {
      schema: {
        tags: ['matches'],
        summary: "The other person's whole graph, after you two met in person",
        description: 'Every node and relationship the other person synced, in the shape phones push. 403 until the two of you are recorded as having met.',
        security,
        params: MatchParams,
        response: { 200: MatchGraph, ...authErrors },
      },
    },
    async (request) => matching.otherPersonsGraph(identityOf(request).uid, request.params.id),
  );

  app.post(
    '/matches/:id/received',
    {
      schema: {
        tags: ['matches'],
        summary: 'Confirm that this device received the push for a match',
        security,
        params: MatchParams,
        body: MatchReceivedBody,
        response: { 200: MatchReceived, ...authErrors },
      },
    },
    async (request) =>
      matching.markReceived(identityOf(request).uid, request.params.id, request.body.deviceId, request.body.event),
  );

  app.post(
    '/matches/:id/decision',
    {
      schema: {
        tags: ['matches'],
        summary: 'Accept or decline a match (final)',
        description: 'When both people accept, each gets a MATCH_ACCEPTED push and can read the other person from GET /matches/:id.',
        security,
        params: MatchParams,
        body: MatchDecisionBody,
        response: { 200: matchRef, ...authErrors },
      },
    },
    async (request) => matching.decide(identityOf(request).uid, request.params.id, request.body.accept),
  );
};
