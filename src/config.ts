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
  };
  /** Identifier of the central brain served by this instance. */
  brainId: string;
  access: {
    allowedUids: string[];
    allowedEmails: string[];
    allowedEmailDomains: string[];
    requireEmailVerified: boolean;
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
    },
    brainId,
    access: {
      allowedUids: list(env, 'ALLOWED_UIDS'),
      allowedEmails: list(env, 'ALLOWED_EMAILS').map((e) => e.toLowerCase()),
      allowedEmailDomains: list(env, 'ALLOWED_EMAIL_DOMAINS').map((d) => d.toLowerCase().replace(/^@/, '')),
      requireEmailVerified: bool(env, 'REQUIRE_EMAIL_VERIFIED', false),
    },
    apiDocsEnabled: bool(env, 'API_DOCS_ENABLED', nodeEnv === 'development'),
    debugKgViewEnabled: bool(env, 'ENABLE_DEBUG_KG_VIEW', false),
    shutdownTimeoutMs: int(env, 'SHUTDOWN_TIMEOUT_MS', 25_000, 1000, 600_000),
  };
}
