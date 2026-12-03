import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp, type App } from '../../src/app.js';
import { loadConfig, type AppConfig } from '../../src/config.js';
import type { PushDeliveryResult, PushPayload, PushTransport } from '../../src/services/notifications.js';
import { publicProperties } from '../../src/services/reconciliation.js';
import type { TopicExtraction, TopicExtractor } from '../../src/services/topics.js';
import type { AgentRunner } from '../../src/services/match-agent.js';
import type { Transcriber, Transcription, TranscriptionInput } from '../../src/services/transcription.js';
import { InvalidTokenError, type IdentityVerifier, type VerifiedIdentity } from '../../src/types/identity.js';

export const USERS = {
  alice: { uid: 'uid-alice', email: 'alice@example.com', emailVerified: true, signInProvider: 'password' },
  bob: { uid: 'uid-bob', email: 'bob@example.com', emailVerified: true, signInProvider: 'password' },
  mallory: { uid: 'uid-mallory', email: 'mallory@evil.test', emailVerified: true, signInProvider: 'password' },
  // Signed in by phone number: the account has no email address.
  dave: { uid: 'uid-dave', email: undefined, emailVerified: false, signInProvider: 'phone' },
} satisfies Record<string, VerifiedIdentity>;

/** Fake Firebase verifier: tokens look like JWTs ("a.b.c"); "tok.<name>.sig" maps to USERS[name]. */
export class FakeVerifier implements IdentityVerifier {
  calls = 0;
  async verify(token: string): Promise<VerifiedIdentity> {
    this.calls++;
    const name = token.split('.')[1] as keyof typeof USERS;
    if (token === 'tok.expired.sig') throw new InvalidTokenError('expired', 'auth/id-token-expired');
    const user = USERS[name];
    if (!user) throw new InvalidTokenError('unknown token', 'auth/argument-error');
    return user;
  }
}

export const tokenFor = (name: keyof typeof USERS) => `tok.${name}.sig`;
export const auth = (name: keyof typeof USERS) => ({ authorization: `Bearer ${tokenFor(name)}` });

/** Fake FCM transport recording every send; can be told to fail or to report invalid tokens. */
export class FakePush implements PushTransport {
  readonly enabled = true;
  sent: Array<{ tokens: string[]; payload: PushPayload }> = [];
  failWith: Error | null = null;
  invalidTokens = new Set<string>();
  async send(tokens: string[], payload: PushPayload): Promise<PushDeliveryResult[]> {
    if (this.failWith) throw this.failWith;
    this.sent.push({ tokens, payload });
    return tokens.map((token) =>
      this.invalidTokens.has(token)
        ? { token, ok: false, permanentFailure: true, errorCode: 'messaging/registration-token-not-registered' }
        : { token, ok: true, permanentFailure: false },
    );
  }
}

/** Fake OpenAI transcription: records each call and answers with fixed text (or throws failWith). */
export class FakeTranscriber implements Transcriber {
  readonly enabled = true;
  calls: TranscriptionInput[] = [];
  failWith: Error | null = null;
  async transcribe(input: TranscriptionInput): Promise<Transcription> {
    this.calls.push(input);
    if (this.failWith) throw this.failWith;
    return { text: `heard ${input.audio.length} bytes`, languages: ['en'], model: 'fake-transcribe' };
  }
}

/** Fake topic extraction: records each transcript and answers with fixed topics (or throws failWith). */
export class FakeTopicExtractor implements TopicExtractor {
  readonly enabled = true;
  calls: string[] = [];
  failWith: Error | null = null;
  async extract(transcript: string): Promise<TopicExtraction> {
    this.calls.push(transcript);
    if (this.failWith) throw this.failWith;
    return {
      model: 'fake-topics',
      topics: [
        { name: 'paper recycling', rank: 1, frequency: 4, depth: 5 },
        { name: 'weather', rank: 2, frequency: 5, depth: 1 },
      ],
    };
  }
}

export function tempDir(prefix = 'bigbrain-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(dbPath: string, env: Record<string, string> = {}): AppConfig {
  // Meetups stay off unless a test points at its own slots file.
  const noSlots = path.join(path.dirname(dbPath), 'no-slots.json');
  return loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'silent', RELATE_DB_PATH: dbPath, API_DOCS_ENABLED: 'false', MEETUP_SLOTS_PATH: noSlots, EVENTS_PATH: `${noSlots}.no-events`, ...env });
}

export interface TestContext {
  app: App;
  verifier: FakeVerifier;
  push: FakePush;
  dbPath: string;
}

export async function createTestApp(
  options: { dbPath?: string; env?: Record<string, string>; transcriber?: Transcriber; topics?: TopicExtractor; agent?: AgentRunner } = {},
): Promise<TestContext> {
  const dbPath = options.dbPath ?? path.join(tempDir(), 'relate');
  const verifier = new FakeVerifier();
  const push = new FakePush();
  const app = await buildApp(testConfig(dbPath, options.env), {
    verifier,
    push,
    logger: false,
    ...(options.transcriber ? { transcriber: options.transcriber } : {}),
    ...(options.topics ? { topics: options.topics } : {}),
    // No agent unless the test brings one: the real one would call OpenAI.
    agent: options.agent ?? { enabled: false, model: 'none', run: async () => undefined },
  });
  await app.ready();
  return { app, verifier, push, dbPath };
}

