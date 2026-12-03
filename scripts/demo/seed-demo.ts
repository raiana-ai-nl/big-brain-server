/**
 * Demo data for the Braive status board video.
 *
 *   npx tsx scripts/demo/seed-demo.ts [--seed 42]
 *
 * Stop the server first: Relate allows one writer. The script
 *   1. cleans the local store (./data/relate): every knowledge node no account owns
 *      (the old test-client data) and the old SystemDevice / SystemSyncBatch /
 *      SystemLocalId records. Real accounts, their devices and their pushed graphs stay.
 *   2. removes any earlier demo data (accounts with the @demo.braive.example e-mail domain).
 *   3. adds 183 demo participants (with Maarten that makes 184), their skills, interests,
 *      languages, goals and employers, ~260 meetings with the topics they discussed,
 *      and ~330 matches in ./data/matches.sqlite with a realistic event log.
 *
 * Exactly six demo people share an interest with the real user, and none of their
 * matches with him is created here: his next push makes those matches live.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Database } from '@relate/relate';
import { contentHash, ownerKey } from '../../src/services/reconciliation.js';
import { relationshipCanonicalId } from '../../src/services/entity-resolution.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const RELATE_PATH = path.join(ROOT, 'data/relate');
const SQLITE_PATH = path.join(ROOT, 'data/matches.sqlite');
const BRAIN_ID = process.env.BRAIN_ID ?? 'default';
export const DEMO_DOMAIN = 'demo.braive.example';
const DEMO_PEOPLE = 183;
const MEETINGS = 260;
const MATCHES = 330;
/** Interests the real user already has: only MAARTEN_OVERLAP demo people get one of these. */
export const REAL_USER_INTERESTS = ['Interest:graph databases', 'Interest:ontologies'];
const MAARTEN_OVERLAP = 6;

