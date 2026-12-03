// Usage: node scripts/add-mock-people.mjs <relate store folder>   (the server must be stopped)
// Adds made-up accounts that share skills and interests, so several meetups form. All carry mock: true.
import { Database } from '@relate/relate';

const [store] = process.argv.slice(2);
if (!store) {
  console.error('Usage: node scripts/add-mock-people.mjs <relate store folder>');
  process.exit(1);
}

// One table per topic: its people share that skill or interest and nothing else.
const TABLES = [
  { label: 'Skill', rel: 'HAS_SKILL', name: 'Rust', people: ['Mock Ada', 'Mock Linus', 'Mock Grace'] },
  { label: 'Skill', rel: 'HAS_SKILL', name: 'Product design', people: ['Mock Dieter', 'Mock Susan', 'Mock Jony', 'Mock Paula'] },
  { label: 'Interest', rel: 'INTERESTED_IN', name: 'Marathon training', people: ['Mock Eliud', 'Mock Paula R', 'Mock Haile'] },
];

const conn = Database.open(store).connect();
const now = new Date().toISOString();
const stamp = (owner) => ({ bb_owners: [owner], bb_hash: 'mock', bb_createdAt: now, bb_updatedAt: now, bb_version: 1n, bb_createdVersion: 1n });
let n = 0;
for (const table of TABLES) {
  const key = table.name.toLowerCase();
  const topicId = `${table.label}:${key}`;
  for (const person of table.people) {
    n += 1;
    const uid = `mock-${n}`;
    const personId = `mock-person-${n}`;
    conn.query(
      `MATCH (b:SystemBrain)
       MERGE (u:SystemUser {uid: $uid}) SET u.personId = $personId, u.email = $email, u.createdAt = $now, u.lastSeenAt = $now, u.mock = true
       MERGE (u)-[:SYSTEM_MEMBER_OF {since: $now}]->(b)
       MERGE (p:Knowledge:Person {bb_id: $personId}) SET p += $personProps
       MERGE (t:Knowledge:${table.label} {bb_id: $topicId}) ON CREATE SET t += $topicProps
       MERGE (p)-[r:${table.rel}]->(t) SET r += $relProps`,
      {
        uid,
        personId,
        email: `${uid}@example.com`,
        now,
        topicId,
        personProps: { name: person, headline: 'Made-up attendee for testing', mock: true, ...stamp(uid) },
        topicProps: { name: table.name, key, ...stamp(uid) },
        relProps: { bb_id: `r_mock_${n}`, ...stamp(uid) },
      },
    );
  }
}
const count = Number(conn.query('MATCH (u:SystemUser) WHERE u.mock = true RETURN count(u) AS n').rows[0].n);
console.log(`${count} mock accounts in ${store}: ${TABLES.map((t) => `${t.name} (${t.people.length})`).join(', ')}`);
