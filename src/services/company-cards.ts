import type { AgentMemory, CompanyRelation } from './agent-memory.js';
import type { Tx } from './database.js';

/** A company with attendees who work there now. */
export interface AttendingCompany {
  companyId: string;
  uids: string[];
}

/** Most people of one other company offered to a person, so nobody is flooded by a large delegation. */
const MAX_PER_COMPANY = 2;

/** Companies where at least one attendee holds a current role. */
export async function attendingCompanies(tx: Tx): Promise<AttendingCompany[]> {
  const rows = await tx.query<{ companyId: string; uid: string }>(
    `MATCH (u:SystemUser)
     MATCH (:Knowledge {bb_id: u.personId})-[:HELD]->(r:Role)-[:AT]->(c:Company) WHERE r.current = true
     RETURN DISTINCT c.bb_id AS companyId, u.uid AS uid`,
  );
  const byCompany = new Map<string, string[]>();
  for (const row of rows) byCompany.set(row.companyId, [...(byCompany.get(row.companyId) ?? []), row.uid]);
  return [...byCompany.entries()].map(([companyId, uids]) => ({ companyId, uids: uids.sort() })).sort((a, b) => a.companyId.localeCompare(b.companyId));
}

/** How the companies of two people belong together, by the links the agent saved. Colleagues never count. */
export function relationsBetween(
  companies: AttendingCompany[],
  links: { a: string; b: string; relation: CompanyRelation }[],
  uidA: string,
  uidB: string,
): CompanyRelation[] {
  const of = (uid: string) => companies.filter((company) => company.uids.includes(uid)).map((company) => company.companyId);
  const [mine, theirs] = [of(uidA), of(uidB)];
  if (mine.some((id) => theirs.includes(id))) return [];
  const found = links.filter((link) => (mine.includes(link.a) && theirs.includes(link.b)) || (mine.includes(link.b) && theirs.includes(link.a)));
  return [...new Set(found.map((link) => link.relation))].sort();
}

export interface CompanyCandidate {
  uid: string;
  reasons: string[];
}

const REASON: Record<CompanyRelation, string> = {
  similar: "P's company and this person's company work in the same field. Is this person a good contact to compare notes with (similarCompanyStrength)?",
  services: "P's company and this person's company fit together: one offers what the other uses. Is this person the right contact for that (companyServiceStrength)?",
};

/** People at another company that belongs together with this person's company. The agent decides if they are the right contact. */
export async function companyCandidates(tx: Tx, memory: AgentMemory, uid: string): Promise<CompanyCandidate[]> {
  const companies = await attendingCompanies(tx);
  const mine = companies.filter((company) => company.uids.includes(uid));
  if (mine.length === 0) return [];
  const links = await memory.companyLinks();
  const colleagues = new Set(mine.flatMap((company) => company.uids));
  const out = new Map<string, string[]>();
  for (const other of companies) {
    if (mine.some((company) => company.companyId === other.companyId)) continue;
    const people = other.uids.filter((person) => !colleagues.has(person)).slice(0, MAX_PER_COMPANY);
    for (const person of people) {
      const relations = relationsBetween(companies, links, uid, person);
      if (relations.length > 0) out.set(person, relations.map((relation) => REASON[relation]));
    }
  }
  return [...out.entries()].map(([person, reasons]) => ({ uid: person, reasons }));
}