const seedArg = process.argv.indexOf('--seed');
let rngState = seedArg > 0 ? Number(process.argv[seedArg + 1]) : 20261203;
const rnd = (): number => {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
const chance = (p: number) => rnd() < p;
/** Weighted sample without replacement; earlier items in `pool` are more popular (Zipf-like). */
function zipfSample<T>(pool: readonly T[], k: number, skew = 0.85): T[] {
  const items = pool.map((v, i) => ({ v, w: 1 / Math.pow(i + 1, skew) }));
  const out: T[] = [];
  while (out.length < k && items.length) {
    const total = items.reduce((s, x) => s + x.w, 0);
    let r = rnd() * total;
    const idx = items.findIndex((x) => (r -= x.w) <= 0);
    out.push(items.splice(idx < 0 ? items.length - 1 : idx, 1)[0]!.v);
  }
  return out;
}
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const firebaseUid = () => Array.from({ length: 28 }, () => B62[Math.floor(rnd() * 62)]).join('');
export const slug = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---------------------------------------------------------------------------- vocabulary

export type Persona = 'graph' | 'ai' | 'ds' | 'swe' | 'dataeng' | 'lead';
export const PERSONA_WEIGHTS: Array<[Persona, number]> = [['ai', 30], ['graph', 25], ['ds', 17], ['swe', 15], ['dataeng', 9], ['lead', 4]];

export const SKILLS: Record<Persona, string[]> = {
  graph: ['Neo4j', 'Cypher', 'Graph Data Modeling', 'Python', 'Graph Algorithms', 'Knowledge Graph Construction', 'Entity Resolution', 'Graph Neural Networks', 'SPARQL', 'RDF & OWL', 'GraphQL'],
  ai: ['Python', 'Prompt Engineering', 'PyTorch', 'RAG Pipelines', 'LLM Fine-tuning', 'LangChain', 'Vector Databases', 'NLP', 'LlamaIndex', 'Computer Vision', 'TensorFlow', 'Hugging Face Transformers'],
  ds: ['Python', 'SQL', 'Pandas', 'scikit-learn', 'Statistics', 'Data Visualization', 'Feature Engineering', 'Time Series Forecasting', 'A/B Testing', 'Bayesian Modeling', 'Recommender Systems', 'R'],
  swe: ['TypeScript', 'React', 'Node.js', 'Go', 'Rust', 'Java', 'System Design', 'API Design', 'Kotlin', 'Swift', 'Microservices', 'C#'],
  dataeng: ['Apache Spark', 'Kafka', 'Kubernetes', 'Docker', 'AWS', 'dbt', 'Airflow', 'PostgreSQL', 'Terraform', 'MLOps', 'Google Cloud', 'Azure', 'CI/CD', 'Scala'],
  lead: ['Technical Leadership', 'Product Management', 'Agile Coaching', 'Stakeholder Management', 'System Design'],
};
export const INTERESTS: Record<Persona, string[]> = {
  graph: ['Knowledge Graphs', 'GraphRAG', 'Text-to-Cypher', 'Graph Visualization', 'Fraud Detection', 'Network Science', 'Semantic Web', 'Supply Chain Graphs', 'Entity Resolution at Scale', 'Identity & Access Graphs', 'Linked Data', 'Cybersecurity Graphs'],
  ai: ['AI Agents', 'GraphRAG', 'Agentic Workflows', 'LLM Evaluation', 'Knowledge Graphs', 'Model Context Protocol', 'Multi-agent Systems', 'Hallucination Detection', 'Small Language Models', 'Vector Search', 'Responsible AI', 'Hybrid Search', 'Reinforcement Learning'],
  ds: ['Causal Inference', 'Explainable AI', 'Recommendation Engines', 'Healthcare AI', 'Synthetic Data', 'Real-time Analytics', 'Drug Discovery', 'Climate Tech', 'Geospatial Analytics', 'Social Network Analysis', 'Federated Learning'],
  swe: ['Developer Experience', 'AI Pair Programming', 'Code Generation', 'Open Source', 'Platform Engineering', 'On-device ML', 'Edge AI', 'Privacy-preserving ML', 'Remote Teams', 'WebAssembly'],
  dataeng: ['Data Mesh', 'Streaming Data', 'Data Governance', 'Observability', 'Data Lineage', 'Semantic Layer', 'Platform Engineering', 'Sustainability in AI', 'Digital Twins'],
  lead: ['Startup Funding', 'Hiring Engineers', 'AI Regulation', 'EU AI Act', 'Mentorship', 'Tech Ethics', 'Women in Tech', 'Remote Teams'],
};
export const RARE_INTERESTS = ['Quantum Computing', 'Robotics', 'Computational Biology', 'Spatial Computing'];
export const ROLES: Record<Persona, string[]> = {
  graph: ['Knowledge Graph Engineer', 'Graph Data Scientist', 'Graph Solutions Architect', 'Ontologist', 'Senior Data Engineer'],
  ai: ['ML Engineer', 'AI Engineer', 'Applied Scientist', 'LLM Engineer', 'Head of AI', 'AI Researcher'],
  ds: ['Data Scientist', 'Senior Data Scientist', 'Lead Data Analyst', 'Quantitative Researcher', 'Analytics Engineer'],
  swe: ['Software Engineer', 'Senior Backend Engineer', 'Full-stack Developer', 'Staff Engineer', 'Mobile Developer'],
  dataeng: ['Data Engineer', 'Platform Engineer', 'MLOps Engineer', 'Cloud Architect', 'Site Reliability Engineer'],
  lead: ['CTO', 'VP Engineering', 'Product Manager', 'Engineering Manager', 'Founder'],
};
/** Fictional employers only: demo people must not claim to work at real companies. */
export const COMPANIES = [
  'Northwind Analytics', 'Lumengraph', 'Bluepeak AI', 'Cobalt Data Works', 'Fernway Labs', 'Quantica Systems', 'Harbor & Pine',
  'Sparrow Robotics', 'Verdant Health AI', 'Orbital Insights', 'Meridian Mutual', 'Atlas Freight Co.', 'Kestrel Security',
  'Helixa Bio', 'Brightline Retail', 'Tidewater Energy', 'Polaris Mobility', 'Nimbus Fabric', 'Cedarline Software',
  'Graphite Grove', 'Mosaic Learning', 'Ironbark Insurance', 'Latticeworks', 'Driftwood Media', 'Summitline Telecom',
  'Aurorae Pharma', 'Copperleaf Fintech', 'Wayfinder Maps', 'Silverthread Studio', 'Opal Ridge Capital', 'Juniper Signals',
  'Starling Commerce', 'Bramble Logistics', 'Halcyon Labs', 'Riverstone Health', 'Nordlys Data', 'Saffron Systems',
  'Keystone Civic Tech', 'Zephyr Dynamics', 'Indigo Fields',
];
export const TARGETS = ['Just networking', 'Hiring', 'Finding collaborators', 'Learning', 'Finding a job', 'Meeting investors', 'Finding a co-founder'];

type Region = { n: number; first: string[]; last: string[]; cities: string[]; langs: string[] };
export const REGIONS: Record<string, Region> = {
  english: {
    n: 112,
    first: ['James', 'Emily', 'Oliver', 'Sophie', 'Michael', 'Hannah', 'Daniel', 'Charlotte', 'Ryan', 'Megan', 'Thomas', 'Lauren', 'Matthew', 'Rachel', 'Benjamin', 'Olivia', 'Jack', 'Grace', 'Samuel', 'Chloe', 'Nathan', 'Amelia', 'Ethan', 'Jessica', 'Lucas', 'Abigail', 'Henry', 'Natalie', 'Connor', 'Isabel', 'Andrew', 'Katie', 'Liam', 'Madison', 'Owen', 'Eleanor', 'Joshua', 'Victoria', 'Dylan', 'Harriet', 'Caleb', 'Zoe', 'Adam', 'Fiona', 'Patrick', 'Molly', 'Sean', 'Alice', 'Tyler', 'Rebecca', 'Gavin', 'Laura', 'Callum', 'Erin', 'Mason', 'Holly', 'Isaac', 'Claire', 'Evan', 'Jenna'],
    last: ['Walker', 'Bennett', 'Hughes', 'Carter', 'Mitchell', 'Turner', 'Parker', 'Collins', 'Edwards', 'Stewart', 'Morris', 'Rogers', 'Cooper', 'Reed', 'Bailey', 'Bell', 'Murphy', 'Kelly', 'Howard', 'Ward', 'Brooks', 'Price', 'Sanders', 'Foster', 'Hayes', 'Russell', 'Griffin', 'Sullivan', 'Fletcher', 'Barnes', 'Fisher', 'Henderson', 'Coleman', 'Jenkins', 'Perry', 'Powell', 'Long', 'Patterson', 'Graham', 'Wallace', 'Harper', 'Lawson', 'Marshall', 'Holland', 'Kennedy', 'Chapman', 'Dixon', 'Spencer', 'Gardner', 'Pearson', 'Shaw', 'Lambert', 'Hudson', 'Ellis', 'Whitaker', 'Archer', 'Brennan', 'Doyle', 'Quinn', 'Fraser'],
    cities: ['San Francisco, California, United States', 'New York, New York, United States', 'London, England, United Kingdom', 'Seattle, Washington, United States', 'Austin, Texas, United States', 'Boston, Massachusetts, United States', 'Toronto, Ontario, Canada', 'Sydney, New South Wales, Australia', 'Dublin, Ireland', 'Manchester, England, United Kingdom', 'Edinburgh, Scotland, United Kingdom', 'Melbourne, Victoria, Australia', 'Chicago, Illinois, United States', 'Vancouver, British Columbia, Canada', 'Amsterdam, North Holland, Netherlands', 'Auckland, New Zealand', 'Denver, Colorado, United States', 'Cambridge, England, United Kingdom'],
    langs: [],
  },
  india: { n: 11, first: ['Priya', 'Arjun', 'Ananya', 'Rohan', 'Kavya', 'Vikram', 'Neha', 'Aditya', 'Sneha', 'Rahul', 'Ishaan', 'Meera'], last: ['Sharma', 'Patel', 'Iyer', 'Reddy', 'Nair', 'Gupta', 'Menon', 'Krishnan', 'Rao', 'Desai', 'Banerjee', 'Kulkarni'], cities: ['Bengaluru, Karnataka, India', 'Hyderabad, Telangana, India', 'Pune, Maharashtra, India', 'Mumbai, Maharashtra, India'], langs: ['Hindi'] },
  china: { n: 6, first: ['Wei', 'Mei', 'Jun', 'Xiaoling', 'Hao', 'Yan', 'Lei', 'Jing'], last: ['Zhang', 'Chen', 'Liu', 'Wang', 'Zhao', 'Huang', 'Lin', 'Xu'], cities: ['Shanghai, China', 'Shenzhen, Guangdong, China', 'Singapore', 'Hong Kong'], langs: ['Mandarin'] },
  japan: { n: 3, first: ['Haruto', 'Yui', 'Kenji', 'Aiko', 'Takumi'], last: ['Tanaka', 'Suzuki', 'Watanabe', 'Nakamura', 'Kobayashi'], cities: ['Tokyo, Japan', 'Osaka, Japan'], langs: ['Japanese'] },
  korea: { n: 3, first: ['Minjun', 'Seoyeon', 'Jiho', 'Hayoon'], last: ['Kim', 'Park', 'Choi', 'Jung'], cities: ['Seoul, South Korea'], langs: ['Korean'] },
  nigeria: { n: 4, first: ['Chinedu', 'Amara', 'Tunde', 'Ngozi', 'Emeka', 'Folake'], last: ['Okafor', 'Adeyemi', 'Okonkwo', 'Balogun', 'Eze', 'Adebayo'], cities: ['Lagos, Nigeria', 'Abuja, Nigeria'], langs: ['Yoruba', 'Igbo'] },
  eastAfrica: { n: 3, first: ['Wanjiru', 'Kwame', 'Akosua', 'Otieno', 'Ama'], last: ['Mwangi', 'Mensah', 'Owusu', 'Kamau', 'Asante'], cities: ['Nairobi, Kenya', 'Accra, Ghana', 'Kigali, Rwanda'], langs: ['Swahili'] },
  brazil: { n: 4, first: ['Lucas', 'Beatriz', 'Rafael', 'Camila', 'Thiago', 'Larissa'], last: ['Silva', 'Oliveira', 'Santos', 'Costa', 'Pereira', 'Almeida'], cities: ['São Paulo, Brazil', 'Rio de Janeiro, Brazil', 'Florianópolis, Brazil'], langs: ['Portuguese'] },
  hispanic: { n: 5, first: ['Sofía', 'Mateo', 'Valentina', 'Diego', 'Lucía', 'Javier', 'Carmen'], last: ['García', 'Hernández', 'Martínez', 'Rodríguez', 'López', 'Morales', 'Navarro'], cities: ['Madrid, Spain', 'Barcelona, Spain', 'Mexico City, Mexico', 'Buenos Aires, Argentina', 'Bogotá, Colombia'], langs: ['Spanish'] },
  german: { n: 4, first: ['Lukas', 'Lena', 'Felix', 'Johanna', 'Maximilian', 'Katrin'], last: ['Müller', 'Schneider', 'Fischer', 'Becker', 'Hoffmann', 'Wagner'], cities: ['Berlin, Germany', 'Munich, Bavaria, Germany', 'Zurich, Switzerland', 'Vienna, Austria'], langs: ['German'] },
  dutch: { n: 3, first: ['Daan', 'Sanne', 'Joris', 'Femke', 'Bram'], last: ['de Vries', 'Bakker', 'Visser', 'Jansen', 'van Dijk'], cities: ['Amsterdam, North Holland, Netherlands', 'Utrecht, Netherlands', 'Eindhoven, North Brabant, Netherlands', 'Ghent, Belgium'], langs: ['Dutch'] },
  french: { n: 3, first: ['Camille', 'Hugo', 'Léa', 'Antoine', 'Manon'], last: ['Dubois', 'Moreau', 'Laurent', 'Girard', 'Lefèvre'], cities: ['Paris, France', 'Lyon, France', 'Montreal, Quebec, Canada'], langs: ['French'] },
  italian: { n: 2, first: ['Giulia', 'Marco', 'Chiara', 'Luca'], last: ['Rossi', 'Bianchi', 'Romano', 'Ferrari'], cities: ['Milan, Italy', 'Turin, Italy'], langs: ['Italian'] },
  polish: { n: 2, first: ['Kasia', 'Piotr', 'Agnieszka', 'Tomasz'], last: ['Kowalski', 'Nowak', 'Wiśniewska', 'Zieliński'], cities: ['Warsaw, Poland', 'Kraków, Poland'], langs: ['Polish'] },
  nordic: { n: 3, first: ['Astrid', 'Erik', 'Freya', 'Lars', 'Ingrid'], last: ['Andersson', 'Johansen', 'Nielsen', 'Lindqvist', 'Virtanen'], cities: ['Stockholm, Sweden', 'Copenhagen, Denmark', 'Oslo, Norway', 'Helsinki, Finland'], langs: ['Swedish'] },
  arab: { n: 3, first: ['Omar', 'Layla', 'Yousef', 'Nour', 'Karim'], last: ['Haddad', 'Mansour', 'Khalil', 'Saleh', 'Nasser'], cities: ['Dubai, United Arab Emirates', 'Amman, Jordan', 'Cairo, Egypt'], langs: ['Arabic'] },
  turkish: { n: 2, first: ['Elif', 'Emre', 'Zeynep', 'Mert'], last: ['Yılmaz', 'Demir', 'Şahin', 'Aydın'], cities: ['Istanbul, Türkiye'], langs: ['Turkish'] },
  persian: { n: 2, first: ['Darius', 'Shirin', 'Arash', 'Leila'], last: ['Rahimi', 'Tehrani', 'Karimi', 'Moradi'], cities: ['Toronto, Ontario, Canada', 'Berlin, Germany'], langs: ['Persian'] },
  vietnamese: { n: 2, first: ['Linh', 'Minh', 'Thao', 'Quang'], last: ['Nguyen', 'Tran', 'Pham', 'Le'], cities: ['Ho Chi Minh City, Vietnam', 'Hanoi, Vietnam'], langs: ['Vietnamese'] },
  seAsia: { n: 3, first: ['Putri', 'Andre', 'Maria', 'Rizal', 'Bea'], last: ['Santoso', 'Wijaya', 'Reyes', 'Dela Cruz', 'Halim'], cities: ['Jakarta, Indonesia', 'Manila, Philippines', 'Kuala Lumpur, Malaysia'], langs: ['Indonesian'] },
  ukrainian: { n: 2, first: ['Oksana', 'Dmytro', 'Iryna', 'Andriy'], last: ['Shevchenko', 'Kovalenko', 'Bondarenko', 'Tkachenko'], cities: ['Kyiv, Ukraine', 'Lviv, Ukraine'], langs: ['Ukrainian'] },
  greek: { n: 1, first: ['Eleni', 'Nikos'], last: ['Papadopoulos', 'Georgiou'], cities: ['Athens, Greece'], langs: ['Greek'] },
};
export const PHONES = { ios: ['iPhone 17 Pro', 'iPhone 17', 'iPhone 16 Pro', 'iPhone 16', 'iPhone 15 Pro', 'iPhone Air'], android: ['Pixel 10 Pro', 'Pixel 9', 'Galaxy S25', 'Galaxy S25 Ultra', 'OnePlus 13', 'Nothing Phone (3)'] };

// ---------------------------------------------------------------------------- time

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const EVENT_START = Date.parse('2026-12-02T08:00:00Z');
/** A daytime moment (07:30-18:30 UTC) between `from` and `to`. */
function dayTime(from: number, to: number): number {
  for (let i = 0; i < 200; i++) {
    const t = from + rnd() * (to - from);
    const h = new Date(t).getUTCHours() + new Date(t).getUTCMinutes() / 60;
    if (h >= 7.5 && h <= 18.5) return Math.floor(t);
  }
  return Math.floor(from + rnd() * (to - from));
}

// ---------------------------------------------------------------------------- graph builder

type Props = Record<string, unknown>;
type NodeRec = { labels: string[]; id: string; props: Props; owners: Set<string>; existing: boolean; at: number };
type RelRec = { type: string; start: string; end: string; props: Props; owners: Set<string>; at: number };

const VERSION_PLACEHOLDER = -1;
class Builder {
  nodes = new Map<string, NodeRec>();
  rels = new Map<string, RelRec>();
  constructor(private readonly existing: Set<string>) {}
  node(labels: string[], id: string, props: Props, owner: string, at: number): string {
    const rec = this.nodes.get(id) ?? { labels, id, props, owners: new Set<string>(), existing: this.existing.has(id), at };
    rec.owners.add(owner);
    rec.at = Math.min(rec.at, at);
    this.nodes.set(id, rec);
    return id;
  }
  keyed(label: string, name: string, owner: string, at: number): string {
    const key = name.toLowerCase();
    return this.node([label], `${label}:${key}`, { key, name }, owner, at);
  }
  rel(type: string, start: string, end: string, owner: string, at: number, props: Props = {}): void {
    const id = relationshipCanonicalId(start, type, end);
    const rec = this.rels.get(id) ?? { type, start, end, props, owners: new Set<string>(), at };
    rec.owners.add(owner);
    this.rels.set(id, rec);
  }
}

type Person = {
  uid: string; owner: string; personId: string; name: string; email: string; persona: Persona; second: Persona | null;
  location: string; joinedAt: number; deviceId: string; skills: string[]; interests: string[]; languages: string[];
};

function weightedPersona(): Persona {
  const total = PERSONA_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [p, w] of PERSONA_WEIGHTS) if ((r -= w) <= 0) return p;
  return 'ai';
}

