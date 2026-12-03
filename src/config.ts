import path from 'node:path';

export type NodeEnv = 'development' | 'production' | 'test';
export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface AppConfig {
  nodeEnv: NodeEnv;
  host: string;
  port: number;
  logLevel: LogLevel;
  tls: {
    enabled: boolean;
    certPath: string;
    keyPath: string;
  };
  relateDbPath: string;
  /** SQLite file with the matches and their event log (MATCH_DB_PATH). Defaults to matches.sqlite next to the Relate store. */
  matchDbPath: string;
  /** The agent's own Relate store: its findings and checkpoints (AGENT_MEMORY_DB_PATH). Defaults to agent-memory next to the Relate store. */
  agentMemoryDbPath: string;
  matchAgent: {
    /** OpenAI model the matching agent runs on (OPENAI_MATCH_MODEL). */
    model: string;
    /** Most pairs the agent judges after one sync (MATCH_AGENT_MAX_CANDIDATES). */
    maxCandidates: number;
  };
  firebase: {
    /** Path to the service account JSON (GOOGLE_APPLICATION_CREDENTIALS). */
    credentialsPath: string | undefined;
    /** Optional explicit project id (required when using the Auth emulator without credentials). */
    projectId: string | undefined;
    /** Check Firebase token revocation on every request (one extra network call per request). */
    checkRevoked: boolean;
  };
  /** Maximum accepted HTTP request body in bytes. */
  bodyLimitBytes: number;
  queue: {
    /** Maximum number of operations waiting in the database queue before requests are rejected (503). */
    maxPending: number;
    /** Per-statement execution bound enforced by Relate itself, in ms (0 disables). */
    statementTimeoutMs: number;
  };
  sync: {
    maxNodesPerBatch: number;
    maxRelationshipsPerBatch: number;
  };
  meetup: {
    /** JSON file with the venue, timezone and slots (MEETUP_SLOTS_PATH). No file: meetups are off. */
    slotsPath: string;
    /** Fewest people who must share a skill before a group is formed. */
    minSize: number;
    /** Most tables one person is invited to (MEETUP_MAX_PER_PERSON). Never two at the same time. */
    maxPerPerson: number;
  };
  /** JSON file with the events and which one is on now (EVENTS_PATH). No file: matches carry no event. */
  eventsPath: string;
  /** Identifier of the central brain served by this instance. */
  brainId: string;
  access: {
    allowedUids: string[];
    allowedEmails: string[];
    allowedEmailDomains: string[];
    requireEmailVerified: boolean;
  };
  openai: {
    /** OPENAI_API_KEY. Optional: without it, the AI endpoints (transcriptions, topics) answer 503. Never sent to phones. */
    apiKey: string | undefined;
    /** OpenAI API base URL (OPENAI_BASE_URL); tests point it at a local fake. */
    baseUrl: string;
    /** Upper bound for one OpenAI request, in ms. */
    timeoutMs: number;
  };
  transcription: {
    /** OpenAI transcription model (OPENAI_TRANSCRIPTION_MODEL). */
    model: string;
    /** Largest accepted audio upload in bytes (TRANSCRIPTION_MAX_BYTES); OpenAI's own limit is 25 MB. */
    maxAudioBytes: number;
  };
  topics: {
    /** OpenAI model that extracts a meeting's topics (OPENAI_TOPICS_MODEL). */
    model: string;
    /** Longest accepted transcript in characters (TOPICS_MAX_TRANSCRIPT_CHARS). */
    maxTranscriptChars: number;
  };
  meetings: {
    /**
     * Base URL phones on the LAN reach this server at, e.g. https://192.168.1.100:8443 (PUBLIC_BASE_URL).
     * Used in the QR code's join link. Unset: the base URL of the organiser's own request.
     */
    publicBaseUrl: string | undefined;
    /** URL scheme of the app the join link redirects to (APP_SCHEME). */
    appScheme: string;
  };
  /** Expose Swagger UI at /docs. Defaults to true only in development. */
  apiDocsEnabled: boolean;
  /**
   * Serve the unauthenticated knowledge-graph debug view at /debug/kg
   * (ENABLE_DEBUG_KG_VIEW). It exposes the entire graph: keep it off in production.
   */
  debugKgViewEnabled: boolean;
  /** Upper bound for graceful shutdown before the process force-exits, in ms. */
  shutdownTimeoutMs: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, fallback: string): string {
  const v = env[key];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

function optStr(env: Env, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const v = optStr(env, key);
  if (v === undefined) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(v.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(v.toLowerCase())) return false;
  throw new ConfigError(`${key} must be a boolean (true/false), got "${v}"`);
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const v = optStr(env, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${key} must be an integer between ${min} and ${max}, got "${v}"`);
  }
  return n;
}

function list(env: Env, key: string): string[] {
  const v = optStr(env, key);
  if (v === undefined) return [];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** OpenAI's per-request limit for audio files. */
const OPENAI_MAX_AUDIO_BYTES = 25 * 1024 * 1024;

function publicBaseUrl(env: Env): string | undefined {
  const v = optStr(env, 'PUBLIC_BASE_URL');
  if (v === undefined) return undefined;
  if (!/^https?:\/\/[^\s/]+$/.test(v.replace(/\/+$/, ''))) {
    throw new ConfigError(`PUBLIC_BASE_URL must look like https://192.168.1.100:8443 (no path), got "${v}"`);
  }
  return v.replace(/\/+$/, '');
}

function appScheme(env: Env): string {
  const v = str(env, 'APP_SCHEME', 'bigbrain');
  if (!/^[a-z][a-z0-9+.-]*$/.test(v)) throw new ConfigError(`APP_SCHEME must be a URL scheme like "bigbrain", got "${v}"`);
  return v;
}

const LOG_LEVELS: readonly LogLevel[] = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

export function loadConfig(env: Env = process.env): AppConfig {
  const nodeEnvRaw = str(env, 'NODE_ENV', 'development');
  if (!['development', 'production', 'test'].includes(nodeEnvRaw)) {
    throw new ConfigError(`NODE_ENV must be development, production or test, got "${nodeEnvRaw}"`);
  }
  const nodeEnv = nodeEnvRaw as NodeEnv;

  const logLevel = str(env, 'LOG_LEVEL', 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  }

  const tlsEnabled = bool(env, 'TLS_ENABLED', false);
  const certPath = path.resolve(str(env, 'TLS_CERT_PATH', './certs/server.crt'));
  const keyPath = path.resolve(str(env, 'TLS_KEY_PATH', './certs/server.key'));

  const brainId = str(env, 'BRAIN_ID', 'default');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(brainId)) {
    throw new ConfigError('BRAIN_ID may only contain letters, digits, "_" and "-" (max 64 chars)');
  }

  const credentialsPath = optStr(env, 'GOOGLE_APPLICATION_CREDENTIALS');
  const relateDbPath = path.resolve(str(env, 'RELATE_DB_PATH', './data/relate'));

  return {
    nodeEnv,
    host: str(env, 'HOST', '0.0.0.0'),
    port: int(env, 'PORT', 8443, 0, 65535),
    logLevel,
    tls: { enabled: tlsEnabled, certPath, keyPath },
    relateDbPath,
    matchDbPath: path.resolve(str(env, 'MATCH_DB_PATH', path.join(path.dirname(relateDbPath), 'matches.sqlite'))),
    agentMemoryDbPath: path.resolve(str(env, 'AGENT_MEMORY_DB_PATH', path.join(path.dirname(relateDbPath), 'agent-memory'))),
    matchAgent: {
      model: str(env, 'OPENAI_MATCH_MODEL', str(env, 'OPENAI_TOPICS_MODEL', 'gpt-6-luna')),
      maxCandidates: int(env, 'MATCH_AGENT_MAX_CANDIDATES', 5, 1, 50),
    },
    firebase: {
      credentialsPath: credentialsPath ? path.resolve(credentialsPath) : undefined,
      projectId: optStr(env, 'FIREBASE_PROJECT_ID'),
      checkRevoked: bool(env, 'FIREBASE_CHECK_REVOKED', false),
    },
    bodyLimitBytes: int(env, 'MAX_BODY_BYTES', 2 * 1024 * 1024, 1024, 64 * 1024 * 1024),
    queue: {
      maxPending: int(env, 'DB_QUEUE_MAX_PENDING', 100, 1, 100_000),
      statementTimeoutMs: int(env, 'DB_STATEMENT_TIMEOUT_MS', 30_000, 0, 600_000),
    },
    sync: {
      maxNodesPerBatch: int(env, 'SYNC_MAX_NODES', 2000, 1, 100_000),
      maxRelationshipsPerBatch: int(env, 'SYNC_MAX_RELATIONSHIPS', 5000, 1, 100_000),
    },
    meetup: {
      slotsPath: path.resolve(str(env, 'MEETUP_SLOTS_PATH', './config/meetup-slots.json')),
      minSize: int(env, 'MEETUP_MIN_SIZE', 3, 2, 1000),
      maxPerPerson: int(env, 'MEETUP_MAX_PER_PERSON', 3, 1, 20),
    },
    eventsPath: path.resolve(str(env, 'EVENTS_PATH', './config/events.json')),
    brainId,
    access: {
      allowedUids: list(env, 'ALLOWED_UIDS'),
      allowedEmails: list(env, 'ALLOWED_EMAILS').map((e) => e.toLowerCase()),
      allowedEmailDomains: list(env, 'ALLOWED_EMAIL_DOMAINS').map((d) => d.toLowerCase().replace(/^@/, '')),
      requireEmailVerified: bool(env, 'REQUIRE_EMAIL_VERIFIED', false),
    },
    openai: {
      apiKey: optStr(env, 'OPENAI_API_KEY'),
      baseUrl: str(env, 'OPENAI_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, ''),
      timeoutMs: int(env, 'OPENAI_TIMEOUT_MS', 120_000, 1000, 600_000),
    },
    transcription: {
      model: str(env, 'OPENAI_TRANSCRIPTION_MODEL', 'gpt-transcribe'),
      maxAudioBytes: int(env, 'TRANSCRIPTION_MAX_BYTES', OPENAI_MAX_AUDIO_BYTES, 1024, OPENAI_MAX_AUDIO_BYTES),
    },
    topics: {
      model: str(env, 'OPENAI_TOPICS_MODEL', 'gpt-6-luna'),
      maxTranscriptChars: int(env, 'TOPICS_MAX_TRANSCRIPT_CHARS', 400_000, 1000, 2_000_000),
    },
    meetings: {
      publicBaseUrl: publicBaseUrl(env),
      appScheme: appScheme(env),
    },
    apiDocsEnabled: bool(env, 'API_DOCS_ENABLED', nodeEnv === 'development'),
    debugKgViewEnabled: bool(env, 'ENABLE_DEBUG_KG_VIEW', false),
    shutdownTimeoutMs: int(env, 'SHUTDOWN_TIMEOUT_MS', 25_000, 1000, 600_000),
  };
}
