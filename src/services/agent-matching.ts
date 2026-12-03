import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { pairKeyOf, type AgentMemory } from './agent-memory.js';
import { Toolbox, type TableRef } from './agent-tools.js';
import { attendingCompanies, companyCandidates, type AttendingCompany } from './company-cards.js';
import type { DatabaseService } from './database.js';
import type { AgentRunner, AgentTask } from './match-agent.js';
import type { MatchingService } from './matching.js';
import type { MeetupStore } from './meetup-store.js';
import type { MeetupService } from './meetups.js';
import type { NotificationService } from './notifications.js';
import { targetCandidates } from './target-pairs.js';

export interface AgentSummary {
  namesLinked: boolean;
  newMatches: number;
  pairsJudged: number;
  tablesDescribed: number;
  companiesDescribed: number;
  /** Runs that failed earlier and were continued from their last checkpoint. */
  runsResumed: number;
}

/**
 * What the codes of one run stand for ("P", "C1", "K1", "T1"). It is saved with the run, so a run that failed
 * can be continued later with the same people, companies and tables behind the same codes.
 */
export interface RunContext {
  refs: [string, string][];
  reasons: [string, string[]][];
  tables: [string, TableRef][];
  companies: [string, AttendingCompany][];
}
const context = (parts: Partial<RunContext> = {}): RunContext => ({ refs: [], reasons: [], tables: [], companies: [], ...parts });

/** Most tables described, and most companies worked out, after one sync. */
const MAX_TABLES = 3;
const MAX_COMPANIES = 3;
/** Most failed runs continued after one sync. */
const MAX_RESUMED = 2;

/**
 * After a sync, in the background: lets the agent link similar names, work out companies, judge the pairs it has
 * not seen (targets and companies that go together, and a description of why they match) and describe meetup tables.
 * Code finds the pairs and applies the results; the agent only reads and saves through its tools.
 */
export class AgentMatchingService {
  /** One run at a time, so two people syncing together are not judged twice. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: DatabaseService,
    private readonly memory: AgentMemory,
    private readonly matching: MatchingService,
    private readonly meetups: MeetupService,
    private readonly meetupStore: MeetupStore,
    private readonly runner: AgentRunner,
    private readonly notifications: NotificationService,
    private readonly maxCandidates: number,
    private readonly log: FastifyBaseLogger,
  ) {}

  get enabled(): boolean {
    return this.runner.enabled;
  }

  /** After a push committed. A failure never affects the sync; what has no saved result is tried again next time. */
  dispatch(uid: string): void {
    if (!this.runner.enabled) return;
    this.notifications.dispatch('agent', () => {
      const run = this.last.then(() => this.run(uid));
      this.last = run.catch(() => undefined);
      return run;
    });
  }