function buildPeople(b: Builder): { people: Person[]; system: Props[] } {
  const people: Person[] = [];
  const system: Props[] = [];
  const usedNames = new Set<string>();
  const regionList = Object.entries(REGIONS).flatMap(([key, r]) => Array.from({ length: r.n }, () => key));
  if (regionList.length !== DEMO_PEOPLE) throw new Error(`regions add up to ${regionList.length}, expected ${DEMO_PEOPLE}`);
  for (const regionKey of regionList) {
    const region = REGIONS[regionKey]!;
    let name = '';
    for (let i = 0; i < 100 && (!name || usedNames.has(name)); i++) name = `${pick(region.first)} ${pick(region.last)}`;
    usedNames.add(name);
    const persona = weightedPersona();
    const second = chance(0.55) ? weightedPersona() : null;
    const uid = firebaseUid();
    const owner = ownerKey(uid);
    const personId = `${slug(name)}-${hex(6)}`;
    const email = `${slug(name).replace(/-/g, '.')}@${DEMO_DOMAIN}`;
    const location = pick(region.cities);
    const joinedAt = dayTime(Date.parse('2026-12-01T09:00:00Z'), NOW - 45 * 60_000);
    const at = joinedAt + int(5, 90) * 1000;
    const role = pick(ROLES[persona]);
    const company = pick(COMPANIES);
    const headline = chance(0.12) ? `${role} · Independent consultant` : `${role} at ${company}`;

    b.node(['Person'], personId, {
      name, email, headline, location, ownerUid: uid,
      linkedinUrl: `https://www.linkedin.com/in/${slug(name)}-demo`,
    }, owner, at);

    const skills = [...new Set([
      ...zipfSample(SKILLS[persona], int(3, 6)),
      ...(second && second !== persona ? zipfSample(SKILLS[second], int(1, 2)) : []),
    ])];
    const interests = [...new Set([
      ...zipfSample(INTERESTS[persona], int(3, 5)),
      ...(second && second !== persona ? zipfSample(INTERESTS[second], int(1, 2)) : []),
      ...(chance(0.08) ? [pick(RARE_INTERESTS)] : []),
    ])];
    const languages = [...new Set(['English', ...region.langs.slice(0, 1), ...(chance(0.25) ? [pick(['Spanish', 'French', 'German', 'Dutch', 'Mandarin'])] : [])])];

    for (const s of skills) b.rel('HAS_SKILL', personId, b.keyed('Skill', s, owner, at), owner, at);
    for (const i of interests) b.rel('INTERESTED_IN', personId, b.keyed('Interest', i, owner, at), owner, at);
    languages.forEach((l, idx) => {
      // English first; for non-English regions the second language is the native one.
      const proficiency = regionKey === 'english' ? (idx === 0 ? 'Native or Bilingual' : 'Limited Working') : idx === 1 ? 'Native or Bilingual' : idx === 0 ? 'Full Professional' : 'Limited Working';
      b.rel('SPEAKS', personId, b.keyed('Language', l, owner, at), owner, at, { proficiency });
    });
    for (const t of zipfSample(TARGETS, int(1, 2), 0.6)) b.rel('HAS_TARGET', personId, b.keyed('Target', t, owner, at), owner, at);
    if (!headline.includes('Independent')) {
      const start = `${int(2018, 2026)}-${String(int(1, 12)).padStart(2, '0')}`;
      b.rel('WORKED_AT', personId, b.keyed('Company', company, owner, at), owner, at, { current: true, start: start > '2026-11' ? '2026-01' : start });
    }

    const platform = chance(0.68) ? 'ios' : 'android';
    const deviceId = randomUUID();
    people.push({ uid, owner, personId, name, email, persona, second, location, joinedAt, deviceId, skills, interests, languages });
    system.push({
      since: iso(joinedAt),
      user: { uid, email, emailVerified: true, createdAt: iso(joinedAt), lastSeenAt: iso(dayTime(joinedAt, NOW - 60_000)), personId },
      device: {
        deviceId, ownerUid: uid, name: pick(PHONES[platform]), platform, appVersion: '1.0.0', active: true,
        registeredAt: iso(joinedAt + 2000), lastSeenAt: iso(dayTime(joinedAt, NOW - 60_000)), lastSequence: joinedAt + int(1, 9) * 1000,
        lastPushedVersion: VERSION_PLACEHOLDER,
      },
    });
  }

  // Exactly MAARTEN_OVERLAP graph-minded people share one of the real user's interests.
  const graphy = people.filter((p) => p.persona === 'graph' || p.second === 'graph');
  for (const [i, p] of graphy.slice(0, MAARTEN_OVERLAP).entries()) {
    const id = REAL_USER_INTERESTS[i % 3 === 2 ? 1 : 0]!;
    const name = id.slice('Interest:'.length);
    b.node(['Interest'], id, { key: name, name }, p.owner, p.joinedAt);
    b.rel('INTERESTED_IN', p.personId, id, p.owner, p.joinedAt);
    p.interests.push(name);
  }
  return { people, system };
}

