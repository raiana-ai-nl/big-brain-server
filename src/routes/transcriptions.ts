import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { AppError, validationFailed } from '../errors.js';
import { authErrors, security } from '../schemas/common.js';
import { TranscriptionQuery, TranscriptionResult } from '../schemas/transcriptions.js';
import { AUDIO_TYPES, type Transcriber } from '../services/transcription.js';

export interface TranscriptionRouteOptions {
  transcriber: Transcriber;
  maxAudioBytes: number;
}

const ACCEPTED = Object.keys(AUDIO_TYPES);

export const transcriptionRoutes: FastifyPluginAsyncTypebox<TranscriptionRouteOptions> = async (app, { transcriber, maxAudioBytes }) => {
  // Audio arrives as the raw request body. Scoped to this plugin, so no other route accepts audio.
  app.addContentTypeParser(ACCEPTED, { parseAs: 'buffer', bodyLimit: maxAudioBytes }, (_request, body, done) => done(null, body));

  app.post(
    '/transcriptions',
    {
      bodyLimit: maxAudioBytes,
      schema: {
        tags: ['transcription'],
        summary: 'Transcribe one audio file (e.g. a 30-second meeting chunk) with OpenAI',
        description: `Send the audio as the request body with its Content-Type (${ACCEPTED.join(', ')}). Nothing is stored: the audio is passed to OpenAI and the text returned.`,
        security,
        querystring: TranscriptionQuery,
        response: { 200: TranscriptionResult, 415: Type.Ref('ErrorResponse'), 502: Type.Ref('ErrorResponse'), ...authErrors },
      },
    },
    async (request) => {
      const contentType = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (!ACCEPTED.includes(contentType) || !Buffer.isBuffer(request.body)) {
        throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', `Send the audio as the request body with one of these Content-Types: ${ACCEPTED.join(', ')}`);
      }
      if (request.body.length === 0) throw validationFailed('The request body is empty; send the audio file');

      const started = Date.now();
      const result = await transcriber.transcribe({ audio: request.body, contentType, prompt: request.query.prompt });
      request.log.info(
        { bytes: request.body.length, contentType, ms: Date.now() - started, chars: result.text.length },
        'Transcribed audio',
      );
      return result;
    },
  );
};
