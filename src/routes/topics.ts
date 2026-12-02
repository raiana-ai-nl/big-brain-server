import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { validationFailed } from '../errors.js';
import { authErrors, security } from '../schemas/common.js';
import { TopicsRequest, TopicsResult } from '../schemas/topics.js';
import type { TopicExtractor } from '../services/topics.js';

export interface TopicRouteOptions {
  extractor: TopicExtractor;
  maxTranscriptChars: number;
}

export const topicRoutes: FastifyPluginAsyncTypebox<TopicRouteOptions> = async (app, { extractor, maxTranscriptChars }) => {
  app.post(
    '/topics/extract',
    {
      // A long transcript can exceed the general JSON body limit; allow up to 4 bytes per character.
      bodyLimit: maxTranscriptChars * 4 + 1024,
      schema: {
        tags: ['topics'],
        summary: 'Extract up to 10 ranked topics of conversation from a finished meeting transcript',
        description:
          'Ranked by depth of discussion first, then by how often a topic came up. Nothing is stored: the transcript goes to OpenAI and the topics come back.',
        security,
        body: TopicsRequest(maxTranscriptChars),
        response: { 200: TopicsResult, 422: Type.Ref('ErrorResponse'), 502: Type.Ref('ErrorResponse'), ...authErrors },
      },
    },
    async (request) => {
      const transcript = request.body.transcript.trim();
      if (!transcript) throw validationFailed('The transcript is empty');
      const started = Date.now();
      const result = await extractor.extract(transcript);
      request.log.info({ chars: transcript.length, topics: result.topics.length, ms: Date.now() - started }, 'Extracted topics');
      return result;
    },
  );
};