export const TITLES = [
  (t: string) => `${t} deep-dive`, (t: string) => `Coffee chat: ${t}`, (t: string) => `${t} — lessons learned`,
  (t: string) => `Whiteboard session on ${t}`, (t: string, u: string) => `${t} × ${u}`, (t: string) => `Hallway track: ${t}`,
  (t: string) => `Lunch & learn: ${t}`, (t: string) => `Pairing on ${t}`, (t: string) => `${t} roundtable`,
  (t: string, u: string) => `From ${t} to ${u}`, (t: string) => `${t} in production`, (t: string) => `Demo swap: ${t}`,
];

type MeetingRec = { id: string; attendees: Person[] };
function buildMeetings(b: Builder, people: Person[]): MeetingRec[] {
  const byPersona = new Map<Persona, Person[]>();
  for (const p of people) byPersona.set(p.persona, [...(byPersona.get(p.persona) ?? []), p]);
  // Some people are much more social than others.
  const social = people.map((p) => ({ p, w: 0.3 + rnd() * rnd() * 3 }));
  const socialPick = () => {
    let r = rnd() * social.reduce((s, x) => s + x.w, 0);
    return (social.find((x) => (r -= x.w) <= 0) ?? social[0]!).p;
  };
  const meetings: MeetingRec[] = [];
  for (let m = 0; m < MEETINGS; m++) {
    const organiser = socialPick();
    const size = pick([2, 2, 2, 3, 3, 3, 4, 4, 5, 6]);
    const attendees = new Set<Person>([organiser]);
    while (attendees.size < size) attendees.add(chance(0.65) ? pick(byPersona.get(organiser.persona)!) : socialPick());
    const group = [...attendees];
    const startedAt = dayTime(Math.max(EVENT_START, ...group.map((p) => p.joinedAt)) + 10 * 60_000, NOW - 20 * 60_000);
    const durationMs = int(6, 48) * 60_000 + int(0, 59_000);
    const endedAt = startedAt + durationMs;
    // Topics: mostly what the attendees care about, ranked by how much they came up.
    const pool = new Map<string, number>();
    for (const p of group) for (const i of p.interests) pool.set(i, (pool.get(i) ?? 0) + 1);
    for (const i of INTERESTS[organiser.persona].slice(0, 6)) pool.set(i, (pool.get(i) ?? 0) + 0.5);
    for (const i of REAL_USER_INTERESTS) pool.delete(i.slice('Interest:'.length));
    const ranked = [...pool.entries()].map(([i, w]) => ({ i, w: w * (0.5 + rnd()) })).sort((a, b) => b.w - a.w);
    const topics = ranked.slice(0, int(2, 5)).map((x) => x.i);
    const title = pick(TITLES)(topics[0]!, topics[1] ?? topics[0]!);
    const id = `${organiser.personId}:meeting:${Math.floor(startedAt / 1000).toString(36)}-${hex(6)}`;
    const at = endedAt + int(20, 300) * 1000;
    for (const p of group) {
      b.node(['Meeting'], id, { title, startedAt: iso(startedAt), endedAt: iso(endedAt), durationMs, languages: ['en'] }, p.owner, at);
      b.rel('ATTENDED', p.personId, id, p.owner, at);
      topics.forEach((t, idx) =>
        b.rel('DISCUSSED', id, `Interest:${t.toLowerCase()}`, p.owner, at, { rank: idx + 1, frequency: Math.max(1, 6 - idx + int(-1, 2)), depth: int(1, 5) }),
      );
    }
    b.rel('ORGANISED', organiser.personId, id, organiser.owner, at);
    for (const t of topics) b.keyed('Interest', t, organiser.owner, at);
    meetings.push({ id, attendees: group });
  }
  return meetings;
}

