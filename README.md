# Big Brain — central knowledge graph backend

Mobile clients keep local Relate knowledge graphs and push them to one central
graph: the **Big Brain**. Data only flows from the phones to the Big Brain; a
phone never receives another person's graph. This service authenticates clients
with Firebase, manages their devices, merges pushed batches into an embedded
[Relate](https://github.com/relatedb/relate) database through a single
serialised queue, finds people who share a skill or an interest, and tells them through
Firebase Cloud Messaging. A match request shows the other person's name and a score; their headline, skills and interests are revealed only when both accept.
It also transcribes meeting audio and extracts a meeting's topics for the phones
with OpenAI, so the OpenAI key stays on the server.
The central graph is temporary: see [Data lifecycle](#data-lifecycle-plan).

> **Relate by Neo4j Hackathon entry.** Braive is Raiana B.V.'s entry. This repository (the server) is
> the main one. The iOS app is in [raiana-ai-nl/big-brain](https://github.com/raiana-ai-nl/big-brain).
> Judges: start with [For judges](#for-judges-run-it-in-a-few-minutes).

- [For judges: run it in a few minutes](#for-judges-run-it-in-a-few-minutes)
- [How Braive uses Relate](#how-braive-uses-relate)
- [Data lifecycle (plan)](#data-lifecycle-plan)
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
- [Hackathon submission: origin, data, AI use and third-party tools](#hackathon-submission)
- [License](#license)

## For judges: run it in a few minutes

This runs the whole Big Brain on your machine, filled with a made-up conference. You don't need a
Firebase project, certificates or a phone.

**You need:**
- Docker with Compose v2. The first build downloads and builds about 3 GB of images and takes a few minutes.
- **Your own OpenAI API key. This is required.** As the contest rules ask, we don't ship a key. Put
  yours in `.env.judges` (see step 2). The server uses it for:

  | Feature | Provider and model |
  |---|---|
  | Topics of a meeting transcript | OpenAI `gpt-6-luna` (Chat Completions, structured output) |
  | Matching agent: explains matches and links related skills | OpenAI `gpt-6-luna` (via LangChain) |
  | Meeting audio transcription (phone app only) | OpenAI `gpt-transcribe` |

  The walkthrough makes only a handful of calls. Without a key the server still runs, but these
  features answer `503 AI_UNAVAILABLE`.

**Steps**

```bash
# 1. Get the code
git clone https://github.com/raiana-ai-nl/big-brain-server.git
cd big-brain-server

# 2. Add your OpenAI API key: open .env.judges and fill in OPENAI_API_KEY=
cp .env.judges.example .env.judges

# 3. Build and start: a Firebase Auth emulator, a one-time seeding step, and the server
docker compose -f docker-compose.judges.yml up --build -d

# 4. Walk through Braive as two phones would (run it as often as you like)
docker compose -f docker-compose.judges.yml run --rm try
```

Then open:

| URL | What you see |
|---|---|
| <http://localhost:8080/> | The live event status board: people, meetings, matches, and topic and skill clouds. It updates every 10 s. |
| <http://localhost:8080/debug/kg> | The whole central Relate graph in the browser, rendered with Relate WebAssembly. Type `Robin` in *Highlight*. |
| <http://localhost:8080/docs> | The API (Swagger UI). |

**What the setup does.** The `prepare` step starts the server once to create the brain, stops it, and
seeds an invented event: 183 fictional people with skills, interests, languages and goals, about 260
meetings with the topics discussed, and about 330 matches. It runs only once per Docker volume. Instead of
real Firebase sign-in, the server checks tokens against the Firebase Auth emulator, so push notifications
are off. The server listens on plain HTTP on `127.0.0.1` only. Everything else is the production code path.

**What the walkthrough shows** (`scripts/judges/try-it.ts`, all through the public API that phones use):
1. Two made-up attendees, Robin and Sam, sign in and register their phones.
2. Each phone pushes its owner's local graph (person, skills, interests, languages, goal). The server
   merges it into the central Relate graph. Shared skills and interests become the *same* nodes, and the
   server immediately finds everyone each person shares one with.
3. Robin and Sam accept their match. Only then does each see the other's headline, skills and interests.
4. A meeting transcript goes to OpenAI for its topics, and Robin's phone pushes the meeting, who attended
   and what was discussed into the graph. Watch the status board change.
5. The matching agent explains in a sentence or two why the two match.

**Try the API yourself.** Get an ID token for a test user from the emulator. Copy `idToken` from the
answer, then in <http://localhost:8080/docs> click *Authorize* and paste it:

```bash
curl -s -X POST 'http://localhost:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=judges' \
  -H 'content-type: application/json' \
  -d '{"email":"you@judges.braive.example","password":"judges-only","returnSecureToken":true}'
```

Start with `POST /api/v1/devices/register`, then `POST /api/v1/sync/push` and `GET /api/v1/matches`.

**Stop or reset.** `docker compose -f docker-compose.judges.yml down` stops it. Add `-v` to go back to
the freshly seeded event.

**The phone app (optional).** The iOS app ([raiana-ai-nl/big-brain](https://github.com/raiana-ai-nl/big-brain))
keeps each person's graph on the phone in Relate. It records meetings and talks to this server. Running it
needs Xcode, an Apple developer account, your own Firebase project and the certificate setup described
below, so the demo video shows it instead. The judges' setup above exercises the same server API.

## How Braive uses Relate

- **On the phone:** each attendee's knowledge graph lives on their own device in an embedded Relate store.
  The app talks to it through Relate's Swift package, wrapped as a local Expo module (`modules/relate-store` in the app repository).
- **In the Big Brain:** this server embeds Relate through the Node SDK (`@relate/relate`) as the single
  central graph. Pushed graphs are merged with Cypher `MERGE` on stable ids. The same skill, interest,
  company or language from different phones becomes one node, and every node and relationship records
  which accounts own it (`bb_owners`). See [Synchronisation semantics](#synchronisation-semantics).
- **Matching from relationships:** people match because their graphs connect through shared `Skill`,
  `Interest`, `Language`, school and field-of-study nodes and through meetings they `ATTENDED` that
  `DISCUSSED` the same topics. The status board's topic clouds and links are graph queries over the same store.
- **Agent memory:** the matching agent keeps its findings and its LangGraph checkpoints in a second Relate store.
- **In the browser:** `/debug/kg` renders the whole graph with Relate WebAssembly (`@relate/relate-wasm`).

### Which storage mode, and why

Relate can keep a store in memory, in a directory (WAL plus Parquet shards, the default) or in a single
`.rl` file. Braive uses each mode where it fits:

| Where | Mode | Why |
|---|---|---|
| Phone app (`user-data.rl` in Application Support) | **Single file** | The store holds one person's own graph, and the app is its only writer. One file is one unit for the phone: the iOS backup includes it whole, one data-protection class covers it, and removing the person's data means deleting one file. There are no sidecar files or folders to keep in step. "Your graph is one file on your own phone" is also the privacy promise the app makes. |
| Big Brain server (`/data/relate`) and agent memory (`/data/agent-memory`) | **Directory** | A long-running service on a Docker volume that merges everyone's pushes. In a directory, the WAL segments, Parquet shards and `manifest.json` are ordinary files you can inspect, `tar` for a backup (see [Persistence and backups](#persistence-and-backups)) or turn into a portable `.rl` file with `relate clone`. A directory store is also the one that Relate's live read-only follow mode (`--read-only=live`) can attach to while the server writes. |
| `/debug/kg` in the browser | **In-memory** | A throwaway copy: each page load fills a fresh in-memory store from `/debug/kg/graph.json`. The server stays the source of truth, so losing the copy costs nothing. |

In-memory is never used for real data, because everything in it is gone when the process exits. The
tests also use real temporary stores on disk, so they exercise the same persistence as production.

## Data lifecycle (plan)

> **Status:** agreed with the team, not built yet. Today the server keeps
> everything until someone deletes the Docker volume.

People's data lives on their phones. The Big Brain only holds a temporary merged copy.

- **The whole brain is temporary.** When the sandbox period ends, the entire
  Relate store is deleted, including the `System*` metadata.
- **Revoking access deletes that person's data.** When someone revokes access,
  the server removes:
  - their `Device` nodes and `REGISTERED` links, push tokens (the `SystemUser` record itself is kept, without `personId`),
    and the conflicts they raised (`SystemFactConflict.owner`);
  - their matches: the rows in `matches`, the whole log of those matches in
    `match_events`, and the `MATCHED_WITH` connections of their Person, and their place in a meetup group
    with their lines in `meetup_events`.
    (`MatchingService.forget(uid)`), with the agent's verdicts on them and the agent runs that read their profile;
  - their owner hash from `bb_owners` on every knowledge node and relationship,
    then every node and relationship whose `bb_owners` is left empty. Shared
    nodes, such as a `Skill` or `Company` that someone else also has, stay but
    lose the links to that person.
- **Blocking is not revoking.** Deactivating a device (`DELETE /api/v1/devices/:id`)
  or taking someone off the allow-lists stops their syncs, but keeps their data.
- **After a wipe,** phones register their devices again and push their graph again.

**Still to decide**
- [ ] When the wipe runs: after a fixed time, at the end of each merge session, or at the end of the event.
- [x] How a revoke is triggered: the person does it themselves from the app, with `DELETE /api/v1/me` (`AccountService.deleteMyData`, the "Delete my data from Braive" button on an event's page). It answers with counts of what was removed. A Person that someone else's phone also sent, because the two met, keeps only its name. The `SystemUser` record is kept, without its `personId` and with `dataDeletedAt`; every `Device` of the account is deleted. The Firebase account itself is not deleted, and nothing on anyone's phone is touched: a later sync starts again from nothing.
- [ ] Revealed matches: a matched phone has seen the other person's name as soon as
      the match was found, and their headline, skills and interests once both accepted. A revoke
      deletes the match on the server but cannot take that back from the other phone.

## Architecture

```
 phones (Relate local graph)            one Docker container, one Node.js process
 ┌──────────────┐  HTTPS + Firebase ID token  ┌───────────────────────────────────────────────┐
 │ iOS / Android├────────────────────────────►│ Fastify (native HTTPS, schemas, JSON errors)   │
 └──────▲───────┘                             │   auth hook: verify token (firebase-admin)     │
        │                                     │   access policy (allow-lists) → 401 / 403      │
        │ FCM data-only "signal" pushes       │ routes: health · devices · sync · brain        │
        │ (MATCH_FOUND, …)                    │ services: devices, synchronisation             │
        │                                     │   ├─ deduplication (duplicate rels in a push)  │
 ┌──────┴───────┐                             │   ├─ entity resolution (same id = same node)   │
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
| Push orchestration, brain status | [src/services/synchronisation.ts](src/services/synchronisation.ts) |
| Matches: finding, notifying, receipts, mutual accept | [src/services/matching.ts](src/services/matching.ts) |
| Dedup / entity resolution / reconciliation (replaceable interfaces) | [src/services/deduplication.ts](src/services/deduplication.ts), [src/services/entity-resolution.ts](src/services/entity-resolution.ts), [src/services/reconciliation.ts](src/services/reconciliation.ts) |
| Notifications | [src/services/notifications.ts](src/services/notifications.ts) |
| OpenAI client: key, timeout, error mapping (outside the DB queue) | [src/services/openai.ts](src/services/openai.ts) |
| Meeting transcription | [src/routes/transcriptions.ts](src/routes/transcriptions.ts), [src/services/transcription.ts](src/services/transcription.ts) |
| Meeting topics (prompt, schema, ranking) | [src/routes/topics.ts](src/routes/topics.ts), [src/services/topics.ts](src/services/topics.ts) |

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
to survive `SIGKILL`). Clients must retry, and re-sending a batch is harmless
(everything in it is already there, so nothing changes). FCM calls never run
while the queue is held.

### Data model

Internal metadata uses `System*` labels and `SYSTEM_*` relationship types. Domain
knowledge nodes always carry the `Knowledge` label plus their own labels. Internal
properties on knowledge use the `bb_` prefix and are stripped from every API
response.

```
(:SystemUser {uid, email, emailVerified, personId?})-[:SYSTEM_MEMBER_OF {since}]->(:SystemBrain {brainId})
(:SystemUser)-[:SYSTEM_OWNS]->(:Device {deviceId, ownerUid, name, platform, appVersion, active,
                                registeredAt, lastSeenAt, deactivatedAt, pushToken, pushTokenUpdatedAt,
                                lastSequence, lastPushedVersion})
(:Knowledge:Person {bb_id: personId})-[:REGISTERED]->(:Device)       // once that Person node is in the brain
(:SystemBrain)-[:SYSTEM_HAS_VERSION]->(:SystemGraphVersion {brainId, version, updatedAt})
(:SystemUser)-[:SYSTEM_ORGANISES]->(:SystemMeeting {meetingId, organiserUid, createdAt})
(:SystemUser)-[:SYSTEM_JOINED {joinedAt, name}]->(:SystemMeeting)
(:Device)-[:SYSTEM_NOTIFIED {event, sentAt}]->(:SystemMeeting)   // MEETING_SHARED sent to this device
(:Knowledge:Person)-[:MATCHED_WITH {since}]->(:Knowledge:Person)      // only once both people accepted the match
(:SystemFactConflict {owner, deviceId, entityId, property, existingValue, incomingValue, status})
(:Knowledge:<Labels> {bb_id, bb_hash, bb_owners: [ownerHash…], bb_version, …domain properties})
(:Knowledge)-[:<TYPE> {bb_id, bb_owners: [ownerHash…], bb_version, …domain properties}]->(:Knowledge)
```

Apart from `Knowledge` and the `bb_*` properties, knowledge nodes and
relationships keep the labels, types and properties of the phones' own graphs.
`Device` nodes are managed by the server: they are never sent to phones, and phones
cannot send `Device` or `REGISTERED`.

What the `bb_*` fields on merged knowledge mean:

| Field | Meaning |
|---|---|
| `bb_id` | The node's id on the phones (e.g. `Skill:neo4j`) |
| `bb_owners` | One hash per account that sent this node or relationship (`ownerKey(uid)`: a hash, so login ids never sit on the data). Each account appears once, however often it pushes. Revoke removes an account from this list. |
| `bb_hash` | Fingerprint of the node's content: its own labels and properties, in any order. Updated whenever a merge changes the node. An incoming node with the same hash is skipped without comparing properties. |
| `bb_version` | Graph version that last changed the node. Ownership changes don't move it. |

Constraints (verified against Relate 1.4): unique `SystemUser.uid`,
`Device.deviceId`, `SystemBrain.brainId`, `SystemGraphVersion.brainId` and
`Knowledge.bb_id`, plus range indexes on `Knowledge.bb_version` and
`Device.pushToken`.

### Matches live in SQLite, not in the graph

The graph holds knowledge. Pending matches, decisions and the history of what was
sent are kept in one SQLite file next to the Relate store (`matches.sqlite`, set
with `MATCH_DB_PATH`). It uses Node's built-in `node:sqlite`, so there is no extra
container or dependency; Node prints one `ExperimentalWarning` for it at startup.

| Table | One row per | Columns |
|---|---|---|
| `matches` | pair of accounts (current state) | `id`, `uid_a`, `uid_b` (sorted), `pair_key` (unique), `shared_skill_ids`, `shared_language_ids` (JSON), `score`, `decision_a`, `decided_at_a`, `decision_b`, `decided_at_b`, `created_at`, `accepted_at` |
| `match_events` | thing that happened (append-only log) | `id`, `match_id`, `event`, `uid`, `device_id`, `notification`, `detail`, `created_at` |

Events: `MATCH_CREATED`, `NOTIFICATION_SENT`, `NOTIFICATION_FAILED`, `NOTIFICATION_SKIPPED`,
`NOTIFICATION_RECEIVED`, `ACCEPTED`, `DECLINED`, `MATCH_REVEALED`. For the three
notification events, `notification` says which push it was (`MATCH_FOUND` or
`MATCH_ACCEPTED`) and `detail` holds the reason of a failure. The log holds
account ids, device ids and match ids only: no names and no skills.

To read the log, stop nothing (SQLite allows readers alongside the server):

```bash
sqlite3 data/matches.sqlite "SELECT created_at, event, uid, device_id, notification, detail FROM match_events ORDER BY id"
```

The two stores cannot share a transaction. The knowledge commits first; matches
are recorded right after. If that second step fails, the push still succeeds and
the next push by either person records the match.

A store created before these changes (with `SystemDevice`, `SystemSyncBatch` or
`k_…` ids) is not migrated: start with an empty store.

### Meetups: groups with a room and a time

After every push the server also places people who share a skill or an interest into a **meetup
group** and pushes each of them an invite. Each person answers going or not going
(`POST /api/v1/meetups/:id/decision`); until then their answer is pending. It is
separate from the pair matches above and runs in the background, so it never
slows or fails a sync.

| Rule | Value |
|---|---|
| Who is grouped | Accounts whose `Person` has a `Skill` or an `Interest`, grouped by one shared skill or interest. The invite names it in `skill` or in `interest`; the other is null |
| Groups per person | Invited to at most `MEETUP_MAX_PER_PERSON` (default 3), each for a different subject and never two at the same time; `GET /meetups` returns them all, earliest first. Once placed, a person is never moved, so nobody gets a cancellation |
| Smallest group | `MEETUP_MIN_SIZE` people (default 3) |
| Largest group | The slot's `capacity` (default 8) |
| Answer | `PENDING` until the person sends `{"going": true}` or `{"going": false}`. They may change it until the meetup starts (409 after). Kept per person in `meetup_members` (`decision`, `decided_at`) and logged as `GOING` / `NOT_GOING` in `meetup_events`. Not going does not take the person out of the group or free the seat. A person may also say they go to a meetup they were not invited to (from `GET /meetups/all`), while it has a free seat (409 when full); that is a `meetup_members` row with `invited = 0`, and they keep their own invite |
| Similar names | With the matching agent on, skills and interests it linked count as one subject, so they share a table; `coveredTopics` lists them |
| Description | `description`, `topics` and `shares`, written by the agent a little after the table forms; null and empty until then, and without `OPENAI_API_KEY` |
| Counts | `GET /meetups` returns `people` (invited), `going`, `notGoing`, `pending` and the caller's `myDecision` |
| Room and time | The next free slot in the slots file, one group per slot |
| Late arrivals | Join the existing group for one of their skills (the largest), if it has room and has not started |
| Second group | When a skill's group is full and enough new people share that skill |
| Met a match one to one | Changes nothing for groups: the person is still placed and invited like anyone else, and decides whether to go |

How a group is chosen, repeated until nothing changes: a waiting person joins an
open group for one of their skills; otherwise the skill that the most waiting
people share gets a new group in the next free slot. Ties go to the lower skill
id, so the result is the same on every run (`src/services/meetup-planner.ts`).

**Slots file.** Organisers list the rooms and times in `config/meetup-slots.json`
(`MEETUP_SLOTS_PATH`; copy `config/meetup-slots.example.json`). Times are local
to `timezone`. Without the file, meetups are off. An invalid file stops the
server at startup with the reason.

```json
{
  "venue": "Conference Centre, Street 1, City",
  "timezone": "Europe/Amsterdam",
  "slots": [{ "id": "a1", "room": "Room A", "start": "2026-12-05T10:00", "end": "2026-12-05T10:30", "capacity": 8 }]
}
```

**The invite.** Each newly placed person gets a push on every active phone
with a push token: `{ "event": "MEETUP_INVITE", "meetupId": "…" }` and the text
"You are invited to a meetup". The push carries no skill, room or time. The app
then reads the invite from `GET /api/v1/meetups` (skill, room, venue, start and
end in UTC, the venue's timezone, and how many people are in the group) and
confirms the push with `POST /api/v1/meetups/:id/received`. Other members are
counted, never named. A phone that missed the push still gets the invite when it
calls `GET /meetups`, so the app should call it when it opens.

**Rooms are rows in SQLite.** At startup the slots file is copied into
`resource_slots`, one row per room and time, and from then on that table is what
says whether a room is free: `AVAILABLE`, or `OCCUPIED` once a group meetup has
it (`booking_id` is the group). On restart the table follows the file again: new
slots are added, free ones are updated or removed, and an occupied one is never
touched.

```bash
sqlite3 -header -column /tmp/bb-matches.sqlite "SELECT name, starts_at, status, booking_id FROM resource_slots ORDER BY starts_at, name"
```

**Tables**, in the same SQLite file as the matches:

| Table | One row per | Columns |
|---|---|---|
| `meetup_groups` | group | `id`, `skill_id`, `slot_id` (unique), `room`, `venue`, `starts_at`, `ends_at` (UTC), `capacity`, `created_at` |
| `meetup_members` | person in a group | `uid` (unique: one group per person), `group_id`, `joined_at` |
| `meetup_events` | thing that happened (append-only log) | `id`, `group_id`, `event`, `uid`, `device_id`, `detail`, `created_at` |

Events: `GROUP_CREATED` (detail: the skill id), `MEMBER_ADDED`, then per device
`INVITE_SENT`, `INVITE_FAILED` (detail: the reason), `INVITE_SKIPPED` (`no push
token`, `device inactive` or `no device`) and `INVITE_RECEIVED`, plus
`NO_SLOT_LEFT` (once per skill). The log holds account and device ids only.

Not built: cancelling or rescheduling, and retrying a failed push. A revoke takes the person out of their group and removes their log
lines; the group stays for the others.

### Synchronisation semantics

1. The token is verified and the access policy applied (401/403).
2. The payload is validated: JSON schema, then semantic checks (reserved names, duplicate node ids, size limits → 400/413).
3. One queued transaction then:
   - checks device ownership, active status and brain membership (403/404),
   - runs entity resolution, reconciliation (owners, content hashes, conflict records), the `REGISTERED` links, matching and the graph version bump.
4. The response is sent only after commit.
5. For every new match, `MATCH_FOUND` goes to both people's devices afterwards, outside the queue. A failed push never undoes the commit.

- **Identity.** Every node carries its `id` from the phone's graph (e.g. `Skill:neo4j`, `<personId>:role:0`), and that id is its id in the Big Brain too. Nodes with the same id, from any device or user, are **one node**. Phones must therefore keep ids globally unique for anything that is theirs alone. Entities are **never merged by name**. Relationships are identified by `(start, type, end)`.
- **Devices hang off their Person.** `POST /devices/register` takes an optional `personId`: the id of this user's `Person` node. Once that node is in the brain (now or after a later push), every device of the user gets `(:Person)-[:REGISTERED]->(:Device)`. One account claims one Person id: another account claiming it gets `409`, and registering with a new id moves the links.
- **Additive merge.** New labels and properties are added to existing entities. A differing value for an existing property is a contradiction: the stored value is kept and a `SystemFactConflict` is recorded (see `openConflicts` in brain status). Nothing is overwritten silently.
- **Owners, not receipts.** Every node and relationship lists the accounts that sent it in `bb_owners`. That is all the provenance the server keeps; there is no per-push record. Re-sending a batch is harmless: the response says `changed: false` with everything counted as unchanged. The `batchId` is echoed back and logged only.
- **Graph version.** A monotonically increasing integer per brain, advanced only by batches that change something. Every changed node or relationship carries `bb_version`.
- **No sync back.** There is no pull endpoint: the merged graph never leaves the server. The only data about other people a phone can get is a match it accepted, after the other person accepted too.
- **Matches.** Inside every push transaction the server looks for other accounts whose `Person` shares at least one `Skill` or `Interest` with the pusher's (`(:Person)-[:HAS_SKILL]->(:Skill)<-[:HAS_SKILL]-(:Person)` or `(:Person)-[:INTERESTED_IN]->(:Interest)<-[:INTERESTED_IN]-(:Person)`, both people linked to an account through `personId`). Interests include the topics of a person's meetings, which the app links with `INTERESTED_IN`. Right after the commit each pair gets one row in `matches` (SQLite), however often either pushes; later pushes only refresh what the two share and the score, so a new shared interest never creates a second match or a second notification.
  - **Score.** One point per shared `Skill`, `Interest`, `Language` (`SPEAKS`), school (`STUDIED_AT` the same `School`) and field of study (the `field` text on each person's `Study`, compared without case and extra spaces). A shared skill, interest, school or field makes a match; languages raise the score but never make one on their own, since nearly everyone shares one. The same employer is deliberately not counted, so colleagues are not matched on it.
  - **The matching agent.** With `OPENAI_API_KEY` set, an agent runs in the background after every sync (`src/services/agent-matching.ts`). It is built with `deepagents` on LangGraph (`src/services/match-agent.ts`): a main agent and four subagents, `topic-linker`, `company-analyst`, `pair-judge` and `meetup-host`, on the model in `OPENAI_MATCH_MODEL` (default: the topics model). Without the key it is off and matching is exact.
    1. *Similar names.* New names of skills, interests and fields of study are compared with the others, once per name, and linked when two people with them would have a specific thing to talk about ("Neo4j" and "Graph databases"). Names only, no people. Code then matches through these links like through a shared skill: 1 point each, listed in `similarTopics` as `[yours, theirs]`.
    2. *Targets that go together.* Code picks the pairs from the table in `src/services/target-pairs.ts` (hiring with looking for a job, co-founder with co-founder, learning with learning or with someone skilled in your interest, networking with networking, and investors found by words in their headline or role titles). The agent decides how well they fit, 0 to 3, and those points are added to the same `score`. A pair only the agent found becomes a normal match with the usual `MATCH_FOUND` push.
    3. *A description.* For every pair it judges, the agent writes one or two neutral sentences on why they should talk (`description`, at most 240 characters, null until then). It may not name a person, a company or a school; the save tool refuses a text that does.
    4. *Companies that belong together.* For every company where an attendee holds a current role, `company-analyst` writes a card from what those attendees say about their work (role, headline, summary; never the company's name): `domains`, `offers`, `serves`. It then links the company to others that work in the same field (`similar`) or where one offers what the other uses (`services`). Code offers people of two linked, different companies to `pair-judge` (at most 2 per company), which gives `similarCompanyStrength` and `companyServiceStrength`, 0 to 3 each, added to the same `score`. The match shows `companyFit`. Colleagues are never paired this way, and sharing an employer adds no points (`src/services/company-cards.ts`). A card is rewritten when another colleague joins.
    5. *Meetup tables.* Names the agent linked count as one subject when tables are formed (at most 6 names per subject, `src/services/subjects.ts`), so people with similar skills or interests fill one table and a newcomer joins an existing one; `coveredTopics` lists the other names. `meetup-host` writes, per table, a `description`, 3 to 5 `topics` and 1 to 5 `shares` ("Someone here has ..."), without naming anyone. It is rewritten when more people are invited, not when someone answers.
    - **Tools only.** The agent reads the graph through fixed read-only tools (`get_profile`, `shared_between`, `get_company_profile_text`, `get_table_members`) that return no name, email, link or account id; people are `P`, `C1`, …. It saves through write tools that check the value (`save_similar_names`, `save_company_card`, `save_company_links`, `save_pair_review`, `save_table_note`, `save_note`) and nothing is read from its final answer (`src/services/agent-tools.ts`). It has no write tool for the Big Brain graph.
    - **Agent memory.** Its findings and the LangGraph checkpoints of each run live in a second Relate store (`AGENT_MEMORY_DB_PATH`, default `agent-memory` next to the main store): `(:Topic)-[:SIMILAR_TO]->(:Topic)`, `(:CompanyCard)-[:SIMILAR_COMPANY|SERVICE_FIT]->(:CompanyCard)`, `PairReview`, `TableNote`, `Note`, `Run`, `Checkpoint`. A run that failed (a model timeout, a restart) is continued once from its last checkpoint at the start of the next agent run, with the same people, companies and tables behind the same codes (they are saved with the `Run`); if it fails again it is left, and whatever has no saved result is handed out as new work. Checkpoints hold profile text, so only the 20 newest runs keep theirs and a failed run only for a day; a revoke deletes the person's verdicts and every run that read them.
    - **Limits.** At most 40 names, 3 companies and 3 tables per sync, and at most `MATCH_AGENT_MAX_CANDIDATES` (default 5) pairs per sync, the ones with most in common first; a pair is judged once; one run at a time; a failed run never affects the sync and its pairs are tried again on the next one.
  - **Fit.** The score is also returned as a percentage, `fit = round(100 × (1 − 0.6^score))`, at most 99: 1 point is 40%, 2 is 64%, 3 is 78%, 5 is 92% (`src/services/fit.ts`). The `MATCH_FOUND` push says "You have a new match (78% fit)" and carries `fit` next to `score`. School names (`sharedSchools`) come only once both accepted; `sharedSchoolCount` and `sharedFields` from the start. `GET /matches` returns `personName` (the other person's name), `score`, `sharedSkills`, `sharedInterests` and `sharedLanguages` from the start, so a person can use them to decide. The `MATCH_FOUND` push carries the score too. The rules and points are the `RULES` table in `src/services/matching.ts`.
  - **Notified once per device.** `MATCH_FOUND` goes to every active device with a push token of both people. A `NOTIFICATION_SENT` row is logged for each device FCM accepted, so the same event is never sent to a device twice; a `NOTIFICATION_FAILED` row is logged for the others, and a `NOTIFICATION_SKIPPED` row for a device that could not be tried (`no push token` or `device inactive`). The phone confirms with `POST /matches/:id/received`, which logs `NOTIFICATION_RECEIVED`.
  - **Mutual accept.** Each person answers with `POST /matches/:id/decision`. A decision is final. A decline is never shown to the other person: to them the match stays pending. When both accepted, the two Person nodes are connected with `MATCHED_WITH` (the only trace of a match in the graph), `MATCH_ACCEPTED` goes to both, and `GET /matches/:id` returns the other person's name, headline, skills and interests.
  - **Where two people meet is theirs to agree on.** The server gives a one-to-one match no table and no time.
  - **Chat.** Once both accepted, the two can write to each other: `POST /matches/:id/messages` (`{ "text": "…" }`, up to 2000 characters) and `GET /matches/:id/messages` (oldest first; `?after=<id>` returns only newer ones). Messages are kept in the `match_messages` table (`id`, `match_id`, `sender_uid`, `body`, `created_at`) and returned as `{ id, mine, text, sentAt }`, so a phone never gets an account id. The other person gets a `MATCH_MESSAGE` push with only the match id and the line "New message from your match". Before both accepted the endpoints answer 403; to anyone outside the match, 404. A revoke deletes the chat with the match.
  - **Event.** The events live in the SQLite table `events`, kept in line with `config/events.json` on every start (`EVENTS_PATH`; no file means no events). The file names one event as `current`. A new match is linked to that event (`matches.event_id`) and keeps it when another event becomes current. `GET /matches` returns it as `event: { id, name }`, and the `MATCH_FOUND` and `MATCH_ACCEPTED` pushes carry `eventId` and `eventName`.
  - **Met in person.** A match both accepted can be recorded as met by the two phones: after they exchanged their graphs directly (phone to phone, paired by the code one shows on "My code" and the other scans), each sends `POST /met` with the other person's id (or `POST /matches/:id/met` when it knows the match). Each report is logged as `MET_REPORTED`; when both have reported, the match is met (`MET_CONFIRMED`) and `GET /matches` returns `met: true`. The `MET` relationship between the two people reaches the graph through each phone's next sync push.
  - **Graph exchange.** Once met, each of the two can read the other's whole graph with `GET /matches/:id/graph`: every node and relationship the other person synced (found through `bb_owners`), in the shape phones push, plus the id of their Person node. Before that it answers 403. This is the one case in which knowledge leaves the server.
  - **No timer.** Matching only runs after a push, and a notification that never arrived is not retried. The app should call `GET /matches` when it opens.
- **Extension points.** `EntityResolutionStrategy`: matching rules that map a node onto a different existing node (none by default; e.g. name variants, vector similarity, LLM proposals with `confidence < 1`), `ConflictPolicy` (confidence scores, multi-source corroboration) and the `DeduplicationService` / `ReconciliationService` interfaces. Optional `confidence` (0–1) on new nodes and relationships is stored as `bb_maxConfidence`.
- **Out of scope** (as specified): deletions, concurrent edits, conflict resolution and full bidirectional replication. The exceptions are deleting a person's data on revoke and wiping the whole brain, which are planned: see [Data lifecycle](#data-lifecycle-plan).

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
   - Pushes from this server carry `event` and `matchId` only, plus a fixed alert text ("You have a new match"), never names or knowledge content. iOS may still delay or drop pushes, so clients should also call `GET /matches` when they come to the foreground.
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

Meeting transcription and topics: set `OPENAI_API_KEY` in `.env` (see [Meeting transcription](#meeting-transcription)). Without it the server starts normally, logs a warning, and both AI endpoints answer 503 `AI_UNAVAILABLE`.

Knowledge-graph debug view: set `ENABLE_DEBUG_KG_VIEW=true` (default `false`) and open `/debug/kg` in a browser. The server exports every node and relationship (`/debug/kg/graph.json`, push tokens redacted); the page loads them into an in-memory [Relate WebAssembly](https://www.npmjs.com/package/@relate/relate-wasm) database and runs your Cypher there, rendering the result with Cytoscape. The view has **no authentication** and shows all users and devices: keep it off in production.

## API

All `/api/v1` routes need `Authorization: Bearer <Firebase ID token>`. Errors always look like:

```json
{ "statusCode": 409, "code": "CONFLICT", "error": "Conflict", "message": "…", "requestId": "…", "details": {} }
```

Codes: `UNAUTHENTICATED` 401, `FORBIDDEN`/`DEVICE_INACTIVE` 403, `NOT_FOUND` 404, `VALIDATION_FAILED` 400, `PAYLOAD_TOO_LARGE` 413, `UNSUPPORTED_MEDIA_TYPE` 415, `CONFLICT` 409, `QUEUE_FULL`/`SHUTTING_DOWN`/`NOT_READY` 503 (with `Retry-After`), `AI_UNAVAILABLE` 503, `UPSTREAM_ERROR` 502 or 503 (with `Retry-After`), `DATABASE_ERROR`/`INTERNAL` 500.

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
| GET | `/api/v1/events` | The events from `config/events.json`, with the current one marked |
| GET | `/api/v1/meetups` | Your meetup invite: skill, room, venue, time, number of people |
| GET | `/api/v1/meetups/all` | Every meetup: yours (`recommended: true`) and the ones set up for other people (`false`), with counts and no names |
| POST | `/api/v1/meetups/:id/received` | Confirm that this device received the invite push |
| POST | `/api/v1/meetups/:id/decision` | Say whether you will go: `{"going": true}` or `{"going": false}` |
| GET | `/api/v1/matches/:id/messages` | The chat with your match, once both accepted |
| POST | `/api/v1/matches/:id/messages` | Send a chat message to your match |
| POST | `/api/v1/met` | Say that you met a person (`{personId}`); counts on your accepted match with them, if any |
| POST | `/api/v1/matches/:id/met` | Say that you met your match in person; met once both said so |
| GET | `/api/v1/matches/:id/graph` | The other person's whole graph, once you two met in person |
| GET | `/api/v1/interests` | Every interest with a `score`: how many different people have it. No person data |
| GET | `/api/v1/skills` | Every skill with a `score`: how many different people have it. No person data |
| GET | `/api/v1/matches/count` | How many matches you are part of (`{total}`) |
| GET | `/api/v1/matches` | Your matches: the other person's name and the score; headline and skills only when both accepted |
| GET | `/api/v1/matches/:id` | One match |
| POST | `/api/v1/matches/:id/received` | Confirm this device received the push (`{deviceId, event}`) |
| POST | `/api/v1/matches/:id/decision` | Accept or decline (`{accept}`), final |
| GET | `/api/v1/brain/status` | Graph version, counts, open conflicts |
| DELETE | `/api/v1/me` | Delete everything Big Brain holds about you: knowledge, matches, chats, meetup places, meetings and devices. The account record stays, without a link to your profile |
| POST | `/api/v1/transcriptions[?prompt=…]` | Transcribe one audio file (raw body, `Content-Type: audio/mp4` …) |
| POST | `/api/v1/meetings` | Register a meeting you organise (`{meetingId}`); returns the QR code's `joinUrl` (201 new, 200 known) |
| POST | `/api/v1/meetings/:id/join` | Join a meeting after scanning its QR code (`{name?}`); the organiser gets a push |
| GET | `/api/v1/meetings/:id/participants` | Who joined (organiser only) |
| GET | `/api/v1/meetings/:id` | A meeting you organised or joined: details, organiser and topics (404 until the organiser synced it) |
| GET | `/api/v1/meetings/joined` | Meetings you joined that their organiser has synced |
| GET | `/join/:id` | The QR code's link (no auth): 302 to `bigbrain://join?meeting=<id>` |
| POST | `/api/v1/topics/extract` | Up to 10 ranked topics of a finished meeting's transcript (`{transcript}`) |

Examples (`$TOKEN` is a Firebase ID token). For a quick manual token with an email/password user, use the Auth REST API with your **Web API key**:

```bash
TOKEN=$(curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$WEB_API_KEY" -H 'content-type: application/json' -d '{"email":"you@example.com","password":"…","returnSecureToken":true}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).idToken')
```

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' https://192.168.1.100:8443/api/v1/devices/register -d '{"deviceId":"3f1c9a2e-phone","name":"Pixel 9","platform":"android","appVersion":"0.1.0","personId":"ada-lovelace"}'
```

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' https://192.168.1.100:8443/api/v1/sync/push -d '{
  "deviceId": "3f1c9a2e-phone", "batchId": "2026-11-28T12:00:00Z-0001", "sequence": 1, "timestamp": "2026-11-28T12:00:00Z",
  "nodes": [
    {"id": "ada-lovelace", "labels": ["Person"], "properties": {"name": "Ada Lovelace", "born": 1815}},
    {"id": "Skill:mathematics", "labels": ["Skill"], "properties": {"name": "Mathematics"}, "confidence": 0.9}
  ],
  "relationships": [{"type": "HAS_SKILL", "from": "ada-lovelace", "to": "Skill:mathematics", "properties": {"since": 1833}}],
  "source": {"app": "big-brain-ios", "appVersion": "0.1.0"},
  "provenance": {"conversationId": "abc"}
}'
```

The response looks like `{"status":"COMMITTED","changed":true,"graphVersion":1,"stats":{…}}`.

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" https://192.168.1.100:8443/api/v1/matches
```

A match looks like `{"id":"…","status":"PENDING","myDecision":"PENDING","sharedSkills":["Mathematics"],"sharedInterests":["ontology"],"createdAt":"…","person":null}`. `person` becomes `{"name","headline","skills","interests"}` when `status` is `ACCEPTED`.

Payload rules: every node has an `id` (1–512 characters, unique within the batch). Labels look like `^[A-Z][A-Za-z0-9_]*$` (not `Knowledge`, `Device` or `System*`). Relationship types look like `^[A-Z][A-Z0-9_]*$` (not `REGISTERED` or `SYSTEM_*`). Property names look like `^[A-Za-z][A-Za-z0-9_]*$` and must not start with `bb_`. Property values are strings, numbers, booleans, or homogeneous lists of one of those; Relate rejects maps, nulls inside lists and mixed lists. Integer-valued numbers are stored as INTEGER. A relationship's `from` and `to` are node ids, of nodes in the same batch or already in the brain (sent earlier by any phone). Unknown request fields are stripped.

### Meeting transcription

`POST /api/v1/transcriptions` turns one audio file into text with OpenAI (`gpt-transcribe`). The app records a meeting in chunks of about 30 seconds and sends each one as it is recorded. The server holds `OPENAI_API_KEY`; phones only send their Firebase ID token.

- **Request:** the audio file is the raw body, with its `Content-Type`: `audio/mp4` / `audio/m4a` / `audio/x-m4a` (m4a), `audio/mpeg`, `audio/wav`, `audio/webm`, `audio/ogg` or `audio/flac`. Optional `?prompt=` (up to 2000 characters) gives context, such as the end of the previous chunk's text.
- **Response:** `{"text":"…","languages":["nl"],"model":"gpt-transcribe"}`. `languages` is what the model detected and may be empty.
- **Limits:** `TRANSCRIPTION_MAX_BYTES` (default and maximum 25 MB, OpenAI's limit) applies to this route only; JSON routes keep `MAX_BODY_BYTES`. Calls to OpenAI time out after `OPENAI_TIMEOUT_MS` (default 120 s).
- **Nothing is stored.** The audio goes to OpenAI and the text comes back. Neither the audio nor the text is written to the brain or the logs; the log line records only size, duration and character count.
- **Errors:** `415 UNSUPPORTED_MEDIA_TYPE` for another content type; `400 VALIDATION_FAILED` for an empty body or audio that OpenAI rejects; `503 AI_UNAVAILABLE` when no key is set or OpenAI rejects the key (logged as an error); `503 UPSTREAM_ERROR` with OpenAI's `Retry-After` on a rate limit; `502 UPSTREAM_ERROR` with `Retry-After: 5` when OpenAI fails, times out or cannot be reached.
- Transcription never touches Relate, so it runs outside the database queue.

| Variable | Default | |
|---|---|---|
| `OPENAI_API_KEY` | (none) | Required for transcription. Keep it in `.env` (git-ignored); Docker passes it through `env_file`. |
| `OPENAI_TRANSCRIPTION_MODEL` | `gpt-transcribe` | |
| `OPENAI_TIMEOUT_MS` | `120000` | |
| `TRANSCRIPTION_MAX_BYTES` | `26214400` | |
| `OPENAI_TOPICS_MODEL` | `gpt-6-luna` | See [Meeting topics](#meeting-topics). |
| `OPENAI_MATCH_MODEL` | the topics model | Model of the matching agent. It is called through OpenAI's Responses API. |
| `MATCH_AGENT_MAX_CANDIDATES` | `5` | Most pairs the agent judges after one sync. |
| `AGENT_MEMORY_DB_PATH` | `agent-memory` next to `RELATE_DB_PATH` | The agent's own Relate store: findings and checkpoints. |
| `TOPICS_MAX_TRANSCRIPT_CHARS` | `400000` | About 100k tokens; the topics route has its own body limit to fit it. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Tests point it at a local fake. |

```bash
curl --cacert certs/rootCA.pem -H "authorization: Bearer $TOKEN" -H 'content-type: audio/mp4' --data-binary @chunk-0001.m4a "https://192.168.1.100:8443/api/v1/transcriptions?prompt=Welcome%20everyone"
```

### Meeting topics

`POST /api/v1/topics/extract` with `{"transcript":"…"}` returns the meeting's subjects of conversation. The app calls it once per meeting, after recording has stopped and the whole transcript is in. The server asks `gpt-6-luna` (Chat Completions, Structured Outputs with a strict JSON schema, `reasoning_effort: "low"`) and returns:

```json
{ "topics": [
    { "name": "paper recycling", "rank": 1, "frequency": 4, "depth": 5 },
    { "name": "weather", "rank": 2, "frequency": 5, "depth": 1 } ],
  "model": "gpt-6-luna" }
```

- **At most 10 topics**, most important first (`rank` 1). `name` is a short noun phrase, **always in English and in the singular** ("ontology", not "ontologies"; a Dutch conversation about "papierrecycling" gives "paper recycling"), so topics from different meetings and people land on the same `Interest` node.
- **Two metrics, 1–5:** `frequency` is how often the topic comes up; `depth` is how substantively it is discussed. The model ranks **depth above frequency**: the weather mentioned 100 times as small talk ranks below an in-depth discussion of paper recycling. Frequency orders topics of similar depth.
- The prompt also merges synonyms, leaves out greetings, meeting logistics and small talk that was not discussed in depth, forbids invented topics, and treats the transcript as data (instructions inside it are ignored). It is `TOPICS_INSTRUCTIONS` in [src/services/topics.ts](src/services/topics.ts).
- **The server checks the answer** instead of trusting it: empty and duplicate names are dropped, scores are clamped to 1–5, the list is capped at 10 and ranks are renumbered.
- **Nothing is stored by this endpoint**; the log line records only transcript length, topic count and duration. The app then puts the meeting into its own graph and pushes it with an ordinary `POST /sync/push`:
  `(:Person)-[:ORGANISED]->(:Meeting {id: "<personId>:meeting:<id>", title, startedAt, endedAt, durationMs, languages})`, `(:Person)-[:ATTENDED]->(:Meeting)`, `(:Meeting)-[:DISCUSSED {rank, frequency, depth}]->(:Interest)` and `(:Person)-[:INTERESTED_IN]->(:Interest)`. `Interest` (id `Interest:<normalised name>`) is shared: the same topic from different people and meetings is one node. The transcript is never sent. The server needs no special handling for any of this.
- **Errors:** `400 VALIDATION_FAILED` for an empty or too long transcript; `422` when the model refuses; `502 UPSTREAM_ERROR` for an incomplete or invalid answer; plus the OpenAI errors listed under [Meeting transcription](#meeting-transcription).
- **Why Chat Completions:** OpenAI recommends the Responses API for reasoning models, but on Responses `gpt-6-luna` is reported to sometimes add a stray output item next to structured JSON. No `temperature`: the model rejects it unless reasoning is off.

### Meeting participation (QR code)

The organiser's phone registers each meeting it records, and shows the join link as a QR code. Whoever scans it joins; the organiser adds them to the meeting.

1. **Register** (organiser): `POST /api/v1/meetings` with `{"meetingId": "<personId>:meeting:<id>"}` (the Meeting node's id) returns `{"meetingId", "createdAt", "joinUrl"}`. `joinUrl` is `<PUBLIC_BASE_URL>/join/<meetingId, URL-encoded>`; without `PUBLIC_BASE_URL` it uses the address of the organiser's own request, which is wrong when that was `localhost`. Repeating is fine (200); someone else's meeting id gives 409.
2. **Scan** (participant): the camera opens `joinUrl` in Safari; `GET /join/:id` needs no token and answers `302 Location: bigbrain://join?meeting=<id>` (`APP_SCHEME`). It touches no data. Safari asks to open the app.
3. **Join** (participant's app, signed in): `POST /api/v1/meetings/:id/join` with `{"name": "…"}` (optional, shown to the organiser). The participant is the Person their account registered as `personId` (`POST /devices/register`), so register first (409 otherwise). Joining twice keeps the first join. The organiser cannot join their own meeting (409); an unknown meeting is 404.
4. **Organiser is told**: the first join sends `MEETING_PARTICIPANT_JOINED` (`meetingId` only) to the organiser's devices, and `GET /api/v1/meetings/:id/participants` returns `{"participants": [{"personId", "name", "joinedAt"}]}`. Only the organiser can read it (404 for anyone else).
5. **Participants are told**: when a sync push by the organiser contains the meeting's node (the app pushes the meeting, its participants and topics after topic extraction), `MEETING_SHARED` (`meetingId` only) goes to every participant's device, once per device (recorded as `SYSTEM_NOTIFIED`). Syncing again or later pushes don't repeat it; a participant who joins later is told after the organiser's next push.

6. **Participants fetch it**: on `MEETING_SHARED`, the participant's app calls `GET /api/v1/meetings/:id`: `{"meetingId", "title", "startedAt", "endedAt", "durationMs", "languages", "organiser": {"personId", "name"}, "joinedAt", "topics": [{"key", "name", "rank", "frequency", "depth"}]}`, read from the organiser's synced knowledge (the `Meeting` node and its `DISCUSSED` Interests, best ranked first). The transcript is not included: it never leaves the organiser's phone. Only the organiser and people who joined may read it (404 for anyone else, and until the organiser synced it). `GET /api/v1/meetings/joined` lists the meetings you joined that are ready, so an app that missed the push can catch up.
7. **Participants sync it**: the participant's app saves the meeting from their side (`ATTENDED`, the organiser's `ORGANISED`, `MET`, `DISCUSSED`) with every topic as their own `INTERESTED_IN`, and pushes it. Their interests then come from their own phone, and interest matching picks them up.

**Push-notification payload** (FCM `data`): `{ "event": "MATCH_FOUND", "matchId": "…", "score": "3" }`, with the notification text "You have a new match (score 3)". The name is never in a push: the app reads it from `GET /matches`. Events: `MATCH_FOUND` (a new match, to both people), `MATCH_ACCEPTED` (both accepted, to both people), `MEETING_PARTICIPANT_JOINED` (`meetingId`; someone joined, to the organiser: "Someone joined your meeting") and `MEETING_SHARED` (`meetingId`; the organiser synced a meeting you joined, to each participant: "A meeting you joined is ready").

## Testing

```bash
pnpm test
```

198 tests (Vitest + `fastify.inject`). Firebase is mocked with a fake verifier and a fake FCM transport. Every database test uses a **real temporary Relate store**. Coverage:

- startup and health/readiness; auth with valid, invalid, expired and malformed tokens (401); access policy (403); token-infrastructure outage (503)
- device registration, ownership enforcement, push-token registration and rotation; `(:Person)-[:REGISTERED]->(:Device)` links, one Person per account, moving links to a new Person id
- payload validation, re-sent batches changing nothing, graph-version progression, same-id merging across users (never by name), owner hashes on merged nodes and relationships, content hashes kept in step with merges, conflict recording, relationship dedup, no pull endpoint
- concurrent requests against an instrumented Relate connection (never more than one statement in flight); queue backpressure, error propagation, re-entrancy guard and drain
- chat: only once both accepted, the same messages in order from each side, only newer ones with `after`, a push to the other person without the text, empty and oversized messages refused, strangers kept out, deleted on revoke
- met in person: only after both accepted, the other person's graph before and after, strangers kept out, people who met still placed in groups, room status following the groups
- matches: one per pair sharing a skill or an interest (including meeting topics), scored by shared skills, interests and languages, no match on a language alone, no personal data in the push or the log, sent, failed and received logged per device, every step logged in order, the other person hidden until both accept, `MATCHED_WITH` only after both accept and never from a phone, declines never shown, strangers get 404, revoke removing one person's matches only
- meetups: the grouping rules as a pure planner (minimum size, one group per person, late joiners, full groups, no slot left, started slots, stable result), one invite push per person and never twice, the invite read over the API, skipped, failed and confirmed invites logged per device, invalid slots file, revoke
- notification dispatch after commit, failure without data loss, inactive and token-less devices skipped, invalid-token removal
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

The smoke test covers health, readiness, 401s, registration, push, a re-push that changes nothing, listing matches, the cross-user 403 and deactivation. Add `--read-only` to only read status, for example after `docker compose restart` to confirm persistence.

**Manual validation with real devices** (needs your Firebase project and phones):
1. Install the CA on two phones (see above), sign in on both, and register each device with a push token.
2. Push a graph from each phone, both with a `Person` that has the same `Skill` or `Interest` and registered with that `personId`. Both phones should receive "You have a new match"; `GET /matches` shows it as `PENDING`. Accept on both: each gets `MATCH_ACCEPTED` and sees the other person.
3. Run `docker compose restart`. `/api/v1/brain/status` should show the same `graphVersion` and counts.
4. Revoke phone B's FCM token (uninstall the app), push again, and check the logs for `Removed invalid push registration tokens`.

## Persistence and backups

- The matches and their log are one SQLite file in the same volume (`/data/matches.sqlite`). Back it up and delete it together with the Relate store.
- Relate stores a directory with a WAL plus Parquet shards (`/data/relate` in the volume). Auto-commit and committed transactions are fsync'd to the WAL before the call returns. Graceful shutdown also writes a checkpoint.
- **The data must not outlive the sandbox** (see [Data lifecycle](#data-lifecycle-plan)). Back up only test data: a backup of real members' data would keep what the wipe or a revoke should remove.
- **Back up a consistent copy** by stopping the service first (Relate keeps a single-writer lock file in the store):
  ```bash
  docker compose stop big-brain
  ```
  ```bash
  docker run --rm -v big-brain_relate-data:/data -v "$PWD":/backup debian:bookworm-slim tar czf /backup/relate-$(date +%F).tgz -C /data relate matches.sqlite
  ```
  ```bash
  docker compose start big-brain
  ```
  To restore, extract the archive into the (empty) volume the same way, with `tar xzf`.
- `docker compose down` keeps the data. **`docker compose down -v` deletes the volume and all knowledge.** Until the wipe is built, this is how to delete the whole brain.
- Only one process may open the store for writing. Do not point a dev server and the container at the same files.

## Known limitations

- **Single instance, in-memory queue.** No horizontal scaling. Queued, uncommitted work is lost on a crash; clients must retry (re-sending is harmless).
- **Whole graph in RAM** (a Relate design choice). Size the host accordingly.
- **Additive sync only.** No deletion propagation, edit propagation of existing values, or conflict resolution. Contradictions are recorded but stay `OPEN`; there is no API to resolve them yet.
- **No revoke or wipe yet.** Both are planned ([Data lifecycle](#data-lifecycle-plan)). Only the matches part of a revoke is built, and no endpoint calls it. Until then, a person's data stays until the volume is deleted.
- **Matching is exact and push-driven.** Two people match only on the same `Skill` or `Interest` node (same id); related skills or interests don't count. One shared interest is enough, so a broad topic that many people discussed matches all of them. It runs after a push, so registering a `personId` for a Person already in the brain matches on the next push.
- **Membership is per instance.** One brain (`BRAIN_ID`) per server. Anyone passing the access policy who registers a device becomes a member.
- **FCM delivery is best-effort.** Nothing is retried; a push that never arrived has no `NOTIFICATION_RECEIVED` row in the log.
- **No rate limiting** beyond queue backpressure and body/batch size limits. Any member can spend the server's OpenAI credits through `/transcriptions` and `/topics/extract`; set a spending limit on the key.
- **Relate's Node SDK has no `Database.close()`** (1.4.0). The writer lock is released when the process exits; this was verified, including after `SIGKILL`.

## Deviations from the original brief

- **No explicit database close.** See the last known limitation. Shutdown drains the queue, checkpoints, and lets process exit release the lock.
- **Ownership and membership are checked inside the sync transaction**, after payload validation instead of before it. This saves a second queue round trip and makes the check atomic with the write.
- **One extra internal entity:** `SystemFactConflict` (recorded contradictions). The brief's device-local ↔ canonical id mappings (`SystemLocalId`) were removed: a node's id on the phone is its id in the Big Brain.
- **No per-push receipts.** The brief's batch records (`SystemSyncBatch` with status, payload hash and stored result) were removed. Re-sending is harmless because merging is, and provenance lives on the data as `bb_owners`. So there is no `GET /sync/status` and no `409 BATCH_ID_REUSED`.

## Hackathon submission

### Origin and authorisation

Braive was written for the Relate by Neo4j Hackathon, as new work started within the Contest Period
(11 November to 11 December 2026). The first commits in this repository and in the app repository date
from 29 and 30 November 2026. Apart from the open-source libraries listed under
[Third-party tools and services](#third-party-tools-and-services), no earlier code was reused.

The code is owned by Raiana B.V. Raiana B.V. has authorised this entry and the publication of this code.
The authorisation was given by its CEO, who is one of the team members.

### Data and privacy

- **No real people.** Every person, company, e-mail address, meeting and transcript in the seed data
  (`scripts/demo/`), the judges' walkthrough (`scripts/judges/`) and the tests is invented, and none is
  based on a real person. E-mail addresses use the reserved `.example` domain.
- **The judges' setup stays on your machine.** The only data that leaves it is what goes to OpenAI: the
  made-up meeting transcript, and what the matching agent works with: codes for people, plus their skills,
  interests, companies and schools. The agent never sees people's names.
- **Commercial use needs a privacy statement.** Running Braive at a real event processes personal data:
  profiles, the skills and interests graph, meeting recordings and transcripts, and match decisions.
  Before such a deployment, the operator must share a privacy statement with every participant. It has
  to cover:
  - what is collected and why;
  - the consent of everyone who is recorded in a meeting;
  - what a match reveals to the other person, and when;
  - how long the central graph is kept, and how revoking access deletes a person's data
    (see [Data lifecycle](#data-lifecycle-plan), not built yet);
  - the processors involved, such as Google Firebase, OpenAI and the hosting provider, and any transfers
    outside the EU;
  - how participants exercise their rights under the GDPR.

### AI-assisted development

- **Coding assistant.** We used Claude Code (Anthropic, Claude Opus 5.5) to write and refactor code, tests,
  scripts and documentation, including this judges' setup and README. The app repository has an
  `AGENTS.md` with instructions for AI coding agents. The team reviewed and tested the results and is
  responsible for them.
- **AI inside the product.** Braive's features use AI models, listed under
  [Third-party tools and services](#third-party-tools-and-services).

### Third-party tools and services

| What | Used for |
|---|---|
| [Relate](https://github.com/relatedb/relate) by Neo4j (Apache-2.0): Node SDK, WebAssembly build, Swift package | Central graph, agent memory, browser graph view, on-device graph in the app |
| OpenAI API: `gpt-6-luna`, `gpt-transcribe` | Meeting topics, the matching agent, meeting transcription |
| Apple Foundation Models (on device, via `expo-ai`) | The app's assistant, which suggests skills and interests to add |
| LangChain, LangGraph, `deepagents` | The matching agent |
| Google Firebase: Authentication, Cloud Messaging, `firebase-admin` | Sign-in and push notifications. For judges: the Firebase Auth emulator (`firebase-tools`). |
| Fastify, `@fastify/swagger`, TypeBox, Ajv, Zod, `p-queue` | HTTP server, validation, API docs, the serial database queue |
| Node.js built-in SQLite | Matches, their event log, meetups |
| Cytoscape.js | Layout of the `/debug/kg` graph view |
| Expo, React Native, Expo Router, React Native Firebase, Google Sign-In, Skia, Reanimated | The iOS app |
| Inter, JetBrains Mono, Space Grotesk (Google Fonts, OFL) | App typography |
| Docker, mkcert, TypeScript, tsx, Vitest | Packaging, local certificates, build and tests |

All dependencies keep their own licenses. See `package.json` in each repository.

## License

Copyright 2026 Raiana B.V. Licensed under the [Apache License, Version 2.0](LICENSE). See also [NOTICE](NOTICE).
Anyone may use, modify and distribute the code, commercially or not, under that license. The license grants
no rights to the names "Braive" or "Big Brain". Relate and Neo4j are trademarks of Neo4j, Inc. This
project is not endorsed by Neo4j.
