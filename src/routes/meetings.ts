import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import {
  JoinedMeeting,
  JoinedMeetings,
  JoinMeetingBody,
  MeetingParams,
  MeetingParticipants,
  RegisteredMeeting,
  RegisterMeetingBody,
  SharedMeeting,
} from '../schemas/meetings.js';
import type { MeetingService } from '../services/meetings.js';

const baseUrlOf = (request: FastifyRequest) => `${request.protocol}://${request.host}`;

/** Authenticated meeting participation (under /api/v1). */
export const meetingRoutes: FastifyPluginAsyncTypebox<{ meetings: MeetingService }> = async (app, { meetings }) => {
  app.post(
    '/meetings',
    {
      schema: {
        tags: ['meetings'],
        summary: 'Register a meeting you organise, and get the join link for its QR code',
        security,
        body: RegisterMeetingBody,
        response: { 200: RegisteredMeeting, 201: RegisteredMeeting, ...authErrors },
      },
    },
    async (request, reply) => {
      const { meeting, created } = await meetings.register(identityOf(request).uid, request.body.meetingId, baseUrlOf(request));
      reply.code(created ? 201 : 200);
      return meeting;
    },
  );

  app.post(
    '/meetings/:id/join',
    {
      schema: {
        tags: ['meetings'],
        summary: 'Join a meeting (after scanning its QR code); the organiser gets a push',
        security,
        params: MeetingParams,
        body: JoinMeetingBody,
        response: { 200: JoinedMeeting, ...authErrors },
      },
    },
    async (request) => meetings.join(identityOf(request).uid, request.params.id, request.body.name),
  );

  app.get(
    '/meetings/joined',
    {
      schema: {
        tags: ['meetings'],
        summary: 'Meetings you joined that their organiser has shared (synced)',
        security,
        response: { 200: JoinedMeetings, ...authErrors },
      },
    },
    async (request) => ({ meetings: await meetings.joined(identityOf(request).uid) }),
  );

  app.get(
    '/meetings/:id',
    {
      schema: {
        tags: ['meetings'],
        summary: 'A meeting you organised or joined: details, organiser and topics (404 until the organiser shared it)',
        security,
        params: MeetingParams,
        response: { 200: SharedMeeting, ...authErrors },
      },
    },
    async (request) => meetings.get(identityOf(request).uid, request.params.id),
  );

  app.get(
    '/meetings/:id/participants',
    {
      schema: {
        tags: ['meetings'],
        summary: 'Who joined a meeting you organise',
        security,
        params: MeetingParams,
        response: { 200: MeetingParticipants, ...authErrors },
      },
    },
    async (request) => ({ participants: await meetings.participants(identityOf(request).uid, request.params.id) }),
  );
};

/**
 * The QR code's link (public, no auth): redirects to the app with the meeting id. It reveals
 * nothing and touches no data; joining happens in the app, signed in.
 */
export const joinLinkRoutes: FastifyPluginAsyncTypebox<{ meetings: MeetingService }> = async (app, { meetings }) => {
  app.get(
    '/join/:id',
    {
      schema: {
        tags: ['meetings'],
        summary: 'QR code link: redirects (302) to the Big Brain app with the meeting id',
        params: MeetingParams,
      },
    },
    async (request, reply) => reply.redirect(meetings.appLink(request.params.id), 302),
  );
};