// ---------------------------------------------------------------------------- matches

type MatchPlan = { a: Person; b: Person; skillIds: string[]; interestIds: string[]; languageIds: string[]; score: number; met: boolean };
function planMatches(people: Person[], meetings: MeetingRec[]): MatchPlan[] {
  const together = new Set<string>();
  for (const m of meetings) for (const x of m.attendees) for (const y of m.attendees) if (x.uid < y.uid) together.add(`${x.uid}|${y.uid}`);
  const ids = (label: string, list: string[]) => list.map((s) => `${label}:${s.toLowerCase()}`);
  const candidates: Array<MatchPlan & { w: number }> = [];
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) {
      const [a, b] = [people[i]!, people[j]!].sort((x, y) => (x.uid < y.uid ? -1 : 1)) as [Person, Person];
      const inter = <T>(x: T[], y: T[]) => x.filter((v) => y.includes(v)).sort();
      const skillIds = inter(ids('Skill', a.skills), ids('Skill', b.skills));
      const interestIds = inter(ids('Interest', a.interests), ids('Interest', b.interests));
      if (skillIds.length + interestIds.length === 0) continue;
      const languageIds = inter(ids('Language', a.languages), ids('Language', b.languages));
      const score = skillIds.length + interestIds.length + languageIds.length;
      const met = together.has(`${a.uid}|${b.uid}`);
      candidates.push({ a, b, skillIds, interestIds, languageIds, score, met, w: Math.pow(score, 2.2) * (met ? 6 : 1) });
    }
  }
  const chosen: MatchPlan[] = [];
  const total = () => candidates.reduce((s, c) => s + c.w, 0);
  let sum = total();
  while (chosen.length < MATCHES && candidates.length) {
    let r = rnd() * sum;
    let idx = candidates.findIndex((c) => (r -= c.w) <= 0);
    if (idx < 0) idx = candidates.length - 1;
    const [c] = candidates.splice(idx, 1);
    sum -= c!.w;
    chosen.push(c!);
  }
  return chosen;
}

