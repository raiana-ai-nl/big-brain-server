/**
 * Prepares the judges' Relate store, once per Docker volume (docker-compose.judges.yml runs it
 * before the server starts):
 *   1. starts the server briefly, so it creates the brain, its version counter and the SQLite tables;
 *   2. stops it again (Relate allows one writer);
 *   3. seeds the made-up demo event with scripts/demo/seed-demo.ts: 183 fictional people,
 *      their skills, interests and meetings, and the matches between them.
 * Every person, company and e-mail address in the seed is invented; none is based on a real person.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DATA = path.join(ROOT, 'data');
const MARKER = path.join(DATA, '.judges-seeded');
const PORT = '8099';

if (fs.existsSync(MARKER)) {
  console.log('Judges store already prepared; keeping it. Reset with: docker compose -f docker-compose.judges.yml down -v');
  process.exit(0);
}
fs.mkdirSync(DATA, { recursive: true });

console.log('1/3 Starting the server once to create the brain...');
const server: ChildProcess = spawn(process.execPath, ['dist/index.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT, HOST: '127.0.0.1', TLS_ENABLED: 'false', LOG_LEVEL: 'warn' },
  stdio: 'inherit',
});
const exited = new Promise<number | null>((resolve) => server.once('exit', (code) => resolve(code)));

let ready = false;
for (let i = 0; i < 120 && !ready && server.exitCode === null; i++) {
  await new Promise((r) => setTimeout(r, 500));
  ready = await fetch(`http://127.0.0.1:${PORT}/ready`).then((r) => r.ok, () => false);
}
if (!ready) {
  server.kill('SIGKILL');
  console.error('The server did not become ready; see its log above.');
  process.exit(1);
}

console.log('2/3 Stopping it again...');
server.kill('SIGTERM');
await exited;

console.log('3/3 Seeding the made-up demo event...');
const seed = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/demo/seed-demo.ts'], { cwd: ROOT, stdio: 'inherit' });
if (seed.status !== 0) process.exit(seed.status ?? 1);

fs.writeFileSync(MARKER, new Date().toISOString());
// The server runs as the image's "node" user (uid 1000); this one-shot container runs as root.
spawnSync('chown', ['-R', '1000:1000', DATA], { stdio: 'inherit' });
console.log('Judges store ready.');
