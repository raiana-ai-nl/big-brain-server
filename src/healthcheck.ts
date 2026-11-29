/**
 * Docker HEALTHCHECK probe: GET /health on the loopback interface.
 * With TLS it verifies the server certificate against TLS_CA_PATH (the
 * mkcert root CA copied next to the certificate by generate-certs.sh) for
 * the name "localhost". Exit 0 = healthy, 1 = unhealthy.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const port = Number(process.env.PORT ?? 8443);
const tls = ['1', 'true', 'yes', 'on'].includes((process.env.TLS_ENABLED ?? 'false').toLowerCase());
const caPath = process.env.TLS_CA_PATH ?? '/app/certs/rootCA.pem';

const done = (ok: boolean, reason?: string) => {
  if (!ok) console.error(`unhealthy: ${reason ?? 'unknown'}`);
  process.exit(ok ? 0 : 1);
};

const onResponse = (res: http.IncomingMessage) => {
  res.resume();
  done(res.statusCode === 200, `status ${res.statusCode}`);
};

const timeout = 4000;
const req = tls
  ? https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/health',
        servername: 'localhost',
        timeout,
        ...(fs.existsSync(caPath)
          ? { ca: fs.readFileSync(caPath) }
          : // No CA available: this is a loopback liveness probe only, never a client connection.
            { rejectUnauthorized: false }),
      },
      onResponse,
    )
  : http.get({ host: '127.0.0.1', port, path: '/health', timeout }, onResponse);

req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', (err) => done(false, err.message));
