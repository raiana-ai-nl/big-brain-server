import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';

/** Audio content types the endpoint accepts, with the file extension OpenAI needs to recognise the format. */
export const AUDIO_TYPES: Readonly<Record<string, string>> = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
};

export interface TranscriptionInput {
  audio: Buffer;
  /** One of AUDIO_TYPES. */
  contentType: string;
  /** Context for the model, e.g. the end of the previous chunk's transcript. */
  prompt?: string;
}

export interface Transcription {
  text: string;
  /** ISO-639-1 codes the model detected; may be empty. */
  languages: string[];
  model: string;
}

/** Speech to text. Replaceable so tests run without OpenAI. */
export interface Transcriber {
  readonly enabled: boolean;
  transcribe(input: TranscriptionInput): Promise<Transcription>;
}

type OpenAIResponse = {
  text?: string;
  languages?: { code?: string }[];
  error?: { message?: string; code?: string; type?: string };
};

const unavailable = (message: string) => new AppError(503, 'TRANSCRIPTION_UNAVAILABLE', message);
const upstream = (message: string, retryAfterSeconds: number, status = 502) =>
  new AppError(status, 'UPSTREAM_ERROR', message, { retryAfterSeconds });

/**
 * Sends audio to OpenAI's /audio/transcriptions. The API key stays on the server; phones only ever
 * see Big Brain's error format. Runs outside the database queue: it never touches Relate.
 */
export class OpenAITranscriber implements Transcriber {
  readonly enabled: boolean;

  constructor(
    private readonly config: Pick<AppConfig, 'openai' | 'transcription'>,
    private readonly log: FastifyBaseLogger,
  ) {
    this.enabled = config.openai.apiKey !== undefined;
  }

  async transcribe({ audio, contentType, prompt }: TranscriptionInput): Promise<Transcription> {
    const { apiKey, baseUrl, timeoutMs } = this.config.openai;
    const { model } = this.config.transcription;
    if (!apiKey) throw unavailable('Transcription is not configured on this server');

    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: contentType }), `audio.${AUDIO_TYPES[contentType] ?? 'm4a'}`);
    form.append('model', model);
    form.append('response_format', 'json');
    if (prompt) form.append('prompt', prompt);

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      this.log.warn({ err, errorCategory: 'upstream' }, timedOut ? 'OpenAI transcription timed out' : 'OpenAI unreachable');
      throw upstream(timedOut ? 'Transcription timed out' : 'The transcription service could not be reached', 5);
    }

    const body = (await response.json().catch(() => ({}))) as OpenAIResponse;
    if (response.ok) {
      return {
        text: (body.text ?? '').trim(),
        languages: (body.languages ?? []).map((l) => l.code).filter((c): c is string => typeof c === 'string'),
        model,
      };
    }

    // Log OpenAI's status and error code, never the audio or text.
    const upstreamInfo = { status: response.status, openaiCode: body.error?.code ?? body.error?.type, errorCategory: 'upstream' };
    switch (response.status) {
      case 400:
        this.log.info(upstreamInfo, 'OpenAI rejected the audio');
        throw new AppError(400, 'VALIDATION_FAILED', `The audio could not be transcribed: ${body.error?.message ?? 'rejected'}`);
      case 401:
      case 403:
        this.log.error(upstreamInfo, 'OpenAI rejected the server API key (OPENAI_API_KEY)');
        throw unavailable('Transcription is not available right now');
      case 413:
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'The audio is larger than the transcription service accepts');
      case 429: {
        this.log.warn(upstreamInfo, 'OpenAI rate limit or quota reached');
        const retryAfter = Number(response.headers.get('retry-after'));
        throw upstream('The transcription service is busy', Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 10, 503);
      }
      default:
        this.log.warn(upstreamInfo, 'OpenAI transcription failed');
        throw upstream('The transcription service failed', 5);
    }
  }
}
