import fs from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { Database, RelateError, type Connection, type ParamValue, type Row } from '@relate/relate';
import { AppError, DatabaseError } from '../errors.js';
import type { SerialQueue } from './queue.js';

export type Params = { [name: string]: ParamValue };

/**
 * The statement surface handed to queued callbacks. Every call runs on the
 * single shared connection, inside whatever transaction the surrounding
 * DatabaseService.read/write opened. A Tx must not escape its callback.
 */
export interface Tx {
  query<T extends Row = Row>(cypher: string, params?: Params): Promise<T[]>;
  /** The first row, or undefined. */
  one<T extends Row = Row>(cypher: string, params?: Params): Promise<T | undefined>;
}

export interface DatabaseStatus {
  ready: boolean;
  path: string;
  openedAt: string | null;
}

/**
 * Schema for internal metadata and domain knowledge. Verified against
 * Relate 1.4: node/relationship uniqueness constraints and RANGE indexes
 * with IF NOT EXISTS are supported and idempotent.
 */
const SCHEMA_STATEMENTS: readonly string[] = [
  'CREATE CONSTRAINT system_user_uid IF NOT EXISTS FOR (n:SystemUser) REQUIRE n.uid IS UNIQUE',
  'CREATE CONSTRAINT system_device_id IF NOT EXISTS FOR (n:SystemDevice) REQUIRE n.deviceId IS UNIQUE',
  'CREATE CONSTRAINT system_brain_id IF NOT EXISTS FOR (n:SystemBrain) REQUIRE n.brainId IS UNIQUE',
  'CREATE CONSTRAINT system_graph_version_brain IF NOT EXISTS FOR (n:SystemGraphVersion) REQUIRE n.brainId IS UNIQUE',
  // Batch idempotency: key = "<deviceId>|<batchId>", enforced by the engine.
  'CREATE CONSTRAINT system_sync_batch_key IF NOT EXISTS FOR (n:SystemSyncBatch) REQUIRE n.key IS UNIQUE',
  // Device-local id -> canonical id mapping: key = "<deviceId>|<kind>|<localId>".
  'CREATE CONSTRAINT system_local_id_key IF NOT EXISTS FOR (n:SystemLocalId) REQUIRE n.key IS UNIQUE',
  'CREATE INDEX system_local_id_canonical IF NOT EXISTS FOR (n:SystemLocalId) ON (n.canonicalId)',
  'CREATE INDEX system_device_push_token IF NOT EXISTS FOR (n:SystemDevice) ON (n.pushToken)',
  // Domain knowledge: canonical id and change version (pull cursor).
  'CREATE CONSTRAINT knowledge_id IF NOT EXISTS FOR (n:Knowledge) REQUIRE n.bb_id IS UNIQUE',
  'CREATE INDEX knowledge_version IF NOT EXISTS FOR (n:Knowledge) ON (n.bb_version)',
];

/**
 * Owns the one writable Relate database of this process. No other module
 * opens the database; every statement goes through the serial queue.
 *
 * Relate's Node client (1.4) exposes no Database#close(): the single-writer
 * lease is released when the process exits (verified, including after
 * SIGKILL). Shutdown therefore drains the queue, checkpoints, and refuses
 * further work.
 */
export class DatabaseService {
  private db: Database | undefined;
  private conn: Connection | undefined;
  private ready = false;
  private openedAt: string | null = null;
  private readonly tx: Tx;

  constructor(
    private readonly dbPath: string,
    private readonly queue: SerialQueue,
    private readonly log: FastifyBaseLogger,
    private readonly options: { statementTimeoutMs: number } = { statementTimeoutMs: 0 },
  ) {
    this.tx = {
      query: async <T extends Row = Row>(cypher: string, params?: Params) => {
        const result = await this.connection().queryAsync(cypher, params ?? {});
        return result.rows as T[];
      },
      one: async <T extends Row = Row>(cypher: string, params?: Params) => {
        const result = await this.connection().queryAsync(cypher, params ?? {});
        return result.rows[0] as T | undefined;
      },
    };
  }

  /** Open the store (creating it if needed) and apply the schema. */
  async open(): Promise<void> {
    if (this.db) throw new Error('Database already open');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const started = Date.now();
    try {
      this.db = Database.open(this.dbPath);
    } catch (err) {
      throw new DatabaseError(
        `Cannot open Relate database at ${this.dbPath} (is another process using it?)`,
        err,
      );
    }
    this.conn = this.db.connect();
    if (this.options.statementTimeoutMs > 0) this.conn.setStatementTimeout(this.options.statementTimeoutMs);
    await this.queue.run('schema.init', async () => {
      for (const statement of SCHEMA_STATEMENTS) await this.tx.query(statement);
    });
    this.ready = true;
    this.openedAt = new Date().toISOString();
    this.log.info({ dbPath: this.dbPath, durationMs: Date.now() - started }, 'Relate database opened');
  }

  status(): DatabaseStatus {
    return { ready: this.ready, path: this.dbPath, openedAt: this.openedAt };
  }

  get isReady(): boolean {
    return this.ready;
  }

  /** Run read-only statements as one queued operation (auto-commit). */
  read<T>(label: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.queue.run(label, async () => {
      this.connection();
      try {
        return await fn(this.tx);
      } catch (err) {
        throw this.wrap(label, err);
      }
    });
  }

  /**
   * Run statements as one queued operation inside one explicit transaction.
   * Commits when `fn` resolves; rolls back when it throws. Callers receive
   * the result only after a successful commit.
   */
  write<T>(label: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.queue.run(label, async () => {
      const conn = this.connection();
      conn.begin();
      let result: T;
      try {
        result = await fn(this.tx);
      } catch (err) {
        this.safeRollback(conn, label);
        throw this.wrap(label, err);
      }
      try {
        conn.commit();
      } catch (err) {
        this.safeRollback(conn, label);
        throw this.wrap(label, err);
      }
      return result;
    });
  }

  /** Flush pending changes into the snapshot (the WAL already makes commits durable). */
  async checkpoint(): Promise<void> {
    await this.queue.run('checkpoint', () => {
      this.db?.checkpoint();
    });
  }

  /** Drain queued work, checkpoint, and refuse further operations. */
  async close(): Promise<void> {
    if (!this.db) return;
    this.ready = false;
    await this.queue.drain();
    try {
      this.db.checkpoint();
    } catch (err) {
      this.log.error({ err }, 'Checkpoint during shutdown failed (WAL remains authoritative)');
    }
    this.conn = undefined;
    this.db = undefined;
    this.log.info('Relate database closed');
  }

  private connection(): Connection {
    if (!this.conn) throw new AppError(503, 'NOT_READY', 'Database is not open');
    return this.conn;
  }

  private safeRollback(conn: Connection, label: string): void {
    try {
      conn.rollback();
    } catch (err) {
      // A failed statement or commit may already have ended the transaction.
      this.log.debug({ err, operation: label }, 'Rollback after failure was a no-op');
    }
  }

  private wrap(label: string, err: unknown): unknown {
    if (err instanceof AppError) return err;
    if (err instanceof RelateError) {
      return new DatabaseError(`Database operation "${label}" failed`, err);
    }
    return err;
  }
}

/** True when `err` (or its cause) is a Relate constraint violation. */
export function isConstraintViolation(err: unknown): boolean {
  const relateErr = err instanceof RelateError ? err : err instanceof Error && err.cause instanceof RelateError ? err.cause : undefined;
  return relateErr?.code === 'Neo.ClientError.Schema.ConstraintValidationFailed';
}
