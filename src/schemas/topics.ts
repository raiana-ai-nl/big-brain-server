import { Type, type Static } from 'typebox';

export const TopicsRequest = (maxTranscriptChars: number) =>
  Type.Object(
    { transcript: Type.String({ minLength: 1, maxLength: maxTranscriptChars }) },
    { additionalProperties: false },
  );

export const Topic = Type.Object({
  name: Type.String(),
  rank: Type.Integer({ minimum: 1 }),
  frequency: Type.Integer({ minimum: 1, maximum: 5 }),
  depth: Type.Integer({ minimum: 1, maximum: 5 }),
});

export const TopicsResult = Type.Object({
  topics: Type.Array(Topic, { maxItems: 10 }),
  model: Type.String(),
});
export type TopicsResult = Static<typeof TopicsResult>;