let deviceCounter = 0;
export async function registerDevice(
  app: App,
  user: keyof typeof USERS,
  overrides: Partial<{ deviceId: string; name: string; platform: string; pushToken: string; personId: string }> = {},
) {
  const deviceId = overrides.deviceId ?? `dev-${user}-${++deviceCounter}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/devices/register',
    headers: auth(user),
    payload: {
      deviceId,
      name: overrides.name ?? `${user}'s phone`,
      platform: overrides.platform ?? 'ios',
      ...(overrides.pushToken ? { pushToken: overrides.pushToken } : {}),
      ...(overrides.personId ? { personId: overrides.personId } : {}),
    },
  });
  if (res.statusCode !== 201 && res.statusCode !== 200) throw new Error(`register failed: ${res.statusCode} ${res.body}`);
  return { deviceId, body: res.json() };
}

export function batch(deviceId: string, batchId: string, overrides: Record<string, unknown> = {}) {
  return {
    deviceId,
    batchId,
    sequence: 1,
    timestamp: '2026-11-28T12:00:00Z',
    nodes: [
      { id: 'ada-lovelace', labels: ['Person'], properties: { name: 'Ada Lovelace', born: 1815 } },
      { id: 'Concept:analytical engine', labels: ['Concept'], properties: { name: 'Analytical Engine' } },
    ],
    relationships: [{ type: 'WROTE_ABOUT', from: 'ada-lovelace', to: 'Concept:analytical engine', properties: { year: 1843 } }],
    source: { app: 'test-suite' },
    ...overrides,
  };
}

/** A person with skills, the way the app's LinkedIn graph sends them. */
export function personBatch(deviceId: string, batchId: string, person: { id: string; name: string; skills: string[]; languages?: string[]; interests?: string[]; studies?: { school: string; field?: string }[]; companies?: string[]; targets?: string[]; headline?: string; job?: { company: string; title: string } },
) {
  const skillId = (skill: string) => `Skill:${skill.toLowerCase()}`;
  const languageId = (language: string) => `Language:${language.toLowerCase()}`;
  const languages = person.languages ?? [];
  const interestId = (interest: string) => `Interest:${interest.toLowerCase()}`;
  const interests = person.interests ?? [];
  const schoolId = (school: string) => `School:${school.toLowerCase()}`;
  const companyId = (company: string) => `Company:${company.toLowerCase()}`;
  const studies = (person.studies ?? []).map((study, i) => ({ ...study, id: `${person.id}:study:${i}` }));
  const schools = [...new Set(studies.map((s) => s.school))];
  // A current job is a Role the person holds now at a Company, as the app's LinkedIn graph sends it.
  const companies = [...new Set([...(person.companies ?? []), ...(person.job ? [person.job.company] : [])])];
  const roleId = `${person.id}:role:0`;
  const targetId = (target: string) => `Target:${target.toLowerCase()}`;
  const targets = person.targets ?? [];
  return {
    deviceId,
    batchId,
    sequence: 1,
    timestamp: '2026-11-28T12:00:00Z',
    nodes: [
      { id: person.id, labels: ['Person'], properties: { name: person.name, headline: person.headline ?? `${person.name}'s headline` } },
      ...person.skills.map((skill) => ({ id: skillId(skill), labels: ['Skill'], properties: { name: skill, key: skill.toLowerCase() } })),
      ...languages.map((l) => ({ id: languageId(l), labels: ['Language'], properties: { name: l, key: l.toLowerCase() } })),
      ...interests.map((i) => ({ id: interestId(i), labels: ['Interest'], properties: { name: i, key: i.toLowerCase() } })),
      ...schools.map((s) => ({ id: schoolId(s), labels: ['School'], properties: { name: s, key: s.toLowerCase() } })),
      ...studies.map((s) => ({ id: s.id, labels: ['Study'], properties: s.field ? { field: s.field } : {} })),
      ...companies.map((c) => ({ id: companyId(c), labels: ['Company'], properties: { name: c, key: c.toLowerCase() } })),
      ...targets.map((t) => ({ id: targetId(t), labels: ['Target'], properties: { name: t, key: t.toLowerCase() } })),
      ...(person.job ? [{ id: roleId, labels: ['Role'], properties: { title: person.job.title, current: true } }] : []),
    ],
    relationships: [
      ...person.skills.map((skill) => ({ type: 'HAS_SKILL', from: person.id, to: skillId(skill) })),
      ...languages.map((l) => ({ type: 'SPEAKS', from: person.id, to: languageId(l) })),
      ...interests.map((i) => ({ type: 'INTERESTED_IN', from: person.id, to: interestId(i) })),
      ...schools.map((s) => ({ type: 'STUDIED_AT', from: person.id, to: schoolId(s) })),
      ...studies.flatMap((s) => [
        { type: 'STUDIED', from: person.id, to: s.id },
        { type: 'AT', from: s.id, to: schoolId(s.school) },
      ]),
      ...companies.map((c) => ({ type: 'WORKED_AT', from: person.id, to: companyId(c) })),
      ...targets.map((t) => ({ type: 'HAS_TARGET', from: person.id, to: targetId(t) })),
      ...(person.job ? [{ type: 'HELD', from: person.id, to: roleId }, { type: 'AT', from: roleId, to: companyId(person.job.company) }] : []),
    ],
  };
}

/** Stored knowledge nodes as the phones sent them (no Knowledge label, no bb_* fields). */
export async function storedNodes(app: App) {
  const rows = await app.services.db.read('test.nodes', (tx) =>
    tx.query<{ id: string; labels: string[]; props: Record<string, unknown> }>(
      'MATCH (n:Knowledge) RETURN n.bb_id AS id, labels(n) AS labels, properties(n) AS props ORDER BY id',
    ),
  );
  return rows.map((r) => ({ id: r.id, labels: r.labels.filter((l) => l !== 'Knowledge'), properties: publicProperties(r.props) }));
}
