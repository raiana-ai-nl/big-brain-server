/**
 * Child process used by the persistence test: Relate allows one writable
 * open per store per process, so a "restart" is a new process.
 *   write <dbPath>  -> register a device, push one batch, close gracefully
 *   read  <dbPath>  -> print brain status + devices as JSON
 */
import { auth, batch, createTestApp, registerDevice, storedNodes } from './app.js';

const [mode, dbPath] = process.argv.slice(2);
const ctx = await createTestApp({ dbPath: dbPath! });
if (mode === 'write') {
  const { deviceId } = await registerDevice(ctx.app, 'alice', { deviceId: 'persist-dev' });
  const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth('alice'), payload: batch(deviceId, 'b1') });
  process.stdout.write(JSON.stringify({ push: res.json() }));
} else {
  const status = await ctx.app.inject({ method: 'GET', url: '/api/v1/brain/status', headers: auth('alice') });
  const again = await ctx.app.inject({ method: 'POST', url: '/api/v1/sync/push', headers: auth('alice'), payload: batch('persist-dev', 'b1') });
  process.stdout.write(JSON.stringify({ status: status.json(), again: again.json(), nodes: await storedNodes(ctx.app) }));
}
await ctx.app.close();
