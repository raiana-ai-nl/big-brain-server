import type { Tx } from './database.js';

/** A target as the app stores it: the `key` of a Target node ("hiring"). */
type TargetKey = 'hiring' | 'looking for a job' | 'finding a co-founder' | 'meeting investors' | 'learning' | 'just networking';

interface TargetRule {
  /** The targets of other people that go with this one. */
  with: TargetKey[];
  /** People found another way: investors by words in their profile, teachers by a skill in one of the person's interests. */
  also?: 'investors' | 'skilled in my interests';
  /** What the agent has to decide for such a pair. */
  question: string;
}

/** Which targets go together. One table, so a new pairing is one line. */
export const TARGET_RULES: Record<TargetKey, TargetRule> = {
  hiring: { with: ['looking for a job'], question: "Does the job seeker's experience fit what the hiring person's company and role suggest?" },
  'looking for a job': { with: ['hiring'], question: "Does the job seeker's experience fit what the hiring person's company and role suggest?" },
  'finding a co-founder': { with: ['finding a co-founder'], question: 'Do their skills complement each other around a shared field?' },
  'meeting investors': { with: [], also: 'investors', question: 'Is the other person really an investor, in a field near this one?' },
  learning: { with: ['learning'], also: 'skilled in my interests', question: 'Is there a concrete subject one can teach the other, or that both want to learn?' },
  'just networking': { with: ['just networking'], question: 'Is there real, specific common ground in field or background? Be strict: most people pick this.' },
};

const INVESTOR_WORDS = /\b(investor|investors|investing|investment|venture|vc|angel|fund)\b/i;

/** Nobody can pick "investor" as a target, so an investor is recognised by their headline or role titles. */
export const looksLikeInvestor = (texts: (string | null | undefined)[]): boolean => texts.some((text) => typeof text === 'string' && INVESTOR_WORDS.test(text));

/** For one of this person's targets: the kinds of people it goes with. Unknown targets go with nobody. */
export const ruleFor = (target: string): TargetRule | undefined => TARGET_RULES[target.toLowerCase().trim() as TargetKey];

export interface TargetCandidate {
  uid: string;
  /** Why code picked this person, with the question the agent has to answer. */
  reasons: string[];
}

/** Other accounts whose target goes with one of this person's, with the reason. The agent decides whether it is a real fit. */
export async function targetCandidates(tx: Tx, uid: string): Promise<TargetCandidate[]> {
  const mine = await tx.query<{ key: string | null; name: string | null }>(
    `MATCH (u:SystemUser {uid: $uid}) MATCH (:Knowledge {bb_id: u.personId})-[:HAS_TARGET]->(t:Target) RETURN t.key AS key, t.name AS name`,
    { uid },
  );
  const reasons = new Map<string, string[]>();
  const add = (other: string, reason: string) => reasons.set(other, [...(reasons.get(other) ?? []), reason]);

  for (const target of mine) {
    const rule = ruleFor(target.key ?? target.name ?? '');
    if (!rule) continue;
    const mineName = target.name ?? target.key;
    if (rule.with.length > 0) {
      const others = await tx.query<{ uid: string; name: string | null }>(
        `MATCH (u:SystemUser) WHERE u.uid <> $uid
         MATCH (:Knowledge {bb_id: u.personId})-[:HAS_TARGET]->(t:Target) WHERE t.key IN $keys
         RETURN u.uid AS uid, t.name AS name`,
        { uid, keys: rule.with },
      );
      for (const other of others) add(other.uid, `P's target is "${mineName}" and this person's is "${other.name}". ${rule.question}`);
    }
    if (rule.also === 'investors') {
      const people = await tx.query<{ uid: string; headline: string | null; titles: (string | null)[] }>(
        `MATCH (u:SystemUser) WHERE u.uid <> $uid
         MATCH (p:Knowledge {bb_id: u.personId})
         OPTIONAL MATCH (p)-[:HELD]->(r:Role)
         RETURN u.uid AS uid, p.headline AS headline, collect(r.title) AS titles`,
        { uid },
      );
      for (const person of people) {
        if (looksLikeInvestor([person.headline, ...person.titles])) add(person.uid, `P's target is "${mineName}" and this person's profile mentions investing. ${rule.question}`);
      }
    }
    if (rule.also === 'skilled in my interests') {
      const teachers = await tx.query<{ uid: string; name: string | null }>(
        `MATCH (me:SystemUser {uid: $uid}) MATCH (:Knowledge {bb_id: me.personId})-[:INTERESTED_IN]->(i:Interest)
         MATCH (u:SystemUser) WHERE u.uid <> $uid
         MATCH (:Knowledge {bb_id: u.personId})-[:HAS_SKILL]->(s:Skill) WHERE s.key = i.key
         RETURN DISTINCT u.uid AS uid, s.name AS name`,
        { uid },
      );
      for (const teacher of teachers) add(teacher.uid, `P's target is "${mineName}", P is interested in "${teacher.name}" and this person has it as a skill. ${rule.question}`);
    }
  }
  return [...reasons.entries()].map(([other, why]) => ({ uid: other, reasons: [...new Set(why)] }));
}
