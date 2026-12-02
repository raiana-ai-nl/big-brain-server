import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { AppError } from '../../src/errors.js';
import { OpenAITranscriber } from '../../src/services/transcription.js';

type Seen = { authorization?: string; fields: Record<string, string>; file?: { name: string; type: string; bytes: number } };
type Reply = { status: number; body: unknown; headers?: Record<string, string>; delayMs?: number };

/** A local stand-in for api.openai.com that records the multipart request and answers with `reply`. */
let server: http.Server;
let baseUrl: string;
let seen: Seen | null;
let reply: Reply;
const log = Fastify({ logger: false }).log;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
    const fields: Record<string, string> = {};
    let file: Seen['file'];
    for (const [key, value] of form) {
      if (typeof value === 'string') fields[key] = value;
      else file = { name: value.name, type: value.type, bytes: value.size };
    }
    seen = { authorization: req.headers.authorization, fields, file };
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

const transcriber = (env: Record<string, string> = {}) =>
  new OpenAITranscriber(
    loadConfig({ NODE_ENV: 'test', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: baseUrl, ...env }),
    log,
  );

const input = { audio: Buffer.from('m4a-bytes'), contentType: 'audio/mp4', prompt: 'previous words' };

async function failure(promise: Promise<unknown>): Promise<AppError> {
  const err = await promise.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(AppError);
  return err as AppError;
}

describe('OpenAITranscriber', () => {
  it('sends the audio as a named multipart file with model and prompt, and returns trimmed text', async () => {
    const result = await transcriber().transcribe(input);
    expect(result).toEqual({ text: 'Hallo allemaal.', languages: ['nl'], model: 'gpt-transcribe' });
    expect(seen).toEqual({
      authorization: 'Bearer sk-test',
      fields: { model: 'gpt-transcribe', response_format: 'json', prompt: 'previous words' },
      file: { name: 'audio.m4a', type: 'audio/mp4', bytes: input.audio.length },
    });
  });

  it('uses OPENAI_TRANSCRIPTION_MODEL and the extension of the content type', async () => {
    await transcriber({ OPENAI_TRANSCRIPTION_MODEL: 'gpt-other' }).transcribe({ audio: input.audio, contentType: 'audio/wav' });
    expect(seen?.fields).toEqual({ model: 'gpt-other', response_format: 'json' });
    expect(seen?.file?.name).toBe('audio.wav');
  });

  it('is disabled without a key and never calls OpenAI', async () => {
    const t = new OpenAITranscriber(loadConfig({ NODE_ENV: 'test', OPENAI_BASE_URL: baseUrl }), log);
    expect(t.enabled).toBe(false);
    expect((await failure(t.transcribe(input))).code).toBe('TRANSCRIPTION_UNAVAILABLE');
    expect(seen).toBeNull();
  });

  it.each([
    [400, 400, 'VALIDATION_FAILED'],
    [401, 503, 'TRANSCRIPTION_UNAVAILABLE'],
    [413, 413, 'PAYLOAD_TOO_LARGE'],
    [500, 502, 'UPSTREAM_ERROR'],
  ])('maps OpenAI %i to %i %s', async (upstream, status, code) => {
    reply = { status: upstream, body: { error: { message: 'Invalid file format.', code: 'x' } } };
    const err = await failure(transcriber().transcribe(input));
    expect({ status: err.statusCode, code: err.code }).toEqual({ status, code });
  });

  it('keeps the OpenAI key out of every error message', async () => {
    reply = { status: 401, body: { error: { message: 'Incorrect API key provided: sk-test' } } };
    const err = await failure(transcriber().transcribe(input));
    expect(err.message).not.toContain('sk-test');
  });

  it('maps a rate limit to 503 with OpenAI’s Retry-After', async () => {
    reply = { status: 429, body: { error: { message: 'Rate limit' } }, headers: { 'retry-after': '7' } };
    const err = await failure(transcriber().transcribe(input));
    expect(err).toMatchObject({ statusCode: 503, code: 'UPSTREAM_ERROR', retryAfterSeconds: 7 });
  });

  it('times out after OPENAI_TIMEOUT_MS', async () => {
    reply = { status: 200, body: { text: 'late' }, delayMs: 1500 };
    const err = await failure(transcriber({ OPENAI_TIMEOUT_MS: '1000' }).transcribe(input));
    expect(err).toMatchObject({ statusCode: 502, code: 'UPSTREAM_ERROR', message: 'Transcription timed out' });
  });
});
