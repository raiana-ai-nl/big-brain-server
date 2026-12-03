/**
 * Judges' walkthrough: two made-up attendees use Braive, through the same public API the phone app uses.
 *
 *   docker compose -f docker-compose.judges.yml run --rm try
 *
 * 1. Robin and Sam sign in (Firebase Auth emulator) and register their phones.
 * 2. Each phone pushes its owner's local Relate graph (person, skills, interests, languages, goal).
 *    The server merges it into the central Relate graph and finds people who share a skill or interest.
 * 3. Robin and Sam accept their match: only then does each see the other's headline, skills and interests.
 * 4. A meeting transcript goes to OpenAI for its topics; Robin's phone pushes the meeting into the graph.
 * 5. The matching agent (OpenAI) explains, in a sentence or two, why Robin and Sam match.
 *
 * Both people, their companies and the transcript are invented. Running it again is safe.
 */
const SERVER = (process.env.SERVER ?? 'http://localhost:8080').replace(/\/$/, '');
const PUBLIC = (process.env.PUBLIC_SERVER ?? SERVER).replace(/\/$/, '');
const EMULATOR = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? 'localhost:9099';

type Json = any;
type Person = {
  name: string; email: string; personId: string; deviceId: string; headline: string;
  skills: string[]; interests: string[]; languages: string[]; target: string; token?: string;
};

const ROBIN: Person = {
  name: 'Robin Vermeer', email: 'robin.vermeer@judges.braive.example', personId: 'judge-robin-vermeer', deviceId: 'judge-robin-iphone',
  headline: 'Data engineer at Atlas Freight Co. (made-up judge persona)',
  skills: ['Neo4j', 'Cypher', 'Python'], interests: ['Graph databases', 'Ontologies', 'GraphRAG'],
  languages: ['English', 'Dutch'], target: 'Finding collaborators',
};
const SAM: Person = {
  name: 'Sam Okafor', email: 'sam.okafor@judges.braive.example', personId: 'judge-sam-okafor', deviceId: 'judge-sam-pixel',
  headline: 'Mobile developer at Lumengraph (made-up judge persona)',
  skills: ['Cypher', 'TypeScript', 'Swift'], interests: ['Text-to-Cypher', 'On-device ML', 'AI Agents'],
  languages: ['English'], target: 'Learning',
};

