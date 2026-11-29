import { describe, expect, it } from 'vitest';
import { QueueFullError, ShuttingDownError } from '../../src/errors.js';
import { SerialQueue } from '../../src/services/queue.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('SerialQueue', () => {
  it('never runs two operations at the same time', async () => {
    const queue = new SerialQueue(1000);
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        queue.run(`op${i}`, async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await sleep(Math.random() * 3);
          order.push(i);
          active--;
        }),
      ),
    );
    expect(maxActive).toBe(1);
    expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i)); // FIFO
  });

  it('propagates results and errors to the caller', async () => {
    const queue = new SerialQueue(10);
    await expect(queue.run('ok', async () => 42)).resolves.toBe(42);
    await expect(queue.run('fail', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    // The queue keeps working after a failure.
    await expect(queue.run('ok2', () => 'still fine')).resolves.toBe('still fine');
    expect(queue.stats()).toMatchObject({ completed: 2, failed: 1 });
  });

  it('applies backpressure when the configured depth is reached', async () => {
    const queue = new SerialQueue(2);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = queue.run('a', () => gate);
    const b = queue.run('b', () => gate);
    expect(queue.stats()).toMatchObject({ running: 1, waiting: 1 });
    await expect(queue.run('c', () => 1)).rejects.toBeInstanceOf(QueueFullError);
    release();
    await Promise.all([a, b]);
    expect(queue.stats().rejected).toBe(1);
  });

  it('rejects re-entrant operations instead of deadlocking', async () => {
    const queue = new SerialQueue(10);
    await expect(queue.run('outer', () => queue.run('inner', () => 1))).rejects.toThrow(/Re-entrant/);
  });

  it('drains accepted work on shutdown and refuses new work', async () => {
    const queue = new SerialQueue(10);
    const done: string[] = [];
    const ops = ['a', 'b', 'c'].map((name) => queue.run(name, async () => { await sleep(5); done.push(name); }));
    await queue.drain();
    expect(done).toEqual(['a', 'b', 'c']);
    await Promise.all(ops);
    await expect(queue.run('late', () => 1)).rejects.toBeInstanceOf(ShuttingDownError);
  });
});
