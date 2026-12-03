import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { type Meetup, MeetupDecisionBody, MeetupList, MeetupParams, MeetupReceived, MeetupReceivedBody } from '../schemas/meetups.js';
import type { MeetupService } from '../services/meetups.js';

export const meetupRoutes: FastifyPluginAsyncTypebox<{ meetups: MeetupService }> = async (app, { meetups }) => {
  app.get(
    '/meetups',
    {
      schema: {
        tags: ['meetups'],
        summary: 'Your recommended meetup: the shared skill or interest, room, venue and time',
        description: 'Empty until you are placed in a group. The other members are counted, never named: how many were invited, are going, are not going, and have not answered.',
        security,
        response: { 200: MeetupList, ...authErrors },
      },
    },
    async (request) => ({ meetups: await meetups.list(identityOf(request).uid) }),
  );

  app.get(
    '/meetups/all',
    {
      schema: {
        tags: ['meetups'],
        summary: 'Every meetup: yours and the ones set up for other people',
        description: 'Each has `recommended`: true for the one you were placed in (the same as GET /meetups), false for the others. Members are counted, never named. You may say you go to any of them, while it has room.',
        security,
        response: { 200: MeetupList, ...authErrors },
      },
    },
    async (request) => ({ meetups: await meetups.all(identityOf(request).uid) }),
  );

  app.post(
    '/meetups/:id/decision',
    {
      schema: {
        tags: ['meetups'],
        summary: 'Say whether you will go to the meetup',
        description: 'Your answer starts as PENDING. You may change it until the meetup starts (409 after that). Works for a meetup you were not invited to as well, while it has room (409 when full).',
        security,
        params: MeetupParams,
        body: MeetupDecisionBody,
        response: { 200: Type.Ref('Meetup'), ...authErrors },
      },
    },
    async (request): Promise<Meetup> => meetups.decide(identityOf(request).uid, request.params.id, request.body.going),
  );

  app.post(
    '/meetups/:id/received',
    {
      schema: {
        tags: ['meetups'],
        summary: 'Confirm that this device received the meetup invite push',
        security,
        params: MeetupParams,
        body: MeetupReceivedBody,
        response: { 200: MeetupReceived, ...authErrors },
      },
    },
    async (request) => meetups.markReceived(identityOf(request).uid, request.params.id, request.body.deviceId),
  );
};
