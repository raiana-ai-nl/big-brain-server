import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';

type OpenAIError = { error?: { message?: string; code?: string; type?: string } };

export interface OpenAIRequestOptions {
  /** Shown before OpenAI's own message when it rejects the input (400), e.g. "The audio could not be transcribed". */
  rejected: string;
  /** Log label, e.g. "transcription". */
  operation: string;
}

/**
 * The server's only door to OpenAI. Holds the key, applies the timeout and maps every OpenAI
 * failure to Big Brain's error format, so phones never see the key or OpenAI's raw errors.
 * Runs outside the database queue.
 */
export class OpenAIClient {
  readonly enabled: boolean;

  constructor(
    private readonly config: Pick<AppConfig, 'openai'>,
    private readonly log: FastifyBaseLogger,
  ) {
    this.enabled = config.openai.apiKey !== undefined;
  }

  /** POSTs JSON (an object) or multipart (FormData) to `path` and returns OpenAI's JSON answer. */
  async post<T>(path: string, body: FormData | object, { rejected, operation }: OpenAIRequestOptions): Promise<T> {
    const { apiKey, baseUrl, timeoutMs } = this.config.openai;
    if (!apiKey) throw new AppError(503, 'AI_UNAVAILABLE', 'AI features are not configured on this server');

    const json = !(body instanceof FormData);
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, ...(json ? { 'content-type': 'application/json' } : {}) },
        body: json ? JSON.stringify(body) : body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      this.log.warn({ err, operation, errorCategory: 'upstream' }, timedOut ? 'OpenAI request timed out' : 'OpenAI unreachable');
      throw new AppError(502, 'UPSTREAM_ERROR', timedOut ? 'The AI service timed out' : 'The AI service could not be reached', {
        retryAfterSeconds: 5,
      });
    }

    const answer = (await response.json().catch(() => ({}))) as T & OpenAIError;
    if (response.ok) return answer;

    // Log OpenAI's status and error code, never the content that was sent.
    const info = { status: response.status, openaiCode: answer.error?.code ?? answer.error?.type, operation, errorCategory: 'upstream' };
    switch (response.status) {
      case 400:
        this.log.info(info, 'OpenAI rejected the input');
        throw new AppError(400, 'VALIDATION_FAILED', `${rejected}: ${answer.error?.message ?? 'rejected'}`);
      case 401:
      case 403:
        this.log.error(info, 'OpenAI rejected the server API key (OPENAI_API_KEY)');
        throw new AppError(503, 'AI_UNAVAILABLE', 'AI features are not available right now');
      case 413:
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The input is larger than the AI service accepts');
      case 429: {
        this.log.warn(info, 'OpenAI rate limit or quota reached');
        const retryAfter = Number(response.headers.get('retry-after'));
        throw new AppError(503, 'UPSTREAM_ERROR', 'The AI service is busy', {
          retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 10,
        });
      }
      default:
        this.log.warn(info, 'OpenAI request failed');
        throw new AppError(502, 'UPSTREAM_ERROR', 'The AI service failed', { retryAfterSeconds: 5 });
    }
  }
}
