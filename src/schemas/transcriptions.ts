import { Type, type Static } from 'typebox';

export const TranscriptionQuery = Type.Object({
  /** Context for the model, typically the end of the previous chunk's transcript. */
  prompt: Type.Optional(Type.String({ maxLength: 2000 })),
});
export type TranscriptionQuery = Static<typeof TranscriptionQuery>;

export const TranscriptionResult = Type.Object({
  text: Type.String(),
  languages: Type.Array(Type.String()),
  model: Type.String(),
});
export type TranscriptionResult = Static<typeof TranscriptionResult>;
