import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/errors.js';
import { auth, createTestApp, FakeTranscriber, type TestContext } from '../helpers/app.js';

const AUDIO = Buffer.from('fake m4a bytes');

describe('POST /api/v1/transcriptions', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  const post = (headers: Record<string, string>, payload: Buffer | string, query = '') =>
    ctx.app.inject({ method: 'POST', url: `/api/v1/transcriptions${query}`, headers, payload });

  it('transcribes the raw audio body and passes the prompt along', async () => {
    const transcriber = new FakeTranscriber();
    ctx = await createTestApp({ transcriber });
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, AUDIO, `?prompt=${encodeURIComponent('Ada sprak over Relate')}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: `heard ${AUDIO.length} bytes`, languages: ['en'], model: 'fake-transcribe' });
    expect(transcriber.calls).toHaveLength(1);
    expect(transcriber.calls[0]).toMatchObject({ contentType: 'audio/mp4', prompt: 'Ada sprak over Relate' });
    expect(transcriber.calls[0]!.audio.equals(AUDIO)).toBe(true);
  });

  it('accepts content types with parameters', async () => {
    ctx = await createTestApp({ transcriber: new FakeTranscriber() });
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4; codecs=mp4a.40.2' }, AUDIO);
    expect(res.statusCode).toBe(200);
  });

  it('needs a signed-in member', async () => {
    const transcriber = new FakeTranscriber();
    ctx = await createTestApp({ transcriber, env: { ALLOWED_EMAILS: 'alice@example.com' } });
    expect((await post({ 'content-type': 'audio/mp4' }, AUDIO)).statusCode).toBe(401);
    expect((await post({ ...auth('bob'), 'content-type': 'audio/mp4' }, AUDIO)).statusCode).toBe(403);
    expect(transcriber.calls).toHaveLength(0);
  });

  it('rejects other content types (415) and an empty body (400)', async () => {
    const transcriber = new FakeTranscriber();
    ctx = await createTestApp({ transcriber });
    const json = await ctx.app.inject({ method: 'POST', url: '/api/v1/transcriptions', headers: auth('alice'), payload: { audio: 'x' } });
    expect(json.statusCode).toBe(415);
    expect(json.json()).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    const text = await post({ ...auth('alice'), 'content-type': 'text/plain' }, 'hello');
    expect(text.statusCode).toBe(415);
    expect(text.json()).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    const empty = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);
    expect(transcriber.calls).toHaveLength(0);
  });

  it('enforces TRANSCRIPTION_MAX_BYTES', async () => {
    ctx = await createTestApp({ transcriber: new FakeTranscriber(), env: { TRANSCRIPTION_MAX_BYTES: '2048' } });
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, Buffer.alloc(4096, 1));
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 2048 bytes' });
  });

  it('accepts audio larger than the JSON body limit', async () => {
    ctx = await createTestApp({ transcriber: new FakeTranscriber(), env: { MAX_BODY_BYTES: '1024' } });
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, Buffer.alloc(64 * 1024, 1));
    expect(res.statusCode).toBe(200);
  });

  it('answers 503 TRANSCRIPTION_UNAVAILABLE when no OpenAI key is configured', async () => {
    ctx = await createTestApp(); // the real OpenAI transcriber, without OPENAI_API_KEY
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, AUDIO);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'TRANSCRIPTION_UNAVAILABLE' });
  });

  it('passes upstream errors through in the standard error shape', async () => {
    const transcriber = new FakeTranscriber();
    transcriber.failWith = new AppError(502, 'UPSTREAM_ERROR', 'The transcription service failed', { retryAfterSeconds: 5 });
    ctx = await createTestApp({ transcriber });
    const res = await post({ ...auth('alice'), 'content-type': 'audio/mp4' }, AUDIO);
    expect(res.statusCode).toBe(502);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.json()).toMatchObject({ code: 'UPSTREAM_ERROR', requestId: expect.any(String) });
  });
});
