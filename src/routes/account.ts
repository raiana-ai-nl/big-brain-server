import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import type { AccountService } from '../services/account.js';

const count = Type.Integer({ minimum: 0 });
const DeletedData = Type.Object({
  nodesDeleted: count,
  relationshipsDeleted: count,
  nodesKept: count,
  devices: count,
  matches: count,
  meetups: count,
  meetings: count,
});

export const accountRoutes: FastifyPluginAsyncTypebox<{ account: AccountService }> = async (app, { account }) => {
  app.delete(
    '/me',
    {
      schema: {
        tags: ['account'],
        summary: 'Delete everything Big Brain holds about you',
        description:
          'Removes your knowledge, matches and chats, your place at meetup tables, the meetings you registered and your devices. Only your account record stays (that this sign-in exists), without any link to your profile. Knowledge other people sent too (a shared skill) stays for them. It cannot be undone; a later sync starts again from nothing. Your phone keeps its own graph.',
        security,
        response: { 200: DeletedData, ...authErrors },
      },
    },
    async (request) => account.deleteMyData(identityOf(request).uid),
  );
};