  async run(uid: string): Promise<AgentSummary> {
    const summary: AgentSummary = { namesLinked: false, newMatches: 0, pairsJudged: 0, tablesDescribed: 0, companiesDescribed: 0, runsResumed: 0 };

    // 0. Runs that failed earlier (a model timeout, a restart) continue from their last checkpoint, before new work starts.
    summary.runsResumed = await this.resumeFailed(summary);

    // 1. New names of skills, interests and fields are compared with the others, once per name. No people involved.
    if ((await this.toolbox(context()).listUnlinkedNames()).toCompare.length > 0) {
      summary.namesLinked = await this.agent({ job: 'link-names', brief: 'Link the names that have not been compared yet.', refs: [] }, context(), []);
      // The new links may connect this person to people they did not match before.
      if (summary.namesLinked) {
        summary.newMatches = (await this.matching.refresh(uid, new Date().toISOString())).length;
        // Linked names are one subject for a table, so people waiting for an exact name may now be placed.
        await this.meetups.assign();
      }
    }

    // 1b. Companies with attendees get a card (what they do, who they serve) and links to the companies they belong with.
    summary.companiesDescribed = await this.describeCompanies(uid);

    // 2. The pairs for the agent: this person's matches without a description, and people whose target or company goes with theirs.
    const byReason = [
      ...(await this.db.read('agent.targets', (tx) => targetCandidates(tx, uid))),
      ...(await this.db.read('agent.companies', (tx) => companyCandidates(tx, this.memory, uid))),
    ];
    const matched = this.matching.matchedWith(uid);
    const others = new Map<string, { score: number; reasons: string[] }>();
    for (const match of matched) if (!match.described) others.set(match.uid, { score: match.score, reasons: [] });
    for (const candidate of byReason) {
      const known = others.get(candidate.uid);
      others.set(candidate.uid, { score: known?.score ?? matched.find((m) => m.uid === candidate.uid)?.score ?? 0, reasons: [...(known?.reasons ?? []), ...candidate.reasons] });
    }
    const judged = await this.memory.reviewed([...others.keys()].map((other) => pairKeyOf(uid, other)));
    const picked = [...others.entries()]
      .filter(([other]) => !judged.has(pairKeyOf(uid, other)))
      .sort(([a, x], [b, y]) => y.score - x.score || y.reasons.length - x.reasons.length || a.localeCompare(b))
      .slice(0, this.maxCandidates);
    if (picked.length > 0) {
      const run = context({
        refs: [['P', uid], ...picked.map(([other], i) => [`C${i + 1}`, other] as [string, string])],
        reasons: picked.map(([, info], i) => [`C${i + 1}`, info.reasons]),
      });
      const brief = [
        'Judge each of these pairs: P with every candidate.',
        ...picked.map(([, info], i) => `- C${i + 1}: ${info.reasons.length > 0 ? info.reasons.join(' ') : 'already a match on what they share; no goals to weigh (targetStrength 0), write the description.'}`),
      ].join('\n');
      await this.agent({ job: 'judge-pairs', brief, refs: run.refs.map(([ref]) => ref) }, run, run.refs.map(([, person]) => person));
      await this.applyPairs(run, summary);
    }

    summary.tablesDescribed += await this.describeTables();
    this.log.info({ uid, ...summary }, 'Agent matching done');
    return summary;
  }

  private toolbox(run: RunContext): Toolbox {
    return new Toolbox({ db: this.db, memory: this.memory, matching: this.matching, model: this.runner.model }, new Map(run.refs), new Map(run.reasons), new Map(run.tables), new Map(run.companies));
  }

  /** Whatever the agent saved for these pairs becomes part of the match. A pair it did not save is tried again next time. */
  private async applyPairs(run: RunContext, summary: AgentSummary): Promise<void> {
    const person = run.refs.find(([ref]) => ref === 'P')?.[1];
    if (!person) return;
    const before = new Set(this.matching.matchedWith(person).map((match) => match.uid));
    const now = new Date().toISOString();
    for (const [ref, other] of run.refs) {
      if (ref === 'P') continue;
      const review = await this.memory.review(pairKeyOf(person, other));
      if (!review) continue;
      summary.pairsJudged++;
      if (this.matching.applyReview(person, other, review, now) && !before.has(other)) summary.newMatches++;
    }
  }

  /** Copies the notes the agent saved since `started` to their tables, when they fit the people the table has now. */
  private async applyTables(run: RunContext, started: string): Promise<number> {
    let described = 0;
    for (const [, table] of run.tables) {
      const note = await this.memory.tableNote(table.groupId);
      const members = this.meetupStore.groups().find((group) => group.id === table.groupId)?.memberUids.length;
      if (!note || note.at < started || note.members !== members) continue;
      this.meetupStore.describe(table.groupId, note, note.members, new Date().toISOString());
      described++;
    }
    return described;
  }

