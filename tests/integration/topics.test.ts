import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import { auth, createTestApp, FakeTopicExtractor, type TestContext } from '../helpers/app.js';

describe('POST /api/v1/topics/extract', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  const extract = (payload: object, user: 'alice' | 'bob' | null = 'alice') =>
    ctx.app.inject({ method: 'POST', url: '/api/v1/topics/extract', headers: user ? auth(user) : {}, payload });

  it('returns the ranked topics for a transcript', async () => {
    const topics = new FakeTopicExtractor();
    ctx = await createTestApp({ topics });
    const res = await extract({ transcript: '  We discussed paper recycling at length.  ' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      model: 'fake-topics',
      topics: [
        { name: 'paper recycling', rank: 1, frequency: 4, depth: 5 },
        { name: 'weather', rank: 2, frequency: 5, depth: 1 },
      ],
    });
    expect(topics.calls).toEqual(['We discussed paper recycling at length.']);
  });

  it('needs a signed-in member', async () => {
    const topics = new FakeTopicExtractor();
    ctx = await createTestApp({ topics, env: { ALLOWED_EMAILS: 'alice@example.com' } });
    expect((await extract({ transcript: 'x' }, null)).statusCode).toBe(401);
    expect((await extract({ transcript: 'x' }, 'bob')).statusCode).toBe(403);
    expect(topics.calls).toHaveLength(0);
  });

  it('validates the transcript', async () => {
    const topics = new FakeTopicExtractor();
    ctx = await createTestApp({ topics, env: { TOPICS_MAX_TRANSCRIPT_CHARS: '1000' } });
    expect((await extract({})).statusCode).toBe(400);
    expect((await extract({ transcript: '' })).statusCode).toBe(400);
    expect((await extract({ transcript: '   ' })).statusCode).toBe(400);
    expect((await extract({ transcript: 'x'.repeat(1001) })).statusCode).toBe(400);
    expect(topics.calls).toHaveLength(0);
  });

  it('accepts a transcript longer than the general JSON body limit', async () => {
    ctx = await createTestApp({ topics: new FakeTopicExtractor(), env: { MAX_BODY_BYTES: '1024' } });
    expect((await extract({ transcript: 'word '.repeat(10_000) })).statusCode).toBe(200);
  });

  it('answers 503 AI_UNAVAILABLE when no OpenAI key is configured', async () => {
    ctx = await createTestApp(); // the real extractor, without OPENAI_API_KEY
    const res = await extract({ transcript: 'x' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'AI_UNAVAILABLE' });
  });

  it('passes upstream errors through in the standard error shape', async () => {
    const topics = new FakeTopicExtractor();
    topics.failWith = new AppError(502, 'UPSTREAM_ERROR', 'The AI service failed', { retryAfterSeconds: 5 });
    ctx = await createTestApp({ topics });
    const res = await extract({ transcript: 'x' });
    expect(res.statusCode).toBe(502);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ code: 'UPSTREAM_ERROR' });
  });
});
