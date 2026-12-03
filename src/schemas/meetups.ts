import { Type, type Static } from 'typebox';
import { Identifier } from './common.js';

export const MeetupDecision = Type.Union([Type.Literal('PENDING'), Type.Literal('GOING'), Type.Literal('NOT_GOING')]);

/**
 * A meetup invite as one of its members sees it: what they share, where and
 * when. Other members are only counted, never named.
 */
export const Meetup = Type.Object(
  {
    id: Type.String(),
    /** The shared skill's name, e.g. "Neo4j". Null when the group shares an interest. */
    skill: Type.Union([Type.String(), Type.Null()]),
    /** The shared interest's name, e.g. "ontology". Null when the group shares a skill. */
    interest: Type.Union([Type.String(), Type.Null()]),
    room: Type.String(),
    venue: Type.String(),
    /** UTC ISO times; show them in `timezone`, the venue's own. */
    startsAt: Type.String(),
    endsAt: Type.String(),
    timezone: Type.String(),
    /** How many people were invited, the caller included. */
    people: Type.Integer({ minimum: 1 }),
    /** True when the caller was placed in this meetup; false for one set up for other people. */
    recommended: Type.Boolean(),
    /** The caller's own answer. PENDING until they answer, also for a meetup they were not invited to. */
    myDecision: MeetupDecision,
    /** How many said they go (the invited and people who joined on their own), and how many invited said no or have not answered. */
    going: Type.Integer({ minimum: 0 }),
    notGoing: Type.Integer({ minimum: 0 }),
    pending: Type.Integer({ minimum: 0 }),
    /** Similar skills and interests this meetup also covers, e.g. "Cypher" at a Neo4j table. */
    coveredTopics: Type.Array(Type.String()),
    /** What the table will talk about, written by the agent. Null until it has looked at the table. */
    description: Type.Union([Type.String(), Type.Null()]),
    /** Talking points, and things the people at the table can share with each other. Nobody is named. */
    topics: Type.Array(Type.String()),
    shares: Type.Array(Type.String()),
  },
  { $id: 'Meetup' },
);
export type Meetup = Static<typeof Meetup>;

export const MeetupList = Type.Object({ meetups: Type.Array(Type.Ref('Meetup')) });
export const MeetupParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

export const MeetupDecisionBody = Type.Object({ going: Type.Boolean() }, { additionalProperties: false });

export const MeetupReceivedBody = Type.Object({ deviceId: Identifier }, { additionalProperties: false });
export const MeetupReceived = Type.Object({ deviceId: Type.String(), sentAt: Type.String(), receivedAt: Type.String() });
export type MeetupReceived = Static<typeof MeetupReceived>;
