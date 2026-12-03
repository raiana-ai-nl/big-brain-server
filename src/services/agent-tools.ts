import { pairKeyOf, type AgentMemory, type Topic } from './agent-memory.js';
import { attendingCompanies, relationsBetween, type AttendingCompany } from './company-cards.js';
import type { DatabaseService, Tx } from './database.js';
import { fieldTopicId, type MatchingService } from './matching.js';

export const MAX_DESCRIPTION = 240;
const MAX_SIMILAR = 5;
const MAX_NAMES_PER_RUN = 40;

/** What a tool answers when it will not do what it was asked: the agent reads the reason and tries again. */
export interface Refusal {
  error: string;
}
const refuse = (error: string): Refusal => ({ error });

/** A meetup table of one run, by the code the model sees ("T1"). */
export interface TableRef {
  groupId: string;
  subject: string;
  alsoCovers: string[];
  memberUids: string[];
}

/** The people of one run, by the code the model sees ("P", "C1"). The model never gets an account id or a name. */
export type Refs = Map<string, string>;

export interface ToolboxDeps {
  db: DatabaseService;
  memory: AgentMemory;
  matching: MatchingService;
  model: string;
}

interface PrivateWords {
  /** The person's name, their companies and their schools: none of them may appear in a description. */
  words: string[];
}

const emails = /[\w.+-]+@[\w-]+\.[\w.-]+/g;
const links = /\b(?:https?:\/\/|www\.)\S+/gi;

