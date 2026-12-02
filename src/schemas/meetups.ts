import { Type, type Static } from 'typebox';
import { Identifier } from './common.js';

/**
 * A meetup invite as one of its members sees it: what they share, where and
 * when. Other members are only counted, never named.
 */
export const Meetup = Type.Object(
  {
    id: Type.String(),
    /** The shared skill's name, e.g. "Neo4j". */
    skill: Type.Union([Type.String(), Type.Null()]),
    room: Type.String(),
    venue: Type.String(),
    /** UTC ISO times; show them in `timezone`, the venue's own. */
    startsAt: Type.String(),
    endsAt: Type.String(),
    timezone: Type.String(),
    /** How many people are in the group, the caller included. */
    people: Type.Integer({ minimum: 1 }),
  },
  { $id: 'Meetup' },
);
export type Meetup = Static<typeof Meetup>;

export const MeetupList = Type.Object({ meetups: Type.Array(Type.Ref('Meetup')) });
export const MeetupParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

export const MeetupReceivedBody = Type.Object({ deviceId: Identifier }, { additionalProperties: false });
export const MeetupReceived = Type.Object({ deviceId: Type.String(), sentAt: Type.String(), receivedAt: Type.String() });
export type MeetupReceived = Static<typeof MeetupReceived>;