function writeMatches(sqlite: DatabaseSync, plans: MatchPlan[]): Array<{ a: string; b: string; since: string }> {
  const accepted: Array<{ a: string; b: string; since: string }> = [];
  const insMatch = sqlite.prepare(`INSERT INTO matches (id, uid_a, uid_b, pair_key, shared_skill_ids, shared_interest_ids, shared_language_ids, score,
    decision_a, decided_at_a, decision_b, decided_at_b, created_at, accepted_at, met_at, met_reported_a, met_reported_b)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insEvent = sqlite.prepare('INSERT INTO match_events (match_id, event, uid, device_id, notification, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const events: Array<[string, string, string | null, string | null, string | null, string | null, number]> = [];
  for (const p of plans) {
    const id = randomUUID();
    const created = dayTime(Math.max(p.a.joinedAt, p.b.joinedAt) + 60_000, NOW - 5 * 60_000);
    const ev = (event: string, at: number, who?: Person, notification?: string) =>
      events.push([id, event, who?.uid ?? null, who && notification ? who.deviceId : null, notification ?? null, null, at]);
    ev('MATCH_CREATED', created);
    for (const who of [p.a, p.b]) ev('NOTIFICATION_SENT', created + 800, who, 'MATCH_FOUND');
    for (const who of [p.a, p.b]) ev('NOTIFICATION_RECEIVED', created + int(2, 40) * 1000, who, 'MATCH_FOUND');

    const roll = rnd();
    const fate = p.met ? (roll < 0.8 ? 'met' : roll < 0.93 ? 'accepted' : 'pending') : roll < 0.38 ? 'met' : roll < 0.62 ? 'accepted' : roll < 0.86 ? 'pending' : 'declined';
    const tA = created + int(1, 50) * 60_000;
    const tB = tA + int(1, 70) * 60_000;
    let decA = 'PENDING', decB = 'PENDING', atA: number | null = null, atB: number | null = null, acc: number | null = null, met: number | null = null, mA: number | null = null, mB: number | null = null;
    const [first, second] = chance(0.5) ? (['a', 'b'] as const) : (['b', 'a'] as const);
    const set = (side: 'a' | 'b', d: string, t: number) => (side === 'a' ? ((decA = d), (atA = t)) : ((decB = d), (atB = t)));
    if (fate === 'pending') { if (chance(0.6) && tA < NOW) set(first, 'ACCEPTED', tA); }
    else if (fate === 'declined') { if (tA < NOW) set(first, 'DECLINED', tA); }
    else if (tB < NOW) {
      set(first, 'ACCEPTED', tA); set(second, 'ACCEPTED', tB); acc = tB;
      const t3 = tB + int(10, 240) * 60_000;
      if (fate === 'met' && t3 + 60_000 < NOW) { mA = t3; mB = t3 + int(1, 50) * 1000; met = mB; }
    } else if (tA < NOW) set(first, 'ACCEPTED', tA);
    const who = (side: 'a' | 'b') => (side === 'a' ? p.a : p.b);
    for (const [side, d, t] of [['a', decA, atA], ['b', decB, atB]] as const) if (t !== null) ev(d, t, who(side));
    if (acc !== null) {
      ev('MATCH_REVEALED', acc);
      for (const w of [p.a, p.b]) ev('NOTIFICATION_SENT', acc + 700, w, 'MATCH_ACCEPTED');
      accepted.push({ a: p.a.personId, b: p.b.personId, since: iso(acc) });
    }
    if (met !== null) { ev('MET_REPORTED', mA!, p.a); ev('MET_REPORTED', mB!, p.b); ev('MET_CONFIRMED', mB!); }
    const t = (v: number | null) => (v === null ? null : iso(v));
    insMatch.run(id, p.a.uid, p.b.uid, `${p.a.uid}|${p.b.uid}`, JSON.stringify(p.skillIds), JSON.stringify(p.interestIds), JSON.stringify(p.languageIds), p.score,
      decA, t(atA), decB, t(atB), iso(created), t(acc), t(met), t(mA), t(mB));
  }
  // The log is append-only: insert in time order so ids grow with time.
  events.sort((x, y) => x[6] - y[6]);
  for (const e of events) insEvent.run(e[0], e[1], e[2], e[3], e[4], e[5], iso(e[6]));
  return accepted;
}

// ---------------------------------------------------------------------------- main

function main(): void {
  const db = Database.open(RELATE_PATH);
  const conn = db.connect();
  const q = (cypher: string, params: Record<string, unknown> = {}) => conn.query(cypher, params as never);
  const count = (cypher: string, params: Record<string, unknown> = {}) => Number((q(cypher, params).rows[0] as { n: number }).n);

  conn.begin();
  try {
    // 1. Old test data: knowledge nobody owns, and the records of the retired sync protocol.
    const orphans = count('MATCH (n:Knowledge) WHERE n.bb_owners IS NULL OR size(n.bb_owners) = 0 DETACH DELETE n RETURN count(*) AS n');
    const legacy = count('MATCH (n) WHERE n:SystemDevice OR n:SystemSyncBatch OR n:SystemLocalId DETACH DELETE n RETURN count(*) AS n');

    // 2. Earlier demo runs.
    const demoUids = (q('MATCH (u:SystemUser) WHERE u.email ENDS WITH $d RETURN u.uid AS uid', { d: `@${DEMO_DOMAIN}` }).rows as { uid: string }[]).map((r) => r.uid);
    const demoOwners = demoUids.map(ownerKey);
    if (demoUids.length) {
      q('MATCH (u:SystemUser)-[:SYSTEM_OWNS]->(d:Device) WHERE u.uid IN $uids DETACH DELETE d', { uids: demoUids });
      q('MATCH (u:SystemUser) WHERE u.uid IN $uids DETACH DELETE u', { uids: demoUids });
      q('MATCH ()-[r]->() WHERE r.bb_owners IS NOT NULL AND any(o IN r.bb_owners WHERE o IN $owners) SET r.bb_owners = [o IN r.bb_owners WHERE NOT o IN $owners]', { owners: demoOwners });
      q('MATCH ()-[r]->() WHERE r.bb_owners IS NOT NULL AND size(r.bb_owners) = 0 DELETE r');
      q('MATCH (n:Knowledge) WHERE any(o IN n.bb_owners WHERE o IN $owners) SET n.bb_owners = [o IN n.bb_owners WHERE NOT o IN $owners]', { owners: demoOwners });
      q('MATCH (n:Knowledge) WHERE size(n.bb_owners) = 0 DETACH DELETE n');
    }
    q('MATCH (:Knowledge)-[r:MATCHED_WITH]->(:Knowledge) DELETE r');
    console.log(`Removed ${orphans} unowned knowledge nodes, ${legacy} legacy system records, ${demoUids.length} earlier demo accounts.`);

    // 3. The demo graph.
    const vrow = q('MATCH (:SystemBrain {brainId: $b})-[:SYSTEM_HAS_VERSION]->(v) RETURN v.version AS v', { b: BRAIN_ID }).rows[0] as { v: number } | undefined;
    if (!vrow) throw new Error(`Brain ${BRAIN_ID} not found`);
    const version = Number(vrow.v) + 1;
    const existing = new Set((q('MATCH (n:Knowledge) RETURN n.bb_id AS id').rows as { id: string }[]).map((r) => r.id));
    const b = new Builder(existing);
    const { people, system } = buildPeople(b);
    const meetings = buildMeetings(b, people);

    const nowIso = iso(NOW);
    const byLabel = new Map<string, Props[]>();
    let added = 0;
    for (const n of b.nodes.values()) {
      if (n.existing) {
        q('MATCH (n:Knowledge {bb_id: $id}) SET n.bb_owners = n.bb_owners + [o IN $owners WHERE NOT o IN n.bb_owners]', { id: n.id, owners: [...n.owners] });
        continue;
      }
      const at = iso(n.at);
      const row = { ...n.props, bb_id: n.id, bb_hash: contentHash(n.labels, n.props), bb_owners: [...n.owners], bb_createdAt: at, bb_updatedAt: at, bb_createdVersion: version, bb_version: version };
      const key = n.labels.join(':');
      byLabel.set(key, [...(byLabel.get(key) ?? []), row]);
      added++;
    }
    for (const [labels, rows] of byLabel) {
      for (let i = 0; i < rows.length; i += 500) q(`UNWIND $rows AS row CREATE (n:Knowledge:${labels}) SET n = row`, { rows: rows.slice(i, i + 500) });
    }
    const byType = new Map<string, Props[]>();
    for (const [id, r] of b.rels) {
      const at = iso(r.at);
      byType.set(r.type, [...(byType.get(r.type) ?? []), { s: r.start, e: r.end, props: { ...r.props, bb_id: id, bb_owners: [...r.owners], bb_createdAt: at, bb_updatedAt: at, bb_createdVersion: version, bb_version: version } }]);
    }
    for (const [type, rows] of byType) {
      for (let i = 0; i < rows.length; i += 500) {
        q(`UNWIND $rows AS row MATCH (a:Knowledge {bb_id: row.s}), (b:Knowledge {bb_id: row.e}) CREATE (a)-[r:${type}]->(b) SET r = row.props`, { rows: rows.slice(i, i + 500) });
      }
    }
    for (const s of system) (s.device as Props).lastPushedVersion = version;
    q(`UNWIND $rows AS row
       MATCH (brain:SystemBrain {brainId: $b})
       MATCH (p:Knowledge {bb_id: row.user.personId})
       CREATE (u:SystemUser) SET u = row.user
       CREATE (u)-[:SYSTEM_MEMBER_OF {since: row.since}]->(brain)
       CREATE (d:Device) SET d = row.device
       CREATE (u)-[:SYSTEM_OWNS]->(d)
       CREATE (p)-[:REGISTERED]->(d)`, { rows: system, b: BRAIN_ID });
    q('MATCH (:SystemBrain {brainId: $b})-[:SYSTEM_HAS_VERSION]->(v) SET v.version = $version, v.updatedAt = $now', { b: BRAIN_ID, version, now: nowIso });

    // 4. Matches (SQLite) and the MATCHED_WITH links of accepted ones (graph).
    const sqlite = new DatabaseSync(SQLITE_PATH);
    sqlite.exec('PRAGMA journal_mode = WAL');
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      sqlite.exec('DELETE FROM match_messages; DELETE FROM match_events; DELETE FROM matches; DELETE FROM meetup_members; DELETE FROM meetup_events; DELETE FROM meetup_groups;');
      sqlite.exec("UPDATE resource_slots SET status = 'AVAILABLE', booking_kind = NULL, booking_id = NULL");
      sqlite.exec("DELETE FROM sqlite_sequence WHERE name IN ('match_events', 'match_messages', 'meetup_events')");
      const accepted = writeMatches(sqlite, planMatches(people, meetings));
      q('UNWIND $rows AS row MATCH (p:Knowledge {bb_id: row.a}), (o:Knowledge {bb_id: row.b}) CREATE (p)-[:MATCHED_WITH {since: row.since}]->(o)', { rows: accepted });
      conn.commit();
      sqlite.exec('COMMIT');
    } catch (err) {
      sqlite.exec('ROLLBACK');
      throw err;
    } finally {
      sqlite.close();
    }
    console.log(`Added ${people.length} people, ${added} knowledge nodes, ${b.rels.size} relationships, ${meetings.length} meetings at graph version ${version}.`);
  } catch (err) {
    try { conn.rollback(); } catch { /* already finished */ }
    throw err;
  }
  db.checkpoint();
}

// Seed only when run directly, not when another demo script imports the vocabulary.
if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) main();
