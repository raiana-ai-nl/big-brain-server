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
    /** One point per shared skill, interest and language: higher means more in common. */
    score: Type.Integer({ minimum: 0 }),
    sharedSkills: Type.Array(Type.String()),
    /** Interests both people have, including topics of their meetings. */
    sharedInterests: Type.Array(Type.String()),
    sharedLanguages: Type.Array(Type.String()),
    createdAt: Type.String(),
    person: Type.Union([MatchedPerson, Type.Null()]),
    /** True once the two confirmed that they met in person; it unlocks GET /matches/:id/graph. */
    met: Type.Boolean(),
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

export const MatchDecisionBody = Type.Object({ accept: Type.Boolean() }, { additionalProperties: false });
export type MatchDecisionBody = Static<typeof MatchDecisionBody>;
