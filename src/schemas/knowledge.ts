import { Type } from 'typebox';

/** An interest or a skill. `score` is how many different people have it; no person is ever named. */
const ScoredTopic = Type.Object({
  /** The normalised name: the same for every spelling of it. */
  key: Type.String(),
  name: Type.String(),
  score: Type.Integer({ minimum: 0 }),
});

export const InterestList = Type.Object({ interests: Type.Array(ScoredTopic) });
export const SkillList = Type.Object({ skills: Type.Array(ScoredTopic) });

/** How many matches you are part of, whatever their state. */
export const MatchCount = Type.Object({ total: Type.Integer({ minimum: 0 }) });