const TRANSCRIPT = `Robin: Thanks for making time. I saw your talk on running a graph database on the phone.
Sam: Sure. We keep each attendee's knowledge graph on their own device, in Relate, and only push it to a central graph when they agree.
Robin: That is close to what we need for our freight network. We model warehouses, carriers and routes as an ontology, and the planners ask questions in plain English.
Sam: So text-to-Cypher on top of the graph? We tried that. The trick was giving the model the schema and a few example queries, then validating the Cypher before running it.
Robin: Did you do that on the device or on a server?
Sam: The small queries run on the device. Anything that needs everyone's data goes to the server.
Robin: And how do you merge graphs from different phones without duplicates?
Sam: Every node has a stable id, so the same skill or company is the same node everywhere. Conflicting values are kept as conflicts instead of overwritten.
Robin: Let's set up a follow-up next week and compare our ontology with your schema.`;

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const step = (n: number, title: string) => console.log(`\n${bold(`Step ${n}. ${title}`)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keyOf = (name: string) => name.toLowerCase();
const keyed = (label: string, name: string) => ({ id: `${label}:${keyOf(name)}`, labels: [label], properties: { key: keyOf(name), name } });

async function signIn(p: Person): Promise<void> {
  const base = `http://${EMULATOR}/identitytoolkit.googleapis.com/v1/accounts`;
  const body = JSON.stringify({ email: p.email, password: 'judges-only-password', returnSecureToken: true });
  let res = await fetch(`${base}:signUp?key=judges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  let json: Json = await res.json();
  if (!res.ok && String(json?.error?.message).startsWith('EMAIL_EXISTS')) {
    res = await fetch(`${base}:signInWithPassword?key=judges`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    json = await res.json();
  }
  if (!json.idToken) throw new Error(`Sign-in for ${p.name} failed: ${JSON.stringify(json)}`);
  p.token = json.idToken;
}

async function api(p: Person, method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${SERVER}/api/v1${url}`, {
      method,
      headers: { authorization: `Bearer ${p.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (res.status === 503 && json?.error?.code !== 'AI_UNAVAILABLE' && attempt < 10) {
      await sleep(Math.min(Number(res.headers.get('retry-after') ?? '1') * 1000, 5000));
      continue;
    }
    return { status: res.status, json };
  }
}

async function ok(p: Person, method: string, url: string, body?: unknown): Promise<Json> {
  const r = await api(p, method, url, body);
  if (r.status >= 300) throw new Error(`${method} ${url} as ${p.name}: ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`);
  return r.json;
}

function push(p: Person, nodes: Json[], relationships: Json[]) {
  const sequence = Date.now();
  return ok(p, 'POST', '/sync/push', {
    deviceId: p.deviceId, batchId: `judge-${sequence}`, sequence, timestamp: new Date().toISOString(),
    source: { app: 'big-brain', appVersion: 'judges', platform: 'other' }, nodes, relationships,
  });
}

function profileGraph(p: Person) {
  const nodes: Json[] = [{ id: p.personId, labels: ['Person'], properties: { name: p.name, email: p.email, headline: p.headline } }];
  const relationships: Json[] = [];
  for (const s of p.skills) nodes.push(keyed('Skill', s)), relationships.push({ type: 'HAS_SKILL', from: p.personId, to: `Skill:${keyOf(s)}` });
  for (const i of p.interests) nodes.push(keyed('Interest', i)), relationships.push({ type: 'INTERESTED_IN', from: p.personId, to: `Interest:${keyOf(i)}` });
  for (const l of p.languages) nodes.push(keyed('Language', l)), relationships.push({ type: 'SPEAKS', from: p.personId, to: `Language:${keyOf(l)}` });
  nodes.push(keyed('Target', p.target));
  relationships.push({ type: 'HAS_TARGET', from: p.personId, to: `Target:${keyOf(p.target)}` });
  return { nodes, relationships };
}

const shared = (m: Json) => [...m.sharedSkills, ...m.sharedInterests].join(', ') || '—';

async function main() {
  const ready = await fetch(`${SERVER}/ready`).then((r) => r.ok, () => false);
  if (!ready) throw new Error(`The server at ${SERVER} is not ready. Start it with: docker compose -f docker-compose.judges.yml up --build -d`);
  const before = await (await fetch(`${SERVER}/status.json`)).json();
  console.log(bold('Braive walkthrough') + dim(`  (server ${PUBLIC}; ${before.counters.people} made-up people already at the event)`));

  step(1, 'Robin and Sam sign in and register their phones');
  for (const p of [ROBIN, SAM]) {
    await signIn(p);
    await ok(p, 'POST', '/devices/register', { deviceId: p.deviceId, name: `${p.name.split(' ')[0]}'s phone`, platform: 'other', appVersion: 'judges', personId: p.personId });
    console.log(`  ${p.name}: signed in, device ${p.deviceId} registered`);
  }

  step(2, "Each phone pushes its owner's local Relate graph");
  for (const p of [ROBIN, SAM]) {
    const g = profileGraph(p);
    const r = await push(p, g.nodes, g.relationships);
    const reused = g.nodes.length - r.stats.nodesCreated;
    console.log(`  ${p.name}: ${g.nodes.length} nodes, ${g.relationships.length} relationships -> graph version ${r.graphVersion} ` +
      dim(`(${r.stats.nodesCreated} new; ${reused} already in the graph, such as skills other people share)`));
  }
  await sleep(1500);
  const robinMatches: Json[] = (await ok(ROBIN, 'GET', '/matches')).matches;
  console.log(`  The server found ${bold(String(robinMatches.length))} people Robin shares a skill or interest with. Top 5:`);
  for (const m of [...robinMatches].sort((a, b) => b.fit - a.fit).slice(0, 5)) {
    console.log(`    ${String(m.fit).padStart(2)}%  ${m.personName}  ${dim(`shares: ${shared(m)}`)}`);
  }

  step(3, 'Robin and Sam accept their match; only then are their profiles revealed');
  const pair = robinMatches.find((m) => m.personName === SAM.name);
  if (!pair) throw new Error('Robin and Sam should match on the shared skill Cypher, but no match was found');
  console.log(`  Before accepting, Robin sees: ${pair.personName}, ${pair.fit}% fit, profile ${pair.person ? 'visible' : 'hidden'}`);
  for (const p of [ROBIN, SAM]) {
    const r = await api(p, 'POST', `/matches/${pair.id}/decision`, { accept: true });
    if (r.status >= 300 && r.status !== 409) throw new Error(`Decision failed: ${r.status} ${JSON.stringify(r.json)}`);
  }
  const revealed = await ok(ROBIN, 'GET', `/matches/${pair.id}`);
  console.log(`  After both accepted (${revealed.status}): ${revealed.person?.name}, "${revealed.person?.headline}"`);
  console.log(`    skills: ${revealed.person?.skills.join(', ')}; interests: ${revealed.person?.interests.join(', ')}`);

  step(4, 'They meet; the transcript goes to OpenAI for its topics, and the meeting goes into the graph');
  const topicsRes = await api(ROBIN, 'POST', '/topics/extract', { transcript: TRANSCRIPT });
  let topics: string[] = [];
  if (topicsRes.status === 200) {
    topics = topicsRes.json.topics.map((t: Json) => t.name);
    console.log(`  ${topicsRes.json.model} found: ${topics.map((t, i) => `${i + 1}. ${t}`).join('  ')}`);
  } else if (topicsRes.json?.error?.code === 'AI_UNAVAILABLE') {
    topics = ['Text-to-Cypher', 'Ontologies', 'On-device ML'];
    console.log(`  ${bold('No OpenAI key:')} set OPENAI_API_KEY in .env.judges and restart the server. Using fixed topics instead.`);
  } else {
    throw new Error(`Topic extraction failed: ${topicsRes.status} ${JSON.stringify(topicsRes.json)}`);
  }
  const now = Date.now();
  const meetingId = `${ROBIN.personId}:meeting:${now.toString(36)}`;
  const nodes = [
    { id: meetingId, labels: ['Meeting'], properties: { title: 'Freight ontology meets on-device graphs', startedAt: new Date(now - 25 * 60_000).toISOString(), endedAt: new Date(now).toISOString(), durationMs: 25 * 60_000, languages: ['en'] } },
    ...topics.map((t) => keyed('Interest', t)),
  ];
  const relationships = [
    { type: 'ORGANISED', from: ROBIN.personId, to: meetingId },
    ...[ROBIN, SAM].map((p) => ({ type: 'ATTENDED', from: p.personId, to: meetingId })),
    ...topics.map((t, i) => ({ type: 'DISCUSSED', from: meetingId, to: `Interest:${keyOf(t)}`, properties: { rank: i + 1 } })),
  ];
  const r = await push(ROBIN, nodes, relationships);
  console.log(`  Robin's phone pushed the meeting -> graph version ${r.graphVersion}`);

  step(5, 'The matching agent (OpenAI) explains why Robin and Sam match');
  let description: string | null = null;
  for (let i = 0; i < 30 && !description; i++) {
    description = (await ok(ROBIN, 'GET', `/matches/${pair.id}`)).description;
    if (!description) await sleep(2000);
  }
  console.log(description
    ? `  "${description}"`
    : `  No description after a minute. The agent may still be working; see the server log:\n    docker compose -f docker-compose.judges.yml logs big-brain | grep -i agent`);

  const after = await (await fetch(`${SERVER}/status.json`)).json();
  console.log(`\n${bold('Done.')} The event now has ${after.counters.people} people, ${after.counters.meetings} meetings and ${after.counters.matches} matches.`);
  console.log(`  Live status board:      ${PUBLIC}/`);
  console.log(`  The whole Relate graph: ${PUBLIC}/debug/kg   ${dim('(type "Robin" in the Highlight box)')}`);
  console.log(`  API docs (Swagger UI):  ${PUBLIC}/docs`);
}

main().catch((err) => {
  console.error(`\n${bold('Walkthrough failed:')} ${(err as Error).message}`);
  process.exit(1);
});
