// Usage: node scripts/add-mock-people.mjs <relate store folder>   (the server must be stopped)
// Adds made-up accounts for testing meetups and matching. All carry mock: true. Running it again changes nothing.
import { Database } from '@relate/relate';

const [store] = process.argv.slice(2);
if (!store) {
  console.error('Usage: node scripts/add-mock-people.mjs <relate store folder>');
  process.exit(1);
}

// One table per topic: its people share that skill or interest and nothing else.
const TABLES = [
  { label: 'Skill', name: 'Rust', people: ['Mock Ada', 'Mock Linus', 'Mock Grace'] },
  { label: 'Skill', name: 'Product design', people: ['Mock Dieter', 'Mock Susan', 'Mock Jony', 'Mock Paula'] },
  { label: 'Interest', name: 'Marathon training', people: ['Mock Eliud', 'Mock Paula R', 'Mock Haile'] },
];

// People for the matching agent: their interests are close to common ones (AI agents, RAG, Neo4j, regulation,
// fundraising) but never the same name, so they only match once the agent has linked the names. Zed is the control.
const SIMILAR = [
  { name: 'Mock Sim Lena', headline: 'Building autonomous agents', interests: ['Autonomous agents', 'LLM tool use'], job: ['Mock AgentLab', 'Agent engineer'] },
  { name: 'Mock Sim Omar', headline: 'Search engineer', interests: ['Semantic search', 'Vector databases'], skills: ['Data pipelines'], job: ['Mock SearchCo', 'Search engineer'] },
  {
    name: 'Mock Sim Priya',
    headline: 'Regulatory affairs consultant helping medical device makers through certification',
    interests: ['Regulatory compliance', 'Medical device regulation', 'Digital health'],
    job: ['Mock RegConsult', 'Senior regulatory affairs consultant'],
  },
  { name: 'Mock Sim Tom', headline: 'Early-stage investor', interests: ['Venture capital', 'Seed funding'], job: ['Mock Ventures', 'Partner'] },
  { name: 'Mock Sim Ana', headline: 'Graph data modeller', interests: ['Graph data modelling'], skills: ['Cypher'], job: ['Mock GraphWorks', 'Graph engineer'] },
  { name: 'Mock Sim Zed', headline: 'Baker', interests: ['Sourdough baking', 'Trail running'] },
  // Partners for Lena and Priya, so two new tables can form around similar interests.
  { name: 'Mock Sim Kai', headline: 'Researching multi-agent systems', interests: ['Agentic workflows', 'Multi-agent systems'], job: ['Mock AgentLab', 'Researcher'] },
  { name: 'Mock Sim Rosa', headline: 'Regulatory strategy advisor for pharma and medtech', interests: ['Regulatory strategy', 'Clinical evaluation'], job: ['Mock RegConsult', 'Regulatory strategy advisor'] },
];

const RELATIONSHIP = { Skill: 'HAS_SKILL', Interest: 'INTERESTED_IN' };
const conn = Database.open(store).connect();
const now = new Date().toISOString();
const stamp = (owner) => ({ bb_owners: [owner], bb_hash: 'mock', bb_createdAt: now, bb_updatedAt: now, bb_version: 1n, bb_createdVersion: 1n });

function addPerson(uid, personId, name, headline) {
  conn.query(
    `MATCH (b:SystemBrain)
     MERGE (u:SystemUser {uid: $uid}) SET u.personId = $personId, u.email = $email, u.createdAt = $now, u.lastSeenAt = $now, u.mock = true
     MERGE (u)-[:SYSTEM_MEMBER_OF]->(b)
     MERGE (p:Knowledge:Person {bb_id: $personId}) SET p += $props`,
    { uid, personId, email: `${uid}@example.com`, now, props: { name, headline, mock: true, ...stamp(uid) } },
  );
}

function addTopic(uid, personId, label, name) {
  const key = name.toLowerCase();
  conn.query(
    `MATCH (p:Knowledge {bb_id: $personId})
     MERGE (t:Knowledge:${label} {bb_id: $topicId}) ON CREATE SET t += $topicProps
     MERGE (p)-[r:${RELATIONSHIP[label]}]->(t) SET r += $relProps`,
    { personId, topicId: `${label}:${key}`, topicProps: { name, key, ...stamp(uid) }, relProps: { bb_id: `r_${personId}_${label}_${key}`, ...stamp(uid) } },
  );
}

// A current job: a Role the person holds now at a Company, as the app's LinkedIn graph has it.
function addJob(uid, personId, company, title) {
  const key = company.toLowerCase();
  conn.query(
    `MATCH (p:Knowledge {bb_id: $personId})
     MERGE (c:Knowledge:Company {bb_id: $companyId}) ON CREATE SET c += $companyProps
     MERGE (r:Knowledge:Role {bb_id: $roleId}) SET r += $roleProps
     MERGE (p)-[h:HELD]->(r) SET h += $held
     MERGE (r)-[a:AT]->(c) SET a += $at
     MERGE (p)-[w:WORKED_AT]->(c) SET w += $worked`,
    {
      personId,
      companyId: `Company:${key}`,
      roleId: `${personId}:role:0`,
      companyProps: { name: company, key, ...stamp(uid) },
      roleProps: { title, current: true, order: 0n, ...stamp(uid) },
      held: { bb_id: `r_${personId}_held`, ...stamp(uid) },
      at: { bb_id: `r_${personId}_at`, ...stamp(uid) },
      worked: { bb_id: `r_${personId}_worked`, ...stamp(uid) },
    },
  );
}

let n = 0;
for (const table of TABLES) {
  for (const person of table.people) {
    n += 1;
    addPerson(`mock-${n}`, `mock-person-${n}`, person, 'Made-up attendee for testing');
    addTopic(`mock-${n}`, `mock-person-${n}`, table.label, table.name);
  }
}
SIMILAR.forEach((person, i) => {
  const [uid, personId] = [`mock-sim-${i + 1}`, `mock-sim-person-${i + 1}`];
  addPerson(uid, personId, person.name, person.headline);
  for (const skill of person.skills ?? []) addTopic(uid, personId, 'Skill', skill);
  for (const interest of person.interests ?? []) addTopic(uid, personId, 'Interest', interest);
  if (person.job) addJob(uid, personId, ...person.job);
});

const count = Number(conn.query('MATCH (u:SystemUser) WHERE u.mock = true RETURN count(u) AS n').rows[0].n);
console.log(`${count} mock accounts in ${store}: ${TABLES.map((t) => `${t.name} (${t.people.length})`).join(', ')}, and ${SIMILAR.length} with similar interests`);
