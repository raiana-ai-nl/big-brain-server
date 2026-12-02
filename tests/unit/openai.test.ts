import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { AppError } from '../../src/errors.js';
import { OpenAIClient } from '../../src/services/openai.js';
import { normaliseTopics, OpenAITopicExtractor, TOPICS_INSTRUCTIONS } from '../../src/services/topics.js';
import { OpenAITranscriber } from '../../src/services/transcription.js';

type Seen = {
  path?: string;
  authorization?: string;
  fields?: Record<string, string>;
  file?: { name: string; type: string; bytes: number };
  json?: Record<string, unknown>;
};
type Reply = { status: number; body: unknown; headers?: Record<string, string>; delayMs?: number };

/** A local stand-in for api.openai.com that records each request and answers with `reply`. */
let server: http.Server;
let baseUrl: string;
let seen: Seen | null;
let reply: Reply;
const log = Fastify({ logger: false }).log;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const contentType = req.headers['content-type'] ?? '';
    seen = { path: req.url, authorization: req.headers.authorization };
    if (contentType.startsWith('multipart/form-data')) {
      const form = await new Response(raw, { headers: { 'content-type': contentType } }).formData();
      seen.fields = {};
      for (const [key, value] of form) {
        if (typeof value === 'string') seen.fields[key] = value;
        else seen.file = { name: value.name, type: value.type, bytes: value.size };
      }
    } else {
      seen.json = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    }
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen = null;
  reply = { status: 200, body: { text: ' Hallo allemaal. ', languages: [{ code: 'nl' }] } };
});

const client = (env: Record<string, string> = {}) =>
  new OpenAIClient(loadConfig({ NODE_ENV: 'test', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: baseUrl, ...env }), log);

const audio = { audio: Buffer.from('m4a-bytes'), contentType: 'audio/mp4', prompt: 'previous words' };

async function failure(promise: Promise<unknown>): Promise<AppError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

describe('OpenAITranscriber', () => {
  it('sends the audio as a named multipart file with model and prompt, and returns trimmed text', async () => {
    const result = await new OpenAITranscriber(client(), 'gpt-transcribe').transcribe(audio);
    expect(result).toEqual({ text: 'Hallo allemaal.', languages: ['nl'], model: 'gpt-transcribe' });
    expect(seen).toEqual({
      path: '/v1/audio/transcriptions',
      authorization: 'Bearer sk-test',
      fields: { model: 'gpt-transcribe', response_format: 'json', prompt: 'previous words' },
      file: { name: 'audio.m4a', type: 'audio/mp4', bytes: audio.audio.length },
    });
  });

  it('uses the configured model and the extension of the content type', async () => {
    await new OpenAITranscriber(client(), 'gpt-other').transcribe({ audio: audio.audio, contentType: 'audio/wav' });
    expect(seen?.fields).toEqual({ model: 'gpt-other', response_format: 'json' });
    expect(seen?.file?.name).toBe('audio.wav');
  });

  it('reports OpenAI rejecting the audio as 400', async () => {
    reply = { status: 400, body: { error: { message: 'Audio file might be corrupted or unsupported', code: 'invalid_value' } } };
    const err = await failure(new OpenAITranscriber(client(), 'gpt-transcribe').transcribe(audio));
    expect(err).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED' });
    expect(err.message).toBe('The audio could not be transcribed: Audio file might be corrupted or unsupported');
  });
});

