import type { OpenAIClient } from './openai.js';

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

type OpenAIResponse = { text?: string; languages?: { code?: string }[] };

/** Sends audio to OpenAI's /audio/transcriptions through the shared OpenAI client. */
export class OpenAITranscriber implements Transcriber {
  constructor(
    private readonly openai: OpenAIClient,
    private readonly model: string,
  ) {}

  get enabled(): boolean {
    return this.openai.enabled;
  }

  async transcribe({ audio, contentType, prompt }: TranscriptionInput): Promise<Transcription> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio)], { type: contentType }), `audio.${AUDIO_TYPES[contentType] ?? 'm4a'}`);
    form.append('model', this.model);
    form.append('response_format', 'json');
    if (prompt) form.append('prompt', prompt);

    const body = await this.openai.post<OpenAIResponse>('/audio/transcriptions', form, {
      rejected: 'The audio could not be transcribed',
      operation: 'transcription',
    });
    return {
      text: (body.text ?? '').trim(),
      languages: (body.languages ?? []).map((l) => l.code).filter((c): c is string => typeof c === 'string'),
      model: this.model,
    };
  }
}
