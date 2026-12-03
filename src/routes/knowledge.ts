import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { identityOf } from '../plugins/auth.js';
import { authErrors, security } from '../schemas/common.js';
import { InterestList, MatchCount, SkillList } from '../schemas/knowledge.js';
import type { KnowledgeScores } from '../services/knowledge-scores.js';
import type { MatchStore } from '../services/match-store.js';

const SCORE = '`score` is how many different people have it. Highest first, no limit. Nobody is named or identified.';

export const knowledgeRoutes: FastifyPluginAsyncTypebox<{ knowledge: KnowledgeScores; matchStore: MatchStore }> = async (
  app,
  { knowledge, matchStore },
) => {
  app.get(
    '/interests',
    {
      schema: {
        tags: ['knowledge'],
        summary: 'Every interest, with a score',
        description: `${SCORE} An interest that only came up in a meeting has score 0.`,
        security,
        response: { 200: InterestList, ...authErrors },
      },
    },
    async () => ({ interests: await knowledge.interests() }),
  );

  app.get(
    '/skills',
    {
      schema: { tags: ['knowledge'], summary: 'Every skill, with a score', description: SCORE, security, response: { 200: SkillList, ...authErrors } },
    },
    async () => ({ skills: await knowledge.skills() }),
  );

  app.get(
    '/matches/count',
    {
      schema: {
        tags: ['matches'],
        summary: 'How many matches you have',
        description: 'Every match you are part of, whatever its state.',
        security,
        response: { 200: MatchCount, ...authErrors },
      },
    },
    async (request) => ({ total: matchStore.forUser(identityOf(request).uid).length }),
  );
};