  /** Companies without a card, with more attendees than their card was written from, or not compared yet. The person's own first. */
  private async describeCompanies(uid: string): Promise<number> {
    const attending = await this.db.read('agent.attending', (tx) => attendingCompanies(tx));
    const cards = new Map((await this.memory.companyCards()).map((card) => [card.companyId, card]));
    const due = attending
      .filter((company) => cards.get(company.companyId)?.attendees !== company.uids.length || !cards.get(company.companyId)?.linkedAt)
      .sort((a, b) => Number(b.uids.includes(uid)) - Number(a.uids.includes(uid)) || a.companyId.localeCompare(b.companyId))
      .slice(0, MAX_COMPANIES);
    if (due.length === 0) return 0;
    // Every company gets a code, so the agent can link a new one to those that already have a card.
    const ordered = [...due, ...attending.filter((company) => !due.includes(company))];
    const run = context({ companies: ordered.map((company, i) => [`K${i + 1}`, company]) });
    const refs = due.map((_, i) => `K${i + 1}`);
    const brief = ['Work out these companies, one at a time, in this order:', ...refs.map((ref) => `- ${ref}`)].join('\n');
    await this.agent({ job: 'describe-companies', brief, refs }, run, due.flatMap((company) => company.uids));
    const after = new Map((await this.memory.companyCards()).map((card) => [card.companyId, card]));
    return due.filter((company) => after.get(company.companyId)?.linkedAt).length;
  }

  /** Tables without a description, or with more people than it was written for, get one from the agent. */
  private async describeTables(): Promise<number> {
    const due = this.meetupStore.groups().filter((group) => group.memberUids.length > 0 && group.memberUids.length !== group.describedMembers).slice(0, MAX_TABLES);
    if (due.length === 0) return 0;
    const names = await this.db.read('agent.table-subjects', (tx) =>
      tx.query<{ id: string; name: string | null }>('UNWIND $ids AS id MATCH (t:Knowledge {bb_id: id}) RETURN t.bb_id AS id, t.name AS name', { ids: due.map((group) => group.skillId) }),
    );
    const subject = new Map(names.map((row) => [row.id, row.name ?? row.id]));
    const run = context({
      tables: due.map((group, i) => [`T${i + 1}`, { groupId: group.id, subject: subject.get(group.skillId) ?? group.skillId, alsoCovers: group.coveredTopics, memberUids: group.memberUids }]),
    });
    const brief = ['Describe each of these tables:', ...run.tables.map(([ref, table]) => `- ${ref}: subject "${table.subject}", ${table.memberUids.length} people`)].join('\n');
    const started = new Date().toISOString();
    await this.agent({ job: 'describe-tables', brief, refs: run.tables.map(([ref]) => ref) }, run, due.flatMap((group) => group.memberUids));
    return this.applyTables(run, started);
  }

  /** One agent run, recorded with its task, its codes and its checkpoints in the agent memory. Returns whether it finished. */
  private async agent(task: AgentTask, run: RunContext, uids: string[]): Promise<boolean> {
    const id = randomUUID();
    await this.memory.startRun(id, task.job, uids, new Date().toISOString(), JSON.stringify({ task, run }));
    return this.execute(id, task, run, false);
  }

  private async execute(id: string, task: AgentTask, run: RunContext, resume: boolean): Promise<boolean> {
    let finished = false;
    try {
      await this.runner.run(task, this.toolbox(run), id, resume);
      finished = true;
    } catch (err) {
      this.log.warn({ err, job: task.job, runId: id, resume, errorCategory: 'agent' }, 'Agent run failed');
    }
    const now = new Date().toISOString();
    await this.memory.finishRun(id, finished ? 'DONE' : 'FAILED', now);
    await this.memory.pruneRuns(now);
    return finished;
  }

  /**
   * Continues runs that failed, from their last checkpoint: the agent keeps what it had already read and decided.
   * Each run is continued once; if it fails again it is left, and its unfinished work is picked up as new work.
   */
  private async resumeFailed(summary: AgentSummary): Promise<number> {
    let resumed = 0;
    for (const failed of (await this.memory.resumable(new Date().toISOString())).slice(0, MAX_RESUMED)) {
      let saved: { task: AgentTask; run: RunContext };
      try {
        saved = JSON.parse(failed.saved) as typeof saved;
      } catch {
        continue;
      }
      await this.memory.resumeRun(failed.id);
      this.log.info({ runId: failed.id, job: failed.kind }, 'Continuing a failed agent run from its checkpoint');
      if (!(await this.execute(failed.id, saved.task, saved.run, true))) continue;
      resumed++;
      if (saved.task.job === 'judge-pairs') await this.applyPairs(saved.run, summary);
      if (saved.task.job === 'describe-tables') summary.tablesDescribed += await this.applyTables(saved.run, failed.startedAt);
    }
    return resumed;
  }
}
