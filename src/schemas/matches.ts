import { Type, type Static } from 'typebox';
import { Identifier } from './common.js';
import { SyncNode, SyncRelationship } from './sync.js';

export const MatchDecision = Type.Union([Type.Literal('PENDING'), Type.Literal('ACCEPTED'), Type.Literal('DECLINED')]);
export type MatchDecision = Static<typeof MatchDecision>;

/** The other person's profile (headline, skills), revealed only once both people accepted. */
export const MatchedPerson = Type.Object({
  name: Type.Union([Type.String(), Type.Null()]),
  headline: Type.Union([Type.String(), Type.Null()]),
  skills: Type.Array(Type.String()),
  interests: Type.Array(Type.String()),
});

/**
 * A match as one of its two people sees it. `status` is ACCEPTED only when
 * both accepted; the other person's decline is never shown (it stays PENDING).
 */
export const Match = Type.Object(
  {
    id: Type.String(),
    status: MatchDecision,
    myDecision: MatchDecision,
    /** The other person's name: shown with the match request, before anyone decided. */
    personName: Type.Union([Type.String(), Type.Null()]),
    /** One point per shared skill, interest, language, school and field of study: higher means more in common. */
    score: Type.Integer({ minimum: 0 }),
    /** The score as a percentage, 1 to 99: it rises fast with the first points and levels off. */
    fit: Type.Integer({ minimum: 0, maximum: 99 }),
    sharedSkills: Type.Array(Type.String()),
    /** Interests both people have, including topics of their meetings. */
    sharedInterests: Type.Array(Type.String()),
    sharedLanguages: Type.Array(Type.String()),
    /** Schools both studied at. The names come only once both accepted; the count is there from the start. */
    sharedSchools: Type.Array(Type.String()),
    sharedSchoolCount: Type.Integer({ minimum: 0 }),
    /** Fields of study both have, e.g. "Computer Science". */
    sharedFields: Type.Array(Type.String()),
    /** Similar, not the same: pairs of [yours, theirs], e.g. ["Neo4j", "Graph databases"]. */
    similarTopics: Type.Array(Type.Tuple([Type.String(), Type.String()])),
    /** Why the two of you match, in a sentence or two. Null until the agent has looked at the pair. */
    description: Type.Union([Type.String(), Type.Null()]),
    /** How your two companies belong together, if they do: in the same field ("similar"), one offering what the other uses ("services"). Never set for colleagues. */
    companyFit: Type.Array(Type.Union([Type.Literal('similar'), Type.Literal('services')])),
    createdAt: Type.String(),
    person: Type.Union([MatchedPerson, Type.Null()]),
    /** True once the two confirmed that they met in person; it unlocks GET /matches/:id/graph. */
    met: Type.Boolean(),
    /** The event that was on when the match was made; null when the server has no events. */
    event: Type.Union([Type.Object({ id: Type.String(), name: Type.String() }), Type.Null()]),
  },
  { $id: 'Match' },
);
export type Match = Static<typeof Match>;

/** The other person's whole graph, in the shape phones push: readable only after the two met in person. */
export const MatchGraph = Type.Object({
  /** The id of the other person's own Person node among `nodes`. */
  personId: Type.Union([Type.String(), Type.Null()]),
  nodes: Type.Array(SyncNode),
  relationships: Type.Array(SyncRelationship),
});
export type MatchGraph = Static<typeof MatchGraph>;

export const MatchList = Type.Object({ matches: Type.Array(Type.Ref('Match')) });
export const MatchParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

export const MatchEvent = Type.Union([Type.Literal('MATCH_FOUND'), Type.Literal('MATCH_ACCEPTED')]);

export const MatchReceivedBody = Type.Object({ deviceId: Identifier, event: MatchEvent }, { additionalProperties: false });
export type MatchReceivedBody = Static<typeof MatchReceivedBody>;
export const MatchReceived = Type.Object({ deviceId: Type.String(), event: MatchEvent, sentAt: Type.String(), receivedAt: Type.String() });
export type MatchReceived = Static<typeof MatchReceived>;

/** A chat message as its reader sees it: who wrote it is only "me" or "the other person". */
export const MatchMessage = Type.Object({
  id: Type.Integer(),
  mine: Type.Boolean(),
  text: Type.String(),
  sentAt: Type.String(),
});
export type MatchMessage = Static<typeof MatchMessage>;

export const MatchMessageList = Type.Object({ messages: Type.Array(MatchMessage) });
/** `after`: the id of the last message the app already has, to fetch only newer ones. */
export const MatchMessagesQuery = Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0 })) });
export const MatchMessageBody = Type.Object({ text: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }) }, { additionalProperties: false });

/** `personId`: the other person's id, read from their code. */
export const MetBody = Type.Object({ personId: Identifier }, { additionalProperties: false });
/** `matchId` is null when the two have no match both accepted; `met` is true once both reported. */
export const MetResult = Type.Object({ matchId: Type.Union([Type.String(), Type.Null()]), met: Type.Boolean() });

export const MatchDecisionBody = Type.Object({ accept: Type.Boolean() }, { additionalProperties: false });
export type MatchDecisionBody = Static<typeof MatchDecisionBody>;
