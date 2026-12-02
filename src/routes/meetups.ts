import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { MeetupList, MeetupParams, MeetupReceived, MeetupReceivedBody } from '../schemas/meetups.js';
import type { MeetupService } from '../services/meetups.js';

export const meetupRoutes: FastifyPluginAsyncTypebox<{ meetups: MeetupService }> = async (app, { meetups }) => {
  app.get(
    '/meetups',
    {
      schema: {
        tags: ['meetups'],
        summary: 'Your meetup invite: the shared skill, room, venue and time',
        description: 'Empty until you are placed in a group. The other members are counted, never named.',
        security,
        response: { 200: MeetupList, ...authErrors },
      },
    },
    async (request) => ({ meetups: await meetups.list(identityOf(request).uid) }),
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