/** Removes the person's own name, email addresses and links from free text before the model sees it. */
function scrub(text: string | null, name: string | null): string | null {
  if (!text) return null;
  let out = text.replace(emails, '[email]').replace(links, '[link]');
  for (const part of (name ?? '').split(/\s+/).filter((p) => p.length >= 3)) out = out.replaceAll(new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[name]');
  return out;
}

const text = (list: (string | null)[]) => list.filter((s): s is string => typeof s === 'string' && s.trim() !== '').sort();

/**
 * Everything the agent can do, as plain functions: fixed reads of the Big Brain graph, and reads and writes of its
 * own memory. The agent has no other way to reach either store. The write functions check what they are given.
 */
export class Toolbox {
  constructor(
    private readonly deps: ToolboxDeps,
    private readonly refs: Refs,
    /** Why code picked each candidate, by ref. */
    private readonly reasons: Map<string, string[]> = new Map(),
    private readonly tables: Map<string, TableRef> = new Map(),
    /** The companies of this run, by code ("K1"). */
    private readonly companies: Map<string, AttendingCompany> = new Map(),
  ) {}

  private uid(ref: string): string | undefined {
    return this.refs.get(ref.trim().toUpperCase());
  }

  // ---- Big Brain graph: read only -----------------------------------------

  /** A person's professional profile, without anything that says who they are. */
  async getProfile(ref: string): Promise<object | Refusal> {
    const uid = this.uid(ref);
    if (!uid) return refuse(`Unknown person "${ref}". Use one of: ${[...this.refs.keys()].join(', ')}`);
    return this.profile(uid, ref);
  }

  private profile(uid: string, ref: string): Promise<object | Refusal> {
    return this.deps.db.read('agent.profile', async (tx) => {
      const person = await tx.one<{ name: string | null; headline: string | null; summary: string | null }>(
        'MATCH (u:SystemUser {uid: $uid}) MATCH (p:Knowledge {bb_id: u.personId}) RETURN p.name AS name, p.headline AS headline, p.summary AS summary',
        { uid },
      );
      if (!person) return refuse(`${ref} has no profile yet`);
      const of = (pattern: string, returns: string) => tx.query(`MATCH (u:SystemUser {uid: $uid}) MATCH (p:Knowledge {bb_id: u.personId})${pattern} RETURN ${returns}`, { uid });
      const names = async (pattern: string) => text((await of(pattern, 'n.name AS name')).map((row) => row.name as string | null));
      const roles = await of('-[:HELD]->(r:Role) OPTIONAL MATCH (r)-[:AT]->(c:Company)', 'r.title AS title, r.current AS current, r.dates AS dates, c.name AS company, r.order AS position ORDER BY position');
      const studies = await of('-[:STUDIED]->(s:Study) OPTIONAL MATCH (s)-[:AT]->(c:School)', 's.degree AS degree, s.field AS field, c.name AS school');
      return {
        ref,
        headline: scrub(person.headline, person.name),
        summary: scrub(person.summary, person.name)?.slice(0, 1500) ?? null,
        roles: roles.map((r) => ({ title: r.title ?? null, company: r.company ?? null, current: r.current === true, dates: r.dates ?? null })),
        studies: studies.map((s) => ({ degree: s.degree ?? null, field: s.field ?? null, school: s.school ?? null })),
        skills: await names('-[:HAS_SKILL]->(n:Skill)'),
        interests: await names('-[:INTERESTED_IN]->(n:Interest)'),
        targets: await names('-[:HAS_TARGET]->(n:Target)'),
      };
    });
  }

  /** What code already found for the pair. */
  async sharedBetween(refA: string, refB: string): Promise<object | Refusal> {
    const [a, b] = [this.uid(refA), this.uid(refB)];
    if (!a || !b || a === b) return refuse(`Give two different people out of: ${[...this.refs.keys()].join(', ')}`);
    return this.deps.db.read('agent.shared', async (tx) => {
      const shared = (await this.deps.matching.findCandidates(tx, a)).find((candidate) => candidate.uid === b);
      const names = async (ids: string[]) =>
        text((await tx.query<{ name: string | null }>('UNWIND $ids AS id MATCH (n:Knowledge {bb_id: id}) RETURN n.name AS name', { ids })).map((row) => row.name));
      return {
        sharedSkills: await names(shared?.skillIds ?? []),
        sharedInterests: await names(shared?.interestIds ?? []),
        sharedLanguages: await names(shared?.languageIds ?? []),
        sameSchool: (shared?.schoolIds.length ?? 0) > 0,
        sharedFieldsOfStudy: shared?.fields ?? [],
        similar: (shared?.similar ?? []).map(([ofA, ofB]) => ({ [refA]: ofA, [refB]: ofB })),
        companies: await this.companyFit(tx, a, b, refA, refB),
        whyPicked: [...(this.reasons.get(refA.toUpperCase()) ?? []), ...(this.reasons.get(refB.toUpperCase()) ?? [])],
      };
    });
  }

  /** How the two people's companies belong together, with what each company does. Null for colleagues and unrelated companies. */
  private async companyFit(tx: Tx, a: string, b: string, refA: string, refB: string): Promise<object | null> {
    const attending = await attendingCompanies(tx);
    const relations = relationsBetween(attending, await this.deps.memory.companyLinks(), a, b);
    if (relations.length === 0) return null;
    const cards = await this.deps.memory.companyCards();
    const cardOf = (uid: string) =>
      cards.filter((card) => attending.some((company) => company.companyId === card.companyId && company.uids.includes(uid))).map(({ domains, offers, serves }) => ({ domains, offers, serves }));
    return { relation: relations, [`companyOf${refA}`]: cardOf(a), [`companyOf${refB}`]: cardOf(b) };
  }

  // ---- Companies ----------------------------------------------------------

  /** What the attendees who work at a company say about their work. No names, and not the company's name. */
  async getCompanyProfileText(companyRef: string): Promise<object | Refusal> {
    const company = this.companies.get(companyRef.trim().toUpperCase());
    if (!company) return refuse(`Unknown company "${companyRef}". Use one of: ${[...this.companies.keys()].join(', ')}`);
    const rows = await this.deps.db.read('agent.company-text', (tx) =>
      tx.query<{ name: string | null; headline: string | null; summary: string | null; title: string | null }>(
        `MATCH (u:SystemUser) WHERE u.uid IN $uids
         MATCH (p:Knowledge {bb_id: u.personId})-[:HELD]->(r:Role)-[:AT]->(:Company {bb_id: $companyId}) WHERE r.current = true
         RETURN p.name AS name, p.headline AS headline, p.summary AS summary, r.title AS title`,
        { uids: company.uids.slice(0, 6), companyId: company.companyId },
      ),
    );
    const { words } = await this.privateWords(company.uids);
    const hide = (value: string | null, name: string | null) => {
      let out = scrub(value, name);
      for (const word of words) out = out?.replaceAll(new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[name]') ?? null;
      return out;
    };
    return {
      company: companyRef,
      attendees: rows.map((row) => ({ roleThere: hide(row.title, row.name), headline: hide(row.headline, row.name), summary: hide(row.summary, row.name)?.slice(0, 800) ?? null })),
    };
  }

  /** What a company works on, what it offers, and who would use that. */
  async saveCompanyCard(companyRef: string, card: { domains: string[]; offers: string[]; serves: string[] }): Promise<{ saved: true } | Refusal> {
    const company = this.companies.get(companyRef.trim().toUpperCase());
    if (!company) return refuse(`Unknown company "${companyRef}". Use one of: ${[...this.companies.keys()].join(', ')}`);
    const clean = (list: string[] | undefined) => (list ?? []).map((value) => value.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const [domains, offers, serves] = [clean(card.domains), clean(card.offers), clean(card.serves)];
    for (const [name, list] of [['domains', domains], ['offers', offers], ['serves', serves]] as const) {
      if (list.length < 1 || list.length > 4 || list.some((value) => value.length > 80)) return refuse(`${name}: give 1 to 4 entries, each at most 80 characters`);
    }
    const { words } = await this.privateWords(company.uids);
    const all = [...domains, ...offers, ...serves].join(' ').toLowerCase();
    const found = words.filter((word) => all.includes(word.toLowerCase()));
    if (found.length > 0) return refuse(`this names ${found.map((w) => `"${w}"`).join(', ')}. Describe the work, without naming a person, a company or a school.`);
    await this.deps.memory.saveCompanyCard({ companyId: company.companyId, domains, offers, serves, attendees: company.uids.length }, this.deps.model, new Date().toISOString());
    return { saved: true };
  }

  /** The cards of all companies of this run, by their codes. */
  async listCompanyCards(): Promise<{ companies: object[] }> {
    const cards = new Map((await this.deps.memory.companyCards()).map((card) => [card.companyId, card]));
    const companies = [...this.companies.entries()]
      .filter(([, company]) => cards.has(company.companyId))
      .map(([ref, company]) => ({ company: ref, domains: cards.get(company.companyId)!.domains, offers: cards.get(company.companyId)!.offers, serves: cards.get(company.companyId)!.serves }));
    return { companies };
  }

  /** Which other companies this one is similar to, and which it fits with as provider or user of services. Possibly none. */
  async saveCompanyLinks(companyRef: string, links: { similarTo: string[]; needEachOther: string[] }): Promise<{ saved: number } | Refusal> {
    const key = (ref: string) => ref.trim().toUpperCase();
    const company = this.companies.get(key(companyRef));
    if (!company) return refuse(`Unknown company "${companyRef}". Use one of: ${[...this.companies.keys()].join(', ')}`);
    const carded = new Set((await this.deps.memory.companyCards()).map((card) => card.companyId));
    if (!carded.has(company.companyId)) return refuse(`${companyRef} has no card yet: call save_company_card first`);
    const resolve = (refs: string[] | undefined) => (refs ?? []).map((ref) => ({ ref, other: this.companies.get(key(ref)) }));
    const [similar, services] = [resolve(links.similarTo), resolve(links.needEachOther)];
    const bad = [...similar, ...services].filter(({ other }) => !other || other.companyId === company.companyId || !carded.has(other.companyId));
    if (bad.length > 0) return refuse(`Not companies you can link to: ${bad.map(({ ref }) => ref).join(', ')}. Use only codes from list_company_cards, and not ${companyRef} itself.`);
    if (similar.length > 5 || services.length > 5) return refuse('At most 5 companies per list: keep only the clearest.');
    const ids = (list: typeof similar) => [...new Set(list.map(({ other }) => other!.companyId))];
    await this.deps.memory.saveCompanyLinks(company.companyId, ids(similar), ids(services), new Date().toISOString());
    return { saved: similar.length + services.length };
  }

  // ---- Meetup tables ------------------------------------------------------

  /** A table's subject and the profiles of the people invited to it, as M1, M2, …. */
  async getTableMembers(tableRef: string): Promise<object | Refusal> {
    const table = this.tables.get(tableRef.trim().toUpperCase());
    if (!table) return refuse(`Unknown table "${tableRef}". Use one of: ${[...this.tables.keys()].join(', ')}`);
    const members = [];
    for (const [i, uid] of table.memberUids.entries()) members.push(await this.profile(uid, `M${i + 1}`));
    return { table: tableRef, subject: table.subject, alsoCovers: table.alsoCovers, members };
  }

  /** What a table will talk about, talking points, and what its people can share with each other. Nobody is named. */
  async saveTableNote(tableRef: string, note: { description: string; topics: string[]; shares: string[] }): Promise<{ saved: true } | Refusal> {
    const table = this.tables.get(tableRef.trim().toUpperCase());
    if (!table) return refuse(`Unknown table "${tableRef}". Use one of: ${[...this.tables.keys()].join(', ')}`);
    const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
    const description = clean(note.description ?? '');
    const topics = (note.topics ?? []).map(clean).filter(Boolean);
    const shares = (note.shares ?? []).map(clean).filter(Boolean);
    if (!description || description.length > MAX_DESCRIPTION) return refuse(`description must be 1 to ${MAX_DESCRIPTION} characters`);
    if (topics.length < 3 || topics.length > 5 || topics.some((topic) => topic.length > 60)) return refuse('give 3 to 5 topics, each at most 60 characters');
    if (shares.length < 1 || shares.length > 5 || shares.some((share) => share.length > 140)) return refuse('give 1 to 5 shares, each at most 140 characters');
    if (new Set(shares.map((share) => share.toLowerCase())).size !== shares.length) return refuse('two shares say the same: give each a different one, or fewer');
    const all = [description, ...topics, ...shares].join(' ').toLowerCase();
    if (/\bm\d+\b/i.test(all)) return refuse('do not use the member codes (M1, M2): write "someone here" instead');
    const { words } = await this.privateWords(table.memberUids);
    const found = words.filter((word) => all.includes(word.toLowerCase()));
    if (found.length > 0) return refuse(`this names ${found.map((w) => `"${w}"`).join(', ')}. Do not name people, companies or schools: say "someone here works at a regulatory software company".`);
    await this.deps.memory.saveTableNote(table.groupId, { description, topics, shares, members: table.memberUids.length, model: this.deps.model, at: new Date().toISOString() });
    return { saved: true };
  }

  // ---- Agent memory: similar names ----------------------------------------

  /** Every skill, interest and field of study in the graph, by lower-cased name. One name can be several nodes. */
  private async topics(tx: Tx): Promise<Map<string, Topic[]>> {
    const rows = await tx.query<{ id: string; name: string | null }>('MATCH (t:Knowledge) WHERE t:Skill OR t:Interest RETURN t.bb_id AS id, t.name AS name');
    const fields = await tx.query<{ field: string }>('MATCH (s:Study) WHERE s.field IS NOT NULL RETURN DISTINCT s.field AS field');
    const byName = new Map<string, Topic[]>();
    for (const topic of [...rows.map((r) => ({ id: r.id, name: r.name ?? r.id })), ...fields.map((f) => ({ id: fieldTopicId(f.field), name: f.field }))]) {
      const key = topic.name.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!byName.get(key)?.some((known) => known.id === topic.id)) byName.set(key, [...(byName.get(key) ?? []), topic]);
    }
    return byName;
  }

  /** Names not compared yet, and all names they can be linked to. Names only: nothing about who has them. */
  async listUnlinkedNames(): Promise<{ toCompare: string[]; allNames: string[] }> {
    const byName = await this.deps.db.read('agent.topics', (tx) => this.topics(tx));
    const all = [...byName.values()].flat();
    const open = new Set(await this.deps.memory.notCompared(all.map((topic) => topic.id)));
    const toCompare = [...byName.values()].filter((topics) => topics.some((topic) => open.has(topic.id))).map((topics) => topics[0]!.name);
    return { toCompare: toCompare.sort().slice(0, MAX_NAMES_PER_RUN), allNames: [...byName.values()].map((topics) => topics[0]!.name).sort() };
  }

  async findSimilarNames(name: string): Promise<{ similar: string[] } | Refusal> {
    const byName = await this.deps.db.read('agent.topics', (tx) => this.topics(tx));
    const topics = byName.get(name.toLowerCase().replace(/\s+/g, ' ').trim());
    if (!topics) return refuse(`"${name}" is not a name in the graph`);
    const linked = await this.deps.memory.similarTo(topics.map((topic) => topic.id));
    const ids = new Set([...linked.values()].flatMap((set) => [...set]));
    return { similar: [...byName.values()].flat().filter((topic) => ids.has(topic.id)).map((topic) => topic.name).sort() };
  }

  /** Records which names are closely related to this one (possibly none), and that this name has now been compared. */
  async saveSimilarNames(name: string, similar: string[]): Promise<{ saved: number } | Refusal> {
    const key = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
    const byName = await this.deps.db.read('agent.topics', (tx) => this.topics(tx));
    const topics = byName.get(key(name));
    if (!topics) return refuse(`"${name}" is not a name in the graph. Use a name exactly as list_unlinked_names gave it.`);
    if (similar.length > MAX_SIMILAR) return refuse(`At most ${MAX_SIMILAR} similar names: keep only the closest.`);
    const unknown = similar.filter((other) => !byName.has(key(other)));
    if (unknown.length > 0) return refuse(`Not names in the graph: ${unknown.join(', ')}. Only link names that list_unlinked_names gave.`);
    const others = similar.filter((other) => key(other) !== key(name)).flatMap((other) => byName.get(key(other))!);
    const now = new Date().toISOString();
    // The same name as a skill and as an interest is the same subject, so those nodes are linked to each other too.
    for (const topic of topics) await this.deps.memory.saveLinks(topic, [...others, ...topics.filter((same) => same.id !== topic.id)], this.deps.model, now);
    return { saved: others.length };
  }

  // ---- Agent memory: pair verdicts and notes ------------------------------

  async getPairReview(refA: string, refB: string): Promise<object | Refusal> {
    const [a, b] = [this.uid(refA), this.uid(refB)];
    if (!a || !b) return refuse(`Unknown person. Use: ${[...this.refs.keys()].join(', ')}`);
    const review = await this.deps.memory.review(pairKeyOf(a, b));
    return review ? { targetStrength: review.targetStrength, similarCompanyStrength: review.similarCompanyStrength, companyServiceStrength: review.companyServiceStrength, description: review.description } : { review: null };
  }

  /** The verdict on a pair: how well their targets and their companies go together (each 0 none to 3 strong) and why the two match. */
  async savePairReview(
    refA: string,
    refB: string,
    verdict: { targetStrength: number; similarCompanyStrength?: number; companyServiceStrength?: number; description: string },
  ): Promise<{ saved: true } | Refusal> {
    const [a, b] = [this.uid(refA), this.uid(refB)];
    if (!a || !b || a === b) return refuse(`Give two different people out of: ${[...this.refs.keys()].join(', ')}`);
    const strength = verdict.targetStrength;
    const [similarCompany, companyService] = [verdict.similarCompanyStrength ?? 0, verdict.companyServiceStrength ?? 0];
    for (const [name, value] of [['targetStrength', strength], ['similarCompanyStrength', similarCompany], ['companyServiceStrength', companyService]] as const) {
      if (!Number.isInteger(value) || value < 0 || value > 3) return refuse(`${name} must be 0, 1, 2 or 3`);
    }
    // Company points only where code found the companies to belong together: colleagues and unrelated companies get none.
    const relations = await this.deps.db.read('agent.company-relation', async (tx) => relationsBetween(await attendingCompanies(tx), await this.deps.memory.companyLinks(), a, b));
    if (similarCompany > 0 && !relations.includes('similar')) return refuse('similarCompanyStrength must be 0: shared_between does not say their companies are similar');
    if (companyService > 0 && !relations.includes('services')) return refuse('companyServiceStrength must be 0: shared_between does not say their companies fit together');
    const description = (verdict.description ?? '').replace(/\s+/g, ' ').trim();
    if (!description) return refuse('description is empty: say in one or two sentences why these two should talk');
    if (description.length > MAX_DESCRIPTION) return refuse(`description is ${description.length} characters; the limit is ${MAX_DESCRIPTION}. Shorten it.`);
    const { words } = await this.privateWords([a, b]);
    const found = words.filter((word) => description.toLowerCase().includes(word.toLowerCase()));
    if (found.length > 0) return refuse(`description names ${found.map((w) => `"${w}"`).join(', ')}. Do not name people, companies or schools: describe them ("a regulatory software company").`);
    await this.deps.memory.saveReview(a, b, { targetStrength: strength, similarCompanyStrength: similarCompany, companyServiceStrength: companyService, description, model: this.deps.model, at: new Date().toISOString() });
    return { saved: true };
  }

  async recallNotes(subject: string): Promise<{ notes: string[] }> {
    return { notes: await this.deps.memory.notes(subject.trim().toLowerCase()) };
  }

  async saveNote(subject: string, note: string): Promise<{ saved: true } | Refusal> {
    const body = note.replace(/\s+/g, ' ').trim();
    if (!subject.trim() || !body) return refuse('subject and note must not be empty');
    if (body.length > 300) return refuse('a note is at most 300 characters');
    const { words } = await this.privateWords([...this.refs.values()]);
    if (words.some((word) => body.toLowerCase().includes(word.toLowerCase()))) return refuse('a note must not name people, companies or schools');
    await this.deps.memory.saveNote(subject.trim().toLowerCase(), body, new Date().toISOString());
    return { saved: true };
  }

  /** Names of these people, their companies and their schools. */
  private async privateWords(uids: string[]): Promise<PrivateWords> {
    const rows = await this.deps.db.read('agent.private-words', (tx) =>
      tx.query<{ name: string | null; companies: (string | null)[]; schools: (string | null)[] }>(
        `MATCH (u:SystemUser) WHERE u.uid IN $uids
         MATCH (p:Knowledge {bb_id: u.personId})
         OPTIONAL MATCH (p)-[:WORKED_AT]->(c:Company)
         WITH p, collect(DISTINCT c.name) AS companies
         OPTIONAL MATCH (p)-[:STUDIED_AT]->(s:School)
         RETURN p.name AS name, companies, collect(DISTINCT s.name) AS schools`,
        { uids },
      ),
    );
    const words = rows.flatMap((row) => [...(row.name ?? '').split(/\s+/), ...row.companies, ...row.schools]);
    // Very short words ("AI", "de") would refuse nearly every sentence.
    return { words: [...new Set(text(words).filter((word) => word.length >= 4))] };
  }
}
