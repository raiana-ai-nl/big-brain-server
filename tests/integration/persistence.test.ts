import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { auth, batch, createTestApp, registerDevice, tempDir } from '../helpers/app.js';

const child = path.resolve(__dirname, '../helpers/persistence-child.ts');
const run = (mode: 'write' | 'read', dbPath: string) =>
  JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', child, mode, dbPath], { encoding: 'utf8', timeout: 60_000 }));

describe('persistence and shutdown', () => {
  it('persists knowledge and devices across application restarts', () => {
    const dbPath = path.join(tempDir(), 'relate');
    const written = run('write', dbPath);
    expect(written.push).toMatchObject({ status: 'COMMITTED', graphVersion: 1 });

    const read = run('read', dbPath);
    expect(read.status).toMatchObject({ graphVersion: 1, knowledge: { nodes: 2, relationships: 1 }, activeDevices: 1 });
    // The knowledge survived the restart: re-sending the batch finds everything already there.
    expect(read.again).toMatchObject({ changed: false, graphVersion: 1, stats: { nodesUnchanged: 2, relationshipsUnchanged: 1 } });
    expect(read.pull.nodes).toHaveLength(2);
    expect(read.pull.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['Concept:analytical engine', 'ada-lovelace']);
  });

  it('shuts down gracefully: in-flight work completes, then new work is refused', async () => {
    const ctx = await createTestApp();
    const { deviceId } = await registerDevice(ctx.app, 'alice');
    const inFlight = Array.from({ length: 5 }, (_, i) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/sync/push',
        headers: auth('alice'),
        payload: batch(deviceId, `b${i}`, {
          sequence: i,
          nodes: [{ id: `n${i}`, labels: ['Note'], properties: { i } }],
          relationships: [],
        }),
      }),
    );
    // Close once work is actually queued (accepted operations must still complete).
    const queue = ctx.app.services.queue;
    while (queue.stats().running + queue.stats().waiting === 0) await new Promise((r) => setImmediate(r));
    const closing = ctx.app.close();
    const responses = await Promise.all(inFlight);
    await closing;

    const codes = responses.map((r) => r.statusCode);
    // Every request either committed or was cleanly refused; nothing hangs or 500s.
    expect(codes.every((c) => c === 200 || c === 503)).toBe(true);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThan(0);
    expect(ctx.app.services.db.isReady).toBe(false);
    expect(ctx.app.services.queue.stats()).toMatchObject({ closed: true, waiting: 0, running: 0 });
    await expect(ctx.app.services.db.read('late', async () => 1)).rejects.toMatchObject({ code: 'SHUTTING_DOWN' });
  });
});
