import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { pairKeyOf, type AgentMemory } from './agent-memory.js';
import { Toolbox, type Refs } from './agent-tools.js';
import type { DatabaseService } from './database.js';
import type { AgentRunner, AgentTask } from './match-agent.js';
import type { MatchingService } from './matching.js';
import type { NotificationService } from './notifications.js';
import { targetCandidates } from './target-pairs.js';

export interface AgentSummary {
  namesLinked: boolean;
  newMatches: number;
  pairsJudged: number;
}

/**
 * After a sync, in the background: lets the agent link similar names, looks again for this person's matches,
 * and has the agent judge the pairs it has not seen (targets that go together, and a description of why they match).
 * Code finds the pairs and applies the verdicts; the agent only reads and saves through its tools.
 */
export class AgentMatchingService {
  /** One run at a time, so two people syncing together are not judged twice. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: DatabaseService,
    private readonly memory: AgentMemory,
    private readonly matching: MatchingService,
    private readonly runner: AgentRunner,
    private readonly notifications: NotificationService,
    private readonly maxCandidates: number,
    private readonly log: FastifyBaseLogger,
  ) {}

  get enabled(): boolean {
    return this.runner.enabled;
  }

  /** After a push committed. A failure never affects the sync; pairs without a verdict are tried again next time. */
  dispatch(uid: string): void {
    if (!this.runner.enabled) return;
    this.notifications.dispatch('agent', () => {
      const run = this.last.then(() => this.run(uid));
      this.last = run.catch(() => undefined);
      return run;
    });
  }

  async run(uid: string): Promise<AgentSummary> {
    const summary: AgentSummary = { namesLinked: false, newMatches: 0, pairsJudged: 0 };
    const toolbox = (refs: Refs, reasons?: Map<string, string[]>) =>
      new Toolbox({ db: this.db, memory: this.memory, matching: this.matching, model: this.runner.model }, refs, reasons);

    // 1. New names of skills, interests and fields are compared with the others, once per name. No people involved.
    if ((await toolbox(new Map()).listUnlinkedNames()).toCompare.length > 0) {
      summary.namesLinked = await this.agent({ job: 'link-names', brief: 'Link the names that have not been compared yet.', refs: [] }, toolbox(new Map()), []);
      // The new links may connect this person to people they did not match before.
      if (summary.namesLinked) summary.newMatches = (await this.matching.refresh(uid, new Date().toISOString())).length;
    }

    // 2. The pairs for the agent: this person's matches without a description, and people whose target goes with theirs.
    const byTarget = await this.db.read('agent.targets', (tx) => targetCandidates(tx, uid));
    const matched = this.matching.matchedWith(uid);
    const others = new Map<string, { score: number; reasons: string[] }>();
    for (const match of matched) if (!match.described) others.set(match.uid, { score: match.score, reasons: [] });
    for (const candidate of byTarget) others.set(candidate.uid, { score: others.get(candidate.uid)?.score ?? matched.find((m) => m.uid === candidate.uid)?.score ?? 0, reasons: candidate.reasons });
    const judged = await this.memory.reviewed([...others.keys()].map((other) => pairKeyOf(uid, other)));
    const picked = [...others.entries()]
      .filter(([other]) => !judged.has(pairKeyOf(uid, other)))
      .sort(([a, x], [b, y]) => y.score - x.score || y.reasons.length - x.reasons.length || a.localeCompare(b))
      .slice(0, this.maxCandidates);
    if (picked.length === 0) return summary;

    const refs: Refs = new Map([['P', uid], ...picked.map(([other], i) => [`C${i + 1}`, other] as [string, string])]);
    const reasons = new Map(picked.map(([, info], i) => [`C${i + 1}`, info.reasons]));
    const brief = [
      'Judge each of these pairs: P with every candidate.',
      ...picked.map(([, info], i) => `- C${i + 1}: ${info.reasons.length > 0 ? info.reasons.join(' ') : 'already a match on what they share; no goals to weigh (targetStrength 0), write the description.'}`),
    ].join('\n');
    await this.agent({ job: 'judge-pairs', brief, refs: [...refs.keys()] }, toolbox(refs, reasons), [...refs.values()]);

    // 3. Whatever the agent saved becomes part of the match. A pair it did not save is simply tried again next time.
    const now = new Date().toISOString();
    for (const [other] of picked) {
      const review = await this.memory.review(pairKeyOf(uid, other));
      if (!review) continue;
      summary.pairsJudged++;
      const existed = matched.some((m) => m.uid === other);
      if (this.matching.applyReview(uid, other, review, now) && !existed) summary.newMatches++;
    }
    this.log.info({ uid, ...summary, candidates: picked.length }, 'Agent matching done');
    return summary;
  }

  /** One agent run, recorded with its checkpoints in the agent memory. Returns whether it finished. */
  private async agent(task: AgentTask, tools: Toolbox, uids: string[]): Promise<boolean> {
    const id = randomUUID();
    await this.memory.startRun(id, task.job, uids, new Date().toISOString());
    let finished = false;
    try {
      await this.runner.run(task, tools, id);
      finished = true;
    } catch (err) {
      this.log.warn({ err, job: task.job, runId: id, errorCategory: 'agent' }, 'Agent run failed');
    }
    const now = new Date().toISOString();
    await this.memory.finishRun(id, finished ? 'DONE' : 'FAILED', now);
    await this.memory.pruneRuns(now);
    return finished;
  }
}