describe('OpenAITopicExtractor', () => {
  const answer = (content: unknown, extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content), refusal: null }, ...extra }] },
  });

  it('asks the chat model for strict JSON with the ranking instructions and the transcript as data', async () => {
    reply = answer({ topics: [{ name: 'paper recycling', frequency: 4, depth: 5 }, { name: 'weather', frequency: 5, depth: 1 }] });
    const result = await new OpenAITopicExtractor(client(), 'gpt-6-luna').extract('We talked about recycling paper.');
    expect(result).toEqual({
      model: 'gpt-6-luna',
      topics: [
        { name: 'paper recycling', rank: 1, frequency: 4, depth: 5 },
        { name: 'weather', rank: 2, frequency: 5, depth: 1 },
      ],
    });
    expect(seen?.path).toBe('/v1/chat/completions');
    expect(seen?.json).toMatchObject({
      model: 'gpt-6-luna',
      messages: [
        { role: 'system', content: TOPICS_INSTRUCTIONS },
        { role: 'user', content: '<transcript>\nWe talked about recycling paper.\n</transcript>' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'meeting_topics', strict: true } },
      reasoning_effort: 'low',
    });
  });

  it('tells the model that depth outweighs frequency, caps the list at 10, and wants English singular names', () => {
    expect(TOPICS_INSTRUCTIONS).toContain('Depth weighs more than frequency');
    expect(TOPICS_INSTRUCTIONS).toContain('at most 10 topics');
    expect(TOPICS_INSTRUCTIONS).toContain('Always in English, even when the conversation is in another language');
    expect(TOPICS_INSTRUCTIONS).toContain('Always in the singular: "ontology", not "ontologies"');
  });

  it('reports a refusal as 422 and a truncated answer as 502', async () => {
    reply = { status: 200, body: { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot help' } }] } };
    expect(await failure(new OpenAITopicExtractor(client(), 'gpt-6-luna').extract('x'))).toMatchObject({ statusCode: 422 });
    reply = { status: 200, body: { choices: [{ finish_reason: 'length', message: { content: '{"topics":[' } }] } };
    expect(await failure(new OpenAITopicExtractor(client(), 'gpt-6-luna').extract('x'))).toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_ERROR',
    });
  });
});

describe('normaliseTopics', () => {
  it('trims, drops empty and duplicate names, clamps scores, keeps order, caps at 10 and numbers ranks', () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ name: `topic ${i}`, frequency: 3, depth: 3 }));
    const topics = normaliseTopics({
      topics: [
        { name: '  Paper   recycling ', frequency: 9, depth: 0 },
        { name: 'paper recycling', frequency: 1, depth: 1 },
        { name: '   ', frequency: 2, depth: 2 },
        { name: 'Weather', frequency: 2.6, depth: 'deep' },
        ...many,
      ],
    });
    expect(topics).toHaveLength(10);
    expect(topics[0]).toEqual({ name: 'Paper recycling', rank: 1, frequency: 5, depth: 1 });
    expect(topics[1]).toEqual({ name: 'Weather', rank: 2, frequency: 3, depth: 1 });
    expect(topics.map((t) => t.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('rejects an answer without a topics list', () => {
    expect(() => normaliseTopics({ nope: [] })).toThrow(AppError);
  });
});

describe('OpenAIClient', () => {
  it('is disabled without a key and never calls OpenAI', async () => {
    const c = new OpenAIClient(loadConfig({ NODE_ENV: 'test', OPENAI_BASE_URL: baseUrl }), log);
    expect(c.enabled).toBe(false);
    expect((await failure(c.post('/x', {}, { rejected: 'r', operation: 'test' }))).code).toBe('AI_UNAVAILABLE');
    expect(seen).toBeNull();
  });

  it.each([
    [400, 400, 'VALIDATION_FAILED'],
    [401, 503, 'AI_UNAVAILABLE'],
    [413, 413, 'PAYLOAD_TOO_LARGE'],
    [500, 502, 'UPSTREAM_ERROR'],
  ])('maps OpenAI %i to %i %s', async (upstream, status, code) => {
    reply = { status: upstream, body: { error: { message: 'Something.', code: 'x' } } };
    const err = await failure(client().post('/x', {}, { rejected: 'r', operation: 'test' }));
    expect({ status: err.statusCode, code: err.code }).toEqual({ status, code });
  });

  it('keeps the OpenAI key out of every error message', async () => {
    reply = { status: 401, body: { error: { message: 'Incorrect API key provided: sk-test' } } };
    const err = await failure(client().post('/x', {}, { rejected: 'r', operation: 'test' }));
    expect(err.message).not.toContain('sk-test');
  });

  it('maps a rate limit to 503 with OpenAI’s Retry-After', async () => {
    reply = { status: 429, body: { error: { message: 'Rate limit' } }, headers: { 'retry-after': '7' } };
    const err = await failure(client().post('/x', {}, { rejected: 'r', operation: 'test' }));
    expect(err).toMatchObject({ statusCode: 503, code: 'UPSTREAM_ERROR', retryAfterSeconds: 7 });
  });

  it('times out after OPENAI_TIMEOUT_MS', async () => {
    reply = { status: 200, body: {}, delayMs: 1500 };
    const err = await failure(client({ OPENAI_TIMEOUT_MS: '1000' }).post('/x', {}, { rejected: 'r', operation: 'test' }));
    expect(err).toMatchObject({ statusCode: 502, code: 'UPSTREAM_ERROR', message: 'The AI service timed out' });
  });
});
