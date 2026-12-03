import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { afterEach, describe, expect, it } from 'vitest';
import type { Toolbox } from '../../src/services/agent-tools.js';
import type { AgentRunner, AgentTask } from '../../src/services/match-agent.js';
import { RelateSaver } from '../../src/services/relate-checkpointer.js';
import { auth, createTestApp, personBatch, registerDevice, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;
type Person = Omit<Parameters<typeof personBatch>[2], 'id' | 'name'>;
const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;

/** Stands in for the model: does what a test scripts, through the same toolbox the real agent gets. */
class ScriptedAgent implements AgentRunner {
  readonly enabled = true;
  readonly model = 'scripted';
  readonly tasks: AgentTask[] = [];
  /** The runs that were continued rather than started: [thread, job]. */
  readonly resumed: [string, string][] = [];
  /** Which names are similar. Every other name is saved as "nothing similar". */
  links: Record<string, string[]> = {};
  /** What the company analyst does for one company. By default: a plain card, and no links. */
  company: (tools: Toolbox, company: string) => Promise<unknown> = async (tools, company) => {
    await tools.saveCompanyCard(company, { domains: ['software'], offers: ['tools'], serves: ['teams'] });
    return tools.saveCompanyLinks(company, { similarTo: [], needEachOther: [] });
  };
  judge: (tools: Toolbox, candidate: string) => Promise<unknown> = (tools, c) => tools.savePairReview('P', c, { targetStrength: 0, description: 'You share a subject worth a conversation.' });

  async run(task: AgentTask, tools: Toolbox, threadId: string, resume = false): Promise<void> {
    if (resume) this.resumed.push([threadId, task.job]);
    else this.tasks.push(task);
    if (task.job === 'link-names') {
      for (const name of (await tools.listUnlinkedNames()).toCompare) await tools.saveSimilarNames(name, this.links[name] ?? []);
    } else if (task.job === 'describe-companies') {
      for (const company of task.refs) await this.company(tools, company);
    } else if (task.job === 'judge-pairs') {
      for (const candidate of task.refs.filter((ref) => ref !== 'P')) await this.judge(tools, candidate);
    }
  }

  jobs(job: AgentTask['job']): AgentTask[] {
    return this.tasks.filter((task) => task.job === job);
  }
}

describe('matching with the agent', () => {
  let ctx: TestContext;
  let agent: ScriptedAgent;
  afterEach(async () => {
    await ctx.app.close();
  });

  async function start() {
    agent = new ScriptedAgent();
    ctx = await createTestApp({ agent });
  }

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const matchesOf = async (user: User) => (await call(user, 'GET', '/matches')).json().matches;
  const found = () => ctx.push.sent.filter((s) => s.payload.event === 'MATCH_FOUND');

  async function join(user: User, person: Person, batchId = 'b1') {
    const deviceId = `${user}-phone`;
    if (batchId === 'b1') await registerDevice(ctx.app, user, { deviceId, personId: `${user}-id`, pushToken: token(user) });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, batchId, { id: `${user}-id`, name: user, ...person }))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  it('matches people on similar skills and interests the agent linked, and describes the match', async () => {
    await start();
    agent.links = { Neo4j: ['Graph databases'] };
    await join('alice', { skills: ['Neo4j', 'Rust'] });
    await join('mallory', { skills: ['Cobol'] });
    expect(await matchesOf('alice')).toEqual([]);

    await join('bob', { skills: ['Figma'], interests: ['Graph databases'] });
    const [mine] = await matchesOf('bob');
    expect(mine).toMatchObject({ score: 1, fit: 40, sharedSkills: [], similarTopics: [['Graph databases', 'Neo4j']], description: 'You share a subject worth a conversation.' });
    // Alice sees the same pair with her own name first.
    expect((await matchesOf('alice'))[0]).toMatchObject({ id: mine.id, similarTopics: [['Neo4j', 'Graph databases']] });
    expect(await matchesOf('mallory')).toEqual([]);
    // One push per person for the new match; the description does not send a second one.
    expect(found()).toHaveLength(1);
    expect(found()[0]!.tokens.sort()).toEqual([token('alice'), token('bob')]);
  });

  it('compares each name once, and judges each pair once', async () => {
    await start();
    await join('alice', { skills: ['Neo4j'] });
    await join('bob', { skills: ['Neo4j'] });
    expect(agent.jobs('link-names')).toHaveLength(1);
    expect(agent.jobs('judge-pairs')).toHaveLength(1);

    await join('bob', { skills: ['Neo4j'] }, 'b2');
    await join('alice', { skills: ['Neo4j'] }, 'b2');
    expect(agent.jobs('link-names')).toHaveLength(1);
    expect(agent.jobs('judge-pairs')).toHaveLength(1);

    // A new name is compared; the old ones are not sent again as names to handle.
    await join('alice', { skills: ['Neo4j', 'Rust'] }, 'b3');
    expect(agent.jobs('link-names')).toHaveLength(2);
    expect(await ctx.app.services.agentMemory.notCompared(['Skill:neo4j', 'Skill:rust'])).toEqual([]);
  });

  it('turns targets that go together into a match with one score, when the agent says they fit', async () => {
    await start();
    agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 2, description: 'One of you is hiring engineers; the other is looking for such a role.' });
    await join('alice', { skills: ['Rust'], targets: ['Hiring'] });
    await join('bob', { skills: ['Figma'], targets: ['Looking for a job'] });

    const [mine] = await matchesOf('alice');
    expect(mine).toMatchObject({ score: 2, fit: 64, sharedSkills: [], description: 'One of you is hiring engineers; the other is looking for such a role.', status: 'PENDING' });
    expect(found()).toHaveLength(1);
    expect(found()[0]!.payload.alert).toEqual({ title: 'Big Brain', body: 'You have a new match (64% fit)' });
    expect(agent.jobs('judge-pairs')[0]!.brief).toMatch(/target is "Looking for a job" and this person's is "Hiring"/);
    expect(ctx.app.services.matchStore.events(mine.id).map((e) => e.event)).toContain('AGENT_REVIEWED');
  });

  it('adds target points to a match that already exists, and keeps them after a later sync', async () => {
    await start();
    agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 3, description: 'You both work with graphs, and one of you is hiring for it.' });
    await join('alice', { skills: ['Neo4j'], targets: ['Hiring'] });
    await join('bob', { skills: ['Neo4j'], targets: ['Looking for a job'] });
    // Skill 1 + target 3.
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 4, fit: 87 });
    expect(found()).toHaveLength(1);

    await join('alice', { skills: ['Neo4j', 'Rust'], targets: ['Hiring'] }, 'b2');
    await join('bob', { skills: ['Neo4j', 'Rust'], targets: ['Looking for a job'] }, 'b2');
    expect((await matchesOf('bob'))[0]).toMatchObject({ score: 5, sharedSkills: ['Neo4j', 'Rust'] });
    expect(await matchesOf('bob')).toHaveLength(1);
  });

  it('makes no match when the agent finds no fit, and does not ask again', async () => {
    await start();
    await join('alice', { skills: ['Rust'], targets: ['Just networking'] });
    await join('bob', { skills: ['Figma'], targets: ['Just networking'] });
    expect(await matchesOf('alice')).toEqual([]);
    expect(agent.jobs('judge-pairs')).toHaveLength(1);
    await join('alice', { skills: ['Rust'], targets: ['Just networking'] }, 'b2');
    expect(agent.jobs('judge-pairs')).toHaveLength(1);
  });

  it('finds investors by their profile for someone who wants to meet investors', async () => {
    await start();
    await join('alice', { skills: ['Rust'], targets: ['Meeting investors'] });
    await join('bob', { skills: ['Figma'], headline: 'Partner and early-stage investor' });
    await join('mallory', { skills: ['Cobol'], headline: 'Engineer' });
    await join('alice', { skills: ['Rust'], targets: ['Meeting investors'] }, 'b2');
    const briefs = agent.jobs('judge-pairs').map((task) => task.brief).join('\n');
    expect(briefs).toMatch(/profile mentions investing/);
    expect(agent.jobs('judge-pairs').flatMap((task) => task.refs)).toEqual(['P', 'C1']);
  });

  it('shows the agent profiles without names, emails or account ids', async () => {
    await start();
    let seen = '';
    agent.judge = async (tools, c) => {
      seen += JSON.stringify([await tools.getProfile('P'), await tools.getProfile(c), await tools.sharedBetween('P', c)]);
      return tools.savePairReview('P', c, { targetStrength: 0, description: 'You both work with graph databases.' });
    };
    await join('alice', { skills: ['Neo4j'], headline: 'alice builds graphs, mail alice@example.com or see https://alice.example' });
    await join('bob', { skills: ['Neo4j'], studies: [{ school: 'TU Delft', field: 'Physics' }], companies: ['Raiana'] });
    expect(seen).toMatch(/Neo4j/);
    expect(seen).toMatch(/\[name\] builds graphs, mail \[email\] or see \[link\]/);
    expect(seen).not.toMatch(/alice|bob-id|uid-|@example|alice\.example/i);
    expect(agent.jobs('judge-pairs')[0]!.refs).toEqual(['P', 'C1']);
  });

  it('refuses what the agent may not save, and says why', async () => {
    await start();
    const answers: unknown[] = [];
    agent.judge = async (tools, c) => {
      answers.push(await tools.savePairReview('P', c, { targetStrength: 5, description: 'ok' }));
      answers.push(await tools.savePairReview('P', c, { targetStrength: 1, description: 'x'.repeat(241) }));
      answers.push(await tools.savePairReview('P', c, { targetStrength: 1, description: 'One of you works at Raiana.' }));
      answers.push(await tools.savePairReview('P', c, { targetStrength: 1, description: 'You both studied at TU Delft.' }));
      answers.push(await tools.savePairReview('P', 'C9', { targetStrength: 1, description: 'Fine.' }));
      answers.push(await tools.getProfile('X1'));
      answers.push(await tools.saveSimilarNames('Neo4j', ['Not a name']));
      answers.push(await tools.saveNote('pairs', 'Raiana people like graphs'));
      answers.push(await tools.saveNote('pairs', 'Broad names say little.'));
      return undefined;
    };
    await join('alice', { skills: ['Neo4j'], companies: ['Raiana'] });
    await join('bob', { skills: ['Neo4j'], studies: [{ school: 'TU Delft' }] });
    expect(answers.map((a) => Object.keys(a as object)[0])).toEqual(['error', 'error', 'error', 'error', 'error', 'error', 'error', 'error', 'saved']);
    expect(JSON.stringify(answers)).toMatch(/limit is 240/);
    expect(JSON.stringify(answers[2])).toMatch(/Do not name people, companies or schools/);
    // Nothing was saved, so the match has no description and the pair is tried again next time.
    expect((await matchesOf('alice'))[0]).toMatchObject({ description: null, score: 1 });
    expect(await ctx.app.services.agentMemory.notes('pairs')).toEqual(['Broad names say little.']);
    agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 0, description: 'You both work with graph databases.' });
    await join('alice', { skills: ['Neo4j'], companies: ['Raiana'] }, 'b2');
    expect((await matchesOf('alice'))[0]).toMatchObject({ description: 'You both work with graph databases.' });
  });

  it('keeps the sync and the exact match when the agent fails, and tries again on the next sync', async () => {
    await start();
    agent.judge = async () => {
      throw new Error('model timed out');
    };
    await join('alice', { skills: ['Neo4j'] });
    await join('bob', { skills: ['Neo4j'] });
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 1, description: null });
    expect((await ctx.app.services.agentMemory.runs()).map((run) => [run.kind, run.status])).toContainEqual(['judge-pairs', 'FAILED']);

    agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 0, description: 'You both work with graph databases.' });
    await join('bob', { skills: ['Neo4j'] }, 'b2');
    expect((await matchesOf('alice'))[0]).toMatchObject({ description: 'You both work with graph databases.' });
  });

  it('continues a failed run from where it stopped, with the same people behind the same codes, once', async () => {
    await start();
    agent.judge = async () => {
      throw new Error('model timed out');
    };
    await join('alice', { skills: ['Neo4j'], targets: ['Hiring'] });
    await join('bob', { skills: ['Neo4j'], targets: ['Looking for a job'] });
    const memory = ctx.app.services.agentMemory;
    const failed = (await memory.runs()).find((run) => run.kind === 'judge-pairs')!;
    expect(failed.status).toBe('FAILED');
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 1, description: null });

    // Mallory syncs: the failed run about Alice and Bob is continued first, and its verdict lands on their match.
    agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 2, description: 'One of you is hiring for graph work; the other is looking for it.' });
    await join('mallory', { skills: ['Cobol'] });
    expect(agent.resumed).toEqual([[failed.id, 'judge-pairs']]);
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 3, description: 'One of you is hiring for graph work; the other is looking for it.' });
    expect((await memory.runs()).find((run) => run.id === failed.id)!.status).toBe('DONE');
    // The pair was not handed out again as new work.
    expect(agent.jobs('judge-pairs')).toHaveLength(1);

    // A run that fails again when continued is left alone: no third attempt.
    agent.judge = async () => {
      throw new Error('still down');
    };
    await join('dave', { skills: ['Neo4j'] });
    const again = (await memory.runs()).filter((run) => run.status === 'FAILED');
    expect(again).toHaveLength(1);
    await join('mallory', { skills: ['Cobol'] }, 'b2');
    await join('mallory', { skills: ['Cobol'] }, 'b3');
    expect(agent.resumed.filter(([id]) => id === again[0]!.id)).toHaveLength(1);
  });

  it('on revoke, removes the verdicts and the runs that read that person', async () => {
    await start();
    await join('alice', { skills: ['Neo4j'] });
    await join('bob', { skills: ['Neo4j'] });
    const memory = ctx.app.services.agentMemory;
    expect(await memory.reviewed(['uid-alice|uid-bob'])).toEqual(new Set(['uid-alice|uid-bob']));
    expect((await memory.runs()).some((run) => run.uids.includes('uid-alice'))).toBe(true);

    await ctx.app.services.matching.forget('uid-alice');
    expect(await memory.reviewed(['uid-alice|uid-bob'])).toEqual(new Set());
    expect((await memory.runs()).some((run) => run.uids.includes('uid-alice'))).toBe(false);
    // What was learned about names is not about a person, and stays.
    expect(await memory.notCompared(['Skill:neo4j'])).toEqual([]);
  });

  describe('companies', () => {
    /** Links each new company to every company that already has a card, as needing each other's services. */
    const linkAll = (relation: 'similarTo' | 'needEachOther') => async (tools: Toolbox, company: string) => {
      await tools.saveCompanyCard(company, { domains: ['regulatory affairs'], offers: ['regulatory software'], serves: ['regulatory consultants'] });
      const others = ((await tools.listCompanyCards()).companies as { company: string }[]).map((c) => c.company).filter((ref) => ref !== company);
      return tools.saveCompanyLinks(company, { similarTo: [], needEachOther: [], [relation]: others });
    };

    it('matches people whose companies need each other\'s services, with company points in the one score', async () => {
      await start();
      agent.company = linkAll('needEachOther');
      agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 0, companyServiceStrength: 2, description: 'One of you builds regulatory software; the other advises on regulation.' });
      await join('alice', { skills: ['Rust'], job: { company: 'Raiana', title: 'Engineer' } });
      expect(await matchesOf('alice')).toEqual([]);
      await join('bob', { skills: ['Figma'], job: { company: 'RegConsult', title: 'Regulatory consultant' } });

      const [mine] = await matchesOf('bob');
      expect(mine).toMatchObject({ score: 2, fit: 64, companyFit: ['services'], sharedSkills: [], description: 'One of you builds regulatory software; the other advises on regulation.' });
      expect((await matchesOf('alice'))[0]).toMatchObject({ id: mine.id, companyFit: ['services'] });
      expect(found()).toHaveLength(1);
      expect(agent.jobs('judge-pairs')[0]!.brief).toMatch(/one offers what the other uses/);
      expect((await ctx.app.services.agentMemory.companyLinks()).map((l) => l.relation)).toEqual(['services']);
    });

    it('matches people at similar companies, and never colleagues', async () => {
      await start();
      agent.company = linkAll('similarTo');
      agent.judge = (tools, c) => tools.savePairReview('P', c, { targetStrength: 0, similarCompanyStrength: 1, description: 'Your companies work in the same field.' });
      await join('alice', { skills: ['Rust'], job: { company: 'Raiana', title: 'Engineer' } });
      await join('mallory', { skills: ['Cobol'], job: { company: 'Raiana', title: 'Designer' } });
      // Two people of the same company: no candidates, no match.
      expect(await matchesOf('alice')).toEqual([]);
      expect(agent.jobs('judge-pairs')).toHaveLength(0);

      await join('bob', { skills: ['Figma'], job: { company: 'OtherReg', title: 'Engineer' } });
      expect((await matchesOf('bob')).map((m: { companyFit: string[]; score: number }) => [m.companyFit, m.score])).toEqual([[['similar'], 1], [['similar'], 1]]);
      expect((await matchesOf('alice')).map((m: { personName: string }) => m.personName)).toEqual(['bob']);
    });

    it('writes a card from the attendees\' own words, without names, and again when a colleague joins', async () => {
      await start();
      let seen = '';
      agent.company = async (tools, company) => {
        seen += JSON.stringify(await tools.getCompanyProfileText(company));
        await tools.saveCompanyCard(company, { domains: ['regulatory affairs'], offers: ['regulatory software'], serves: ['consultants'] });
        return tools.saveCompanyLinks(company, { similarTo: [], needEachOther: [] });
      };
      await join('alice', { skills: ['Rust'], headline: 'alice builds regulatory AI at Raiana', job: { company: 'Raiana', title: 'Engineer at Raiana' } });
      expect(seen).toMatch(/\[name\] builds regulatory AI at \[name\]/);
      expect(seen).not.toMatch(/alice|raiana|uid-/i);
      expect(await ctx.app.services.agentMemory.companyCards()).toMatchObject([{ companyId: 'Company:raiana', attendees: 1, domains: ['regulatory affairs'] }]);
      expect(agent.jobs('describe-companies')).toHaveLength(1);

      await join('alice', { skills: ['Rust'], job: { company: 'Raiana', title: 'Engineer' } }, 'b2');
      expect(agent.jobs('describe-companies')).toHaveLength(1);
      await join('mallory', { skills: ['Cobol'], job: { company: 'Raiana', title: 'Designer' } });
      expect(agent.jobs('describe-companies')).toHaveLength(2);
      expect((await ctx.app.services.agentMemory.companyCards())[0]).toMatchObject({ attendees: 2 });
    });

    it('refuses company points and cards the agent may not save', async () => {
      await start();
      const answers: unknown[] = [];
      agent.company = async (tools, company) => {
        answers.push(await tools.saveCompanyLinks(company, { similarTo: [], needEachOther: [] }));
        answers.push(await tools.saveCompanyCard(company, { domains: ['Raiana products'], offers: ['x'], serves: ['y'] }));
        answers.push(await tools.saveCompanyCard(company, { domains: [], offers: ['x'], serves: ['y'] }));
        await tools.saveCompanyCard(company, { domains: ['software'], offers: ['tools'], serves: ['teams'] });
        answers.push(await tools.saveCompanyLinks(company, { similarTo: [company], needEachOther: ['K99'] }));
        return tools.saveCompanyLinks(company, { similarTo: [], needEachOther: [] });
      };
      agent.judge = async (tools, c) => {
        answers.push(await tools.savePairReview('P', c, { targetStrength: 0, companyServiceStrength: 3, description: 'Your companies fit.' }));
        return tools.savePairReview('P', c, { targetStrength: 0, description: 'You both write Rust.' });
      };
      await join('alice', { skills: ['Rust'], job: { company: 'Raiana', title: 'Engineer' } });
      await join('bob', { skills: ['Rust'], job: { company: 'Elsewhere', title: 'Engineer' } });
      // Four answers per company, then the judge's. "Raiana products" is refused for Raiana itself; for the other company it names nobody there.
      expect(answers.map((a) => Object.keys(a as object)[0])).toEqual(['error', 'error', 'error', 'error', 'error', 'saved', 'error', 'error', 'error']);
      expect(JSON.stringify(answers)).toMatch(/has no card yet/);
      expect(JSON.stringify(answers)).toMatch(/companyServiceStrength must be 0/);
      // The companies are not linked, so the pair matches on the skill alone.
      expect((await matchesOf('alice'))[0]).toMatchObject({ score: 1, companyFit: [], description: 'You both write Rust.' });
    });
  });

  it('treats a run that a restart cut off as failed, so it is continued', async () => {
    await start();
    const memory = ctx.app.services.agentMemory;
    await memory.startRun('cut-off', 'link-names', [], new Date().toISOString(), JSON.stringify({ task: { job: 'link-names', brief: 'x', refs: [] }, run: { refs: [], reasons: [], tables: [], companies: [] } }));
    expect(await memory.resumable(new Date().toISOString())).toEqual([]);
    expect(await memory.failInterrupted(new Date().toISOString())).toBe(1);
    expect((await memory.resumable(new Date().toISOString())).map((run) => run.id)).toEqual(['cut-off']);

    await join('alice', { skills: ['Neo4j'] });
    expect(agent.resumed).toEqual([['cut-off', 'link-names']]);
  });

  it('keeps LangGraph checkpoints in the agent memory, readable by a new saver', async () => {
    await start();
    const memory = ctx.app.services.agentMemory;
    await memory.startRun('run-1', 'judge-pairs', ['uid-alice'], new Date().toISOString());
    const State = Annotation.Root({ count: Annotation<number> });
    const graph = (saver: RelateSaver) =>
      new StateGraph(State)
        .addNode('add', (state) => ({ count: state.count + 1 }))
        .addEdge(START, 'add')
        .addEdge('add', END)
        .compile({ checkpointer: saver });
    const config = { configurable: { thread_id: 'run-1' } };
    expect(await graph(new RelateSaver(memory)).invoke({ count: 1 }, config)).toEqual({ count: 2 });

    // A saver that has never seen the run reads it back from the store.
    const later = new RelateSaver(memory);
    expect((await later.getTuple(config))?.checkpoint.channel_values).toMatchObject({ count: 2 });
    expect((await graph(later).getState(config)).values).toEqual({ count: 2 });

    await later.deleteThread('run-1');
    expect(await new RelateSaver(memory).getTuple(config)).toBeUndefined();
  });

  it('continues a graph from its checkpoint: finished steps are not done again', async () => {
    await start();
    const memory = ctx.app.services.agentMemory;
    const State = Annotation.Root({ steps: Annotation<string[]>({ reducer: (a, b) => [...a, ...b], default: () => [] }) });
    let reads = 0;
    let down = true;
    const graph = (saver: RelateSaver) =>
      new StateGraph(State)
        .addNode('read', () => {
          reads++;
          return { steps: ['read'] };
        })
        .addNode('decide', () => {
          if (down) throw new Error('model timed out');
          return { steps: ['decide'] };
        })
        .addEdge(START, 'read')
        .addEdge('read', 'decide')
        .addEdge('decide', END)
        .compile({ checkpointer: saver });
    const config = { configurable: { thread_id: 'run-2' } };
    await expect(graph(new RelateSaver(memory)).invoke({ steps: [] }, config)).rejects.toThrow(/timed out/);

    // Later, with a saver that has only the store to go by: no input means "go on".
    down = false;
    expect(await graph(new RelateSaver(memory)).invoke(null, config)).toEqual({ steps: ['read', 'decide'] });
    expect(reads).toBe(1);
  });
});
