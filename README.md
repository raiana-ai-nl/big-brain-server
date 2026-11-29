# Big Brain — central knowledge graph backend

Mobile clients keep local Relate knowledge graphs and synchronise logical graph
changes with one central graph: the **Big Brain**. This service authenticates
clients with Firebase, manages their devices, applies sync batches to an
embedded [Relate](https://github.com/relatedb/relate) database through a single
serialised queue, and signals other devices through Firebase Cloud Messaging.

- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Firebase setup](#firebase-setup)
- [LAN IP and certificates](#lan-ip-and-certificates)
- [Trusting the certificate on phones](#trusting-the-certificate-on-mobile-devices)
- [Docker deployment](#docker-deployment)
- [Local development](#local-development)
- [API](#api)
- [Testing](#testing)
- [Persistence and backups](#persistence-and-backups)
- [Known limitations](#known-limitations)
- [Deviations from the original brief](#deviations-from-the-original-brief)

## Architecture

```
 phones (Relate local graph)            one Docker container, one Node.js process
 ┌──────────────┐  HTTPS + Firebase ID token  ┌───────────────────────────────────────────────┐
 │ iOS / Android├────────────────────────────►│ Fastify (native HTTPS, schemas, JSON errors)   │
 └──────▲───────┘                             │   auth hook: verify token (firebase-admin)     │
        │                                     │   access policy (allow-lists) → 401 / 403      │
        │ FCM data-only "signal" pushes       │ routes: health · devices · sync · brain        │
        │ (GRAPH_UPDATED, …)                  │ services: devices, synchronisation             │
        │                                     │   ├─ deduplication (batch idempotency)         │
 ┌──────┴───────┐                             │   ├─ entity resolution (stable keys, mappings) │
 │ Firebase FCM │◄── notifications (outside ──┤   └─ reconciliation (additive, conflicts)      │
 └──────────────┘    the DB queue)            │ SerialQueue (p-queue, concurrency 1)           │
                                              │ DatabaseService ── Relate (embedded, koffi)    │
                                              └──────────────────────┬────────────────────────┘
                                                                     │ WAL + Parquet
                                                            Docker volume /data/relate
```

| Concern | Where |
|---|---|
| Config from env | [src/config.ts](src/config.ts) |
| App wiring, error format, lifecycle | [src/app.ts](src/app.ts), [src/index.ts](src/index.ts) |
| Bearer-token auth + access policy | [src/plugins/auth.ts](src/plugins/auth.ts), [src/services/access-policy.ts](src/services/access-policy.ts) |
| Firebase Admin init, token verification, FCM transport | [src/services/firebase.ts](src/services/firebase.ts) |
| Single-concurrency queue | [src/services/queue.ts](src/services/queue.ts) |
| The only owner of the Relate database | [src/services/database.ts](src/services/database.ts) |
| Devices and push tokens | [src/services/devices.ts](src/services/devices.ts) |
| Sync orchestration, pull, status | [src/services/synchronisation.ts](src/services/synchronisation.ts) |
| Dedup / entity resolution / reconciliation (replaceable interfaces) | [src/services/deduplication.ts](src/services/deduplication.ts), [src/services/entity-resolution.ts](src/services/entity-resolution.ts), [src/services/reconciliation.ts](src/services/reconciliation.ts) |
| Notifications | [src/services/notifications.ts](src/services/notifications.ts) |

**Relate is embedded.** `@relate/relate` (1.4.0) loads Relate's native library
(Rust, C ABI) in-process through koffi. Prebuilt binaries exist for linux x64/arm64
(glibc) and macOS, which is why the image is Debian-based. No Relate server runs.

**Everything goes through one queue.** Every Relate operation (reads, writes,
schema setup, checkpoints) runs inside `SerialQueue` with concurrency 1. A write
operation is one explicit Relate transaction (`begin` … `commit`/`rollback`) that
may issue many statements without re-entering the queue. Re-entrant queue use is
detected and fails fast instead of deadlocking. When `DB_QUEUE_MAX_PENDING` is
reached, requests get `503 QUEUE_FULL` with `Retry-After`. **The queue is
in-memory:** work waiting in it when the process dies is lost and its callers get
no response. Committed transactions are durable (Relate's fsync'd WAL; verified
to survive `SIGKILL`). Clients must retry, and sync batches are idempotent for
exactly this reason. FCM calls never run while the queue is held.

### Data model

Internal metadata uses `System*` labels and `SYSTEM_*` relationship types. Domain
knowledge nodes always carry the `Knowledge` label plus their own labels. Internal
properties on knowledge use the `bb_` prefix and are stripped from every API
response.

```
(:SystemUser {uid, email, emailVerified})-[:SYSTEM_MEMBER_OF {since}]->(:SystemBrain {brainId})
(:SystemUser)-[:SYSTEM_OWNS]->(:SystemDevice {deviceId, ownerUid, name, platform, appVersion, active,
                                registeredAt, lastSeenAt, deactivatedAt, pushToken, pushTokenUpdatedAt,
                                lastSequence, lastPushedVersion, lastPulledVersion})
(:SystemBrain)-[:SYSTEM_HAS_VERSION]->(:SystemGraphVersion {brainId, version, updatedAt})
(:SystemDevice)-[:SYSTEM_SUBMITTED]->(:SystemSyncBatch {key, batchId, sequence, payloadHash, status,
                                       graphVersion, receivedAt, committedAt, resultJson, sourceJson, provenanceJson})
(:SystemSyncBatch)-[:SYSTEM_ASSERTED {localId, effect, confidence, matchedBy}]->(:Knowledge)   // provenance
(:SystemSyncBatch)-[:SYSTEM_RAISED]->(:SystemFactConflict {entityId, property, existingValue, incomingValue, status})
(:SystemLocalId {key: "<deviceId>|n|<localId>", canonicalId})                                  // local ↔ canonical ids
(:Knowledge:<Labels> {bb_id, bb_version, bb_keyNamespace?, bb_keyId?, …domain properties})
(:Knowledge)-[:<TYPE> {bb_id, bb_version, bb_sources: [batchKeys], …domain properties}]->(:Knowledge)
```

Constraints (verified against Relate 1.4): unique `SystemUser.uid`,
`SystemDevice.deviceId`, `SystemBrain.brainId`, `SystemGraphVersion.brainId`,
`SystemSyncBatch.key` (**the idempotency guarantee**), `SystemLocalId.key` and
`Knowledge.bb_id`, plus range indexes on `Knowledge.bb_version`,
`SystemLocalId.canonicalId` and `SystemDevice.pushToken`.

### Synchronisation semantics

1. The token is verified and the access policy applied (401/403).
2. The payload is validated: JSON schema, then semantic checks (reserved names, duplicate local ids, size limits → 400/413).
3. One queued transaction then:
   - checks device ownership, active status and brain membership (403/404),
   - checks idempotency on `deviceId|batchId`: same payload returns the stored result with `duplicate: true`; a different payload returns `409 BATCH_ID_REUSED`,
   - runs entity resolution, reconciliation, provenance and conflict records, the graph version bump and the batch receipt.
4. The response is sent only after commit.
5. `GRAPH_UPDATED` goes to the other devices afterwards, outside the queue. A failed push never undoes the commit.

- **Identity.** A node with a stable `key` (`{namespace, id}`, e.g. `email`/`ada@example.com`, `wikidata`/`Q42`) maps to a deterministic canonical id on every device. A node without a key is the same entity only when the *same device* sends the same `localId` again (stored mapping). Entities are **never merged by name**. Relationships are identified by `(start, type, end)`.
- **Additive merge.** New labels and properties are added to existing entities. A differing value for an existing property is a contradiction: the stored value is kept and a `SystemFactConflict` is recorded (see `openConflicts` in brain status). Nothing is overwritten silently.
- **Graph version.** A monotonically increasing integer per brain, advanced only by batches that change something. Every changed node or relationship carries `bb_version`.
- **Pull.** `GET /sync/pull?since=N` returns the *current state* of everything changed in versions `(N, toVersion]`, whole versions at a time (`SYNC_PULL_MAX_VERSIONS` per page). Continue with `since=toVersion` while `hasMore` is true.
- **Extension points.** `EntityResolutionStrategy` (vector similarity, semantic resolution, LLM proposals with `confidence < 1`), `ConflictPolicy` (confidence scores, multi-source corroboration) and the `DeduplicationService` / `ReconciliationService` interfaces. Optional `confidence` (0–1) on nodes and relationships is stored with the provenance today.
- **Out of scope** (as specified): deletions, concurrent edits, conflict resolution and full bidirectional replication.

## Prerequisites

- Docker with Compose v2 (tested: Docker 29.4, arm64).
- For local development: Node.js ≥ 22.12 (tested with 24), pnpm 12 via corepack (`corepack enable pnpm`; the version is pinned in `package.json`).
- [mkcert](https://github.com/FiloSottile/mkcert) (`brew install mkcert nss`). The script has an openssl fallback.
- A Firebase project.

## Firebase setup

1. **Project:** create one at <https://console.firebase.google.com>.
2. **Authentication:** *Build → Authentication → Get started*, then enable the providers your app uses (e.g. Email/Password, Google, Apple). The mobile app signs in with the Firebase SDK and sends `Authorization: Bearer <ID token>` (`getIdToken()`; the SDK refreshes it hourly). The backend only verifies tokens. It never accepts user ids from request bodies.
3. **Service account:** *Project settings → Service accounts → Generate new private key*. Save the file as `secrets/firebase-service-account.json` (git- and docker-ignored). Docker mounts it as the secret `/run/secrets/firebase_service_account`. On Linux hosts the container user (uid 1000) must be able to read it: `chmod 644`, or `sudo chown 1000 secrets/firebase-service-account.json`. **Never commit it.**
4. **Cloud Messaging:**
   - **Android:** register the app (*Project settings → General → Add app*) and add `google-services.json` to the app. Nothing else is needed server-side.
   - **iOS (APNs):** register the iOS app and add `GoogleService-Info.plist`. In the Apple Developer portal create an **APNs Auth Key (.p8)**, then upload it under *Project settings → Cloud Messaging → Apple app configuration* with its Key ID and your Team ID. In Xcode enable *Push Notifications* and *Background Modes → Remote notifications*.
   - Pushes from this server are **data-only** (`apns-push-type: background`, `content-available: 1`). They carry `event`, `brainId` and `graphVersion` only, never knowledge content. iOS throttles background pushes and drops them when the app was force-quit, so clients should also pull when they come to the foreground.
   - The client sends its FCM token with `PUT /api/v1/devices/:id/push-token`, and again whenever `onTokenRefresh` fires. Tokens FCM reports as unregistered or invalid are deleted automatically.
5. **Access control:** with no allow-lists, every verified user of the Firebase project may use the brain. To restrict it, set `ALLOWED_EMAIL_DOMAINS`, `ALLOWED_EMAILS` (verified emails only) or `ALLOWED_UIDS`. Everyone else gets 403.

## LAN IP and certificates

Find the host's LAN IP (`ipconfig getifaddr en0` on macOS, `hostname -I` on Linux) and give it a fixed DHCP lease if you can: the certificate is bound to it.

```bash
./scripts/generate-certs.sh 192.168.1.100
```

```bash
./scripts/generate-certs.sh 192.168.1.100 bigbrain.local
```

The script runs `mkcert -install` (it creates a local CA and trusts it on this machine), then issues `certs/server.crt` and `certs/server.key` for the IP, the optional hostname, `localhost`, `127.0.0.1` and `::1`. It also copies the CA's **public** certificate to `certs/rootCA.pem` for your phones. The CA private key stays in `mkcert -CAROOT`. The script refuses to overwrite existing certificates unless you confirm interactively or pass `--force`. `--openssl` uses a plain-openssl CA in `~/.big-brain-ca` instead of mkcert. Leaf certificates are valid for ≤ 825 days, as iOS requires.

> Keep the CA private key to yourself: anyone holding it can impersonate any site to devices that trust the CA. Remove the CA from test phones when the hackathon is over.

## Trusting the certificate on mobile devices

Never disable certificate verification in the app. Trust the local CA instead.

**iOS (device or simulator)**
1. AirDrop or e-mail `certs/rootCA.pem` to the device (rename it to `rootCA.crt` if needed), or serve it over plain HTTP on the LAN.
2. *Settings → General → VPN & Device Management*: install the downloaded profile.
3. *Settings → General → About → Certificate Trust Settings*: enable **full trust** for the CA. This step is required.
4. The simulator also accepts drag-and-drop of the file, or `xcrun simctl keychain booted add-root-cert certs/rootCA.pem`.

**Android**

Since Android 7 (API 24), apps do **not** trust user-installed CAs by default, so installing the CA in the system settings is not enough. Ship the CA inside the debug build instead:

1. Copy `certs/rootCA.pem` to `app/src/debug/res/raw/big_brain_dev_ca.pem`.
2. Create `app/src/debug/res/xml/network_security_config.xml`:
   ```xml
   <network-security-config>
     <debug-overrides>
       <trust-anchors>
         <certificates src="@raw/big_brain_dev_ca" />
         <certificates src="system" />
       </trust-anchors>
     </debug-overrides>
   </network-security-config>
   ```
3. Reference it in the debug manifest: `<application android:networkSecurityConfig="@xml/network_security_config" …>`.

`debug-overrides` only applies to debuggable builds, so release builds never trust the dev CA. (React Native/Expo/Flutter use the same Android mechanism.) Optionally also install the CA under *Settings → Security → Encryption & credentials → Install a certificate → CA certificate* so Chrome trusts it.

Check from the phone's browser: `https://192.168.1.100:8443/health` should load without a warning.

## Docker deployment

```bash
cp .env.example .env
```

```bash
./scripts/generate-certs.sh 192.168.1.100
```

Copy your service account key to `secrets/firebase-service-account.json` (see [Firebase setup](#firebase-setup)), then:

```bash
docker compose up -d --build
```

Check it from the host:

```bash
curl --cacert certs/rootCA.pem https://192.168.1.100:8443/ready
```

- Exactly **one** service, `big-brain`. Never scale it: Relate allows one writer process per store.
- Port `8443` is published on all host interfaces (`BIND_ADDRESS`, `HOST_PORT`). Allow it through the host firewall; on macOS, allow incoming connections for Docker.
- The Relate data lives in the named volume `big-brain_relate-data` (mounted at `/data`). Certificates are mounted read-only from `./certs`; the service account comes in as a Docker secret.
- The container runs as the non-root `node` user, has `restart: unless-stopped` and `init: true`, and its health check runs `GET /health` over TLS against `rootCA.pem`.
- On `docker compose stop`, SIGTERM stops new requests (`/ready` turns 503), finishes in-flight requests, waits for notification dispatch, drains the queue, checkpoints Relate and exits 0 (`stop_grace_period: 40s`).

## Local development

```bash
corepack enable
```

```bash
pnpm install
```

Run with hot reload (reads `.env`):

```bash
pnpm dev
```

Set `TLS_ENABLED=false` in `.env` for plain HTTP during development, or keep TLS and point `TLS_CERT_PATH`/`TLS_KEY_PATH` at `./certs`. `RELATE_DB_PATH` defaults to `./data/relate`. Stop the dev server before starting the container if both point at the same store.

**Without Firebase credentials:** run the [Firebase Auth emulator](https://firebase.google.com/docs/emulator-suite) and set `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099`, `FIREBASE_PROJECT_ID=demo-big-brain` and an empty `GOOGLE_APPLICATION_CREDENTIALS`. Push is disabled in this mode.

API docs: set `API_DOCS_ENABLED=true` (the default when `NODE_ENV=development`) and open `/docs`; the OpenAPI JSON is at `/docs/json`. Docs are off in the Docker deployment.

## API

All `/api/v1` routes need `Authorization: Bearer <Firebase ID token>`. Errors always look like:

```json
{ "statusCode": 409, "code": "BATCH_ID_REUSED", "error": "Conflict", "message": "…", "requestId": "…", "details": {} }
```

Codes: `UNAUTHENTICATED` 401, `FORBIDDEN`/`DEVICE_INACTIVE` 403, `NOT_FOUND` 404, `VALIDATION_FAILED` 400, `PAYLOAD_TOO_LARGE` 413, `CONFLICT`/`BATCH_ID_REUSED` 409, `QUEUE_FULL`/`SHUTTING_DOWN`/`NOT_READY` 503 (with `Retry-After`), `DATABASE_ERROR`/`INTERNAL` 500.

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Liveness (no auth) |
| GET | `/ready` | Database/queue readiness and queue depth (no auth) |
| POST | `/api/v1/devices/register` | Register/re-register a device (201 new, 200 existing) |
| GET | `/api/v1/devices[?includeInactive=true]` | Your devices |
| GET | `/api/v1/devices/:id` | One of your devices (403 if someone else's) |
| PATCH | `/api/v1/devices/:id` | Update `name` / `appVersion` |
| PUT | `/api/v1/devices/:id/push-token` | Register/rotate the FCM token (never returned) |
| DELETE | `/api/v1/devices/:id` | Deactivate (no sync, no pushes; history kept) |
| POST | `/api/v1/sync/push` | Submit a batch |
| GET | `/api/v1/sync/status/:batchId?deviceId=` | Batch status |
| GET | `/api/v1/sync/pull?deviceId=&since=&limit=` | Changes since a version |
| GET | `/api/v1/brain/status` | Graph version, counts, open conflicts |

Examples (`$TOKEN` is a Firebase ID token). For a quick manual token with an email/password user, use the Auth REST API with your **Web API key**:

```bash
TOKEN=$(curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$WEB_API_KEY" -H 'content-type: application/json' -d '{"email":"you@example.com","password":"…","returnSecureToken":true}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).idToken')
```

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' https://192.168.1.100:8443/api/v1/devices/register -d '{"deviceId":"3f1c9a2e-phone","name":"Pixel 9","platform":"android","appVersion":"0.1.0"}'
```

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' https://192.168.1.100:8443/api/v1/sync/push -d '{
  "deviceId": "3f1c9a2e-phone", "batchId": "2026-11-28T12:00:00Z-0001", "sequence": 1, "timestamp": "2026-11-28T12:00:00Z",
  "nodes": [
    {"localId": "p1", "labels": ["Person"], "key": {"namespace": "email", "id": "ada@example.com"}, "properties": {"name": "Ada Lovelace", "born": 1815}},
    {"localId": "c1", "labels": ["Concept"], "properties": {"name": "Analytical Engine"}, "confidence": 0.9}
  ],
  "relationships": [{"type": "WROTE_ABOUT", "from": {"localId": "p1"}, "to": {"localId": "c1"}, "properties": {"year": 1843}}],
  "source": {"app": "big-brain-ios", "appVersion": "0.1.0"},
  "provenance": {"conversationId": "abc"}
}'
```

The response looks like `{"status":"COMMITTED","duplicate":false,"changed":true,"graphVersion":1,"stats":{…},"idMappings":[{"localId":"p1","id":"k_…"},…]}`.

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" "https://192.168.1.100:8443/api/v1/sync/pull?deviceId=3f1c9a2e-phone&since=0"
```

Payload rules: labels look like `^[A-Z][A-Za-z0-9_]*$` (not `Knowledge`, not `System*`). Relationship types look like `^[A-Z][A-Z0-9_]*$` (not `SYSTEM_*`). Property names look like `^[A-Za-z][A-Za-z0-9_]*$` and must not start with `bb_`. Property values are strings, numbers, booleans, or homogeneous lists of one of those; Relate rejects maps, nulls inside lists and mixed lists. Integer-valued numbers are stored as INTEGER. A relationship endpoint is exactly one of `{localId}` (this batch, or synchronised earlier by this device), `{key}` or `{id}` (a canonical id from a pull). Unknown request fields are stripped.

**Push-notification payload** (FCM `data`): `{ "event": "GRAPH_UPDATED", "brainId": "default", "graphVersion": "42" }`. Defined events: `GRAPH_UPDATED` (sent to the other devices after a committed change), plus `SYNC_COMPLETED`, `SYNC_FAILED` and `KNOWLEDGE_REQUESTED`, which `NotificationService` supports for future flows.

## Testing

```bash
pnpm test
```

86 tests (Vitest + `fastify.inject`). Firebase is mocked with a fake verifier and a fake FCM transport. Every database test uses a **real temporary Relate store**. Coverage:

- startup and health/readiness; auth with valid, invalid, expired and malformed tokens (401); access policy (403); token-infrastructure outage (503)
- device registration, ownership enforcement, push-token registration and rotation
- payload validation, batch idempotency, rejection of reused batch ids, graph-version progression, stable-key matching (never by name), conflict recording, relationship dedup, pull cursor and paging
- concurrent requests against an instrumented Relate connection (never more than one statement in flight); queue backpressure, error propagation, re-entrancy guard and drain
- notification dispatch after commit, failure without data loss, invalid-token removal
- persistence across restarts (child processes, since Relate allows one writer per process); in-process graceful shutdown
- the real entry point over native HTTPS with clean SIGTERM shutdown

Other checks:

```bash
pnpm typecheck
```

```bash
pnpm build
```

**End-to-end against a running server** (TLS verification stays on):

```bash
NODE_EXTRA_CA_CERTS=certs/rootCA.pem ID_TOKEN=$TOKEN ID_TOKEN_2=$OTHER_USER_TOKEN pnpm smoke https://192.168.1.100:8443
```

The smoke test covers health, readiness, 401s, registration, push, idempotent re-push, 409 on a reused batch id, status, pull, the cross-user 403 and deactivation. Add `--read-only` to only read status, for example after `docker compose restart` to confirm persistence.

**Manual validation with real devices** (needs your Firebase project and phones):
1. Install the CA on two phones (see above), sign in on both, and register each device with a push token.
2. Push a batch from phone A. Phone B should receive a `GRAPH_UPDATED` data message, then `GET /sync/pull?since=<its cursor>` returns the new nodes.
3. Run `docker compose restart`. `/api/v1/brain/status` should show the same `graphVersion` and counts.
4. Revoke phone B's FCM token (uninstall the app), push again, and check the logs for `Removed invalid push registration tokens`.

## Persistence and backups

- Relate stores a directory with a WAL plus Parquet shards (`/data/relate` in the volume). Auto-commit and committed transactions are fsync'd to the WAL before the call returns. Graceful shutdown also writes a checkpoint.
- **Back up a consistent copy** by stopping the service first (Relate keeps a single-writer lock file in the store):
  ```bash
  docker compose stop big-brain
  ```
  ```bash
  docker run --rm -v big-brain_relate-data:/data -v "$PWD":/backup debian:bookworm-slim tar czf /backup/relate-$(date +%F).tgz -C /data relate
  ```
  ```bash
  docker compose start big-brain
  ```
  To restore, extract the archive into the (empty) volume the same way, with `tar xzf`.
- `docker compose down` keeps the data. **`docker compose down -v` deletes the volume and all knowledge.**
- Only one process may open the store for writing. Do not point a dev server and the container at the same files.

## Known limitations

- **Single instance, in-memory queue.** No horizontal scaling. Queued, uncommitted work is lost on a crash; clients must retry (idempotent).
- **Whole graph in RAM** (a Relate design choice). Size the host accordingly.
- **Additive sync only.** No deletion propagation, edit propagation of existing values, or conflict resolution. Contradictions are recorded but stay `OPEN`; there is no API to resolve them yet.
- **Pull scans relationships.** Relate indexes relationship properties per type only, so the relationship part of a pull scans all knowledge relationships. That's fine at hackathon scale.
- **Pull returns current state, not history.** An entity changed in several versions appears once, with its latest version.
- **Membership is per instance.** One brain (`BRAIN_ID`) per server. Anyone passing the access policy who registers a device becomes a member.
- **FCM delivery is best-effort.** iOS background pushes are throttled, and nothing is retried.
- **No rate limiting** beyond queue backpressure and body/batch size limits.
- **Relate's Node SDK has no `Database.close()`** (1.4.0). The writer lock is released when the process exits; this was verified, including after `SIGKILL`.

## Deviations from the original brief

- **No explicit database close.** See the last known limitation. Shutdown drains the queue, checkpoints, and lets process exit release the lock.
- **Ownership and membership are checked inside the sync transaction**, after payload validation instead of before it. This saves a second queue round trip and makes the check atomic with the write.
- **Two extra internal entities:** `SystemLocalId` (device-local ↔ canonical id mappings, as the brief requires) and `SystemFactConflict` (recorded contradictions).
- **`SystemSyncBatch.status`** is `COMMITTED` or `FAILED`, plus a transient `PROCESSING` inside the transaction. Processing is synchronous, so there is no separate accepted/queued state. `FAILED` is recorded only for server-side (5xx) failures.
