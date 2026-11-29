import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from '../helpers/app.js';

/**
 * Runs the real entry point (src/index.ts) as a separate process with native
 * HTTPS, then stops it with SIGTERM. Firebase runs in Auth-emulator mode so
 * no credentials or network are needed (push is disabled in that mode).
 */
const entry = path.resolve(__dirname, '../../src/index.ts');

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function selfSignedCert(dir: string): { cert: string; key: string } {
  const cert = path.join(dir, 'server.crt');
  const key = path.join(dir, 'server.key');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  return { cert, key };
}

function get(port: number, urlPath: string, ca: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port, path: urlPath, ca, servername: 'localhost' }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on('error', reject);
  });
}

describe('server process', () => {
  let proc: ChildProcess | undefined;
  afterEach(() => {
    if (proc && proc.exitCode === null) proc.kill('SIGKILL');
  });

  it('serves HTTPS on the configured port and shuts down cleanly on SIGTERM', async () => {
    const dir = tempDir();
    const { cert, key } = selfSignedCert(dir);
    const port = await freePort();
    let output = '';
    proc = spawn(process.execPath, ['--import', 'tsx', entry], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(port),
        TLS_ENABLED: 'true',
        TLS_CERT_PATH: cert,
        TLS_KEY_PATH: key,
        RELATE_DB_PATH: path.join(dir, 'relate'),
        LOG_LEVEL: 'info',
        GOOGLE_APPLICATION_CREDENTIALS: '',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIREBASE_PROJECT_ID: 'demo-big-brain',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout!.on('data', (c) => (output += c));
    proc.stderr!.on('data', (c) => (output += c));

    const deadline = Date.now() + 20_000;
    while (!output.includes('Big Brain listening')) {
      if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`server did not start:\n${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const ca = fs.readFileSync(cert);
    const health = await get(port, '/health', ca);
    expect(health.status).toBe(200);
    const ready = await get(port, '/ready', ca);
    expect(JSON.parse(ready.body)).toMatchObject({ status: 'ready' });
    const unauth = await get(port, '/api/v1/brain/status', ca);
    expect(unauth.status).toBe(401);
    expect((await get(port, '/docs', ca)).status).toBe(404); // docs off in production

    const exited = new Promise<number | null>((resolve) => proc!.on('exit', (code) => resolve(code)));
    proc.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(output).toContain('Shutdown complete');
    expect(output).not.toContain('Bearer');
  });
});
