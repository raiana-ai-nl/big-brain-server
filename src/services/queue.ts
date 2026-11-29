import { AsyncLocalStorage } from 'node:async_hooks';
import PQueue from 'p-queue';
import { QueueFullError, ShuttingDownError } from '../errors.js';

export interface QueueStats {
  /** Operations waiting to start. */
  waiting: number;
  /** Operations currently executing (0 or 1). */
  running: number;
  /** Configured maximum of waiting + running operations before new work is refused. */
  maxPending: number;
  /** Whether new work is refused because the queue is draining for shutdown. */
  closed: boolean;
  completed: number;
  failed: number;
  rejected: number;
}

/**
 * The single-concurrency execution queue that serialises every Relate
 * operation (reads and writes).
 *
 * The queue is in-memory: operations that are waiting when the process dies
 * are lost, and their callers never receive a response (they must retry —
 * synchronisation batches are idempotent for exactly this reason).
 *
 * A queued operation must never enqueue another operation and await it: with
 * concurrency 1 that would deadlock. `run` detects such re-entrancy (via
 * AsyncLocalStorage) and fails fast instead. Multi-statement work belongs in
 * one queued callback (see DatabaseService.write).
 */
export class SerialQueue {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly context = new AsyncLocalStorage<{ label: string }>();
  private closed = false;
  private completed = 0;
  private failed = 0;
  private rejected = 0;

  constructor(private readonly maxPending: number) {}

  /** Enqueue an operation. Resolves/rejects with the operation's own result/error. */
  run<T>(label: string, operation: () => Promise<T> | T): Promise<T> {
    const outer = this.context.getStore();
    if (outer) {
      return Promise.reject(
        new Error(
          `Re-entrant database queue operation "${label}" inside "${outer.label}" would deadlock; ` +
            'perform all statements inside the outer operation instead',
        ),
      );
    }
    if (this.closed) {
      this.rejected++;
      return Promise.reject(new ShuttingDownError());
    }
    const depth = this.queue.size + this.queue.pending;
    if (depth >= this.maxPending) {
      this.rejected++;
      return Promise.reject(new QueueFullError(depth));
    }
    return this.queue.add(async () => {
      try {
        const result = await this.context.run({ label }, operation);
        this.completed++;
        return result;
      } catch (err) {
        this.failed++;
        throw err;
      }
    }) as Promise<T>;
  }

  /** True when called from inside a queued operation. */
  get insideOperation(): boolean {
    return this.context.getStore() !== undefined;
  }

  stats(): QueueStats {
    return {
      waiting: this.queue.size,
      running: this.queue.pending,
      maxPending: this.maxPending,
      closed: this.closed,
      completed: this.completed,
      failed: this.failed,
      rejected: this.rejected,
    };
  }

  /** Refuse new work and wait until every accepted operation has finished. */
  async drain(): Promise<void> {
    this.closed = true;
    await this.queue.onIdle();
  }
}
