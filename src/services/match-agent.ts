import { tool } from '@langchain/core/tools';
import { ChatOpenAI } from '@langchain/openai';
import { createDeepAgent, type SubAgent } from 'deepagents';
import { z } from 'zod';
import { MAX_DESCRIPTION, type Toolbox } from './agent-tools.js';
import type { RelateSaver } from './relate-checkpointer.js';

/** The two jobs the agent is started for. */
export type AgentJob = 'link-names' | 'judge-pairs';

export interface AgentTask {
  job: AgentJob;
  /** What the agent is asked to do, in words. Refers to people only by their codes. */
  brief: string;
  /** The codes of the people in this run ("P", "C1"); empty for a job without people. */
  refs: string[];
}

/** Runs the agent on a task. Everything it finds is saved through the toolbox; nothing is read from its answer. */
export interface AgentRunner {
  readonly enabled: boolean;
  readonly model: string;
  run(task: AgentTask, tools: Toolbox, threadId: string): Promise<void>;
}

const RULES_FOR_ALL = `You only know what your tools tell you. Never use what you think you know about a company, a school or a person.
People are referred to by codes such as P and C1. You never learn who they are, and you never guess.
Save every result with the matching save tool. If a save tool answers with an error, fix what it says and save again.
Your final message is not read by anyone: only what you saved counts.`;

const LINKER_PROMPT = `You decide which names of skills, interests and fields of study are closely related.

${RULES_FOR_ALL}

Steps:
1. Call list_unlinked_names. "toCompare" are the names to handle now; "allNames" are all the names they may be linked to.
2. For every name in "toCompare", call save_similar_names once, with the names from "allNames" that are closely related to it.
   Save an empty list when nothing is closely related: that is the usual case, and it still has to be saved.

Closely related means: two people, one with each name, would have a specific subject to talk about.
- Yes: "Neo4j" and "Graph databases"; "Ontologies" and "Knowledge graphs"; "Computer Science" and "Software Engineering".
- No: "Python" and "Marketing"; "AI" and "Leadership"; two names that are merely both technical or both business.
Broad names ("AI", "Management", "Communication") are related to almost nothing. At most 5 names per name; fewer is better.`;

const JUDGE_PROMPT = `You judge whether two attendees of an event should meet, and you write why.

${RULES_FOR_ALL}

For the pair you are given:
1. Call get_profile for both, and shared_between for the two.
2. Decide targetStrength, about their goals at the event only ("whyPicked" in shared_between says which goals go together, and what to check):
   0 = their goals do not go together, or nothing says they do. 1 = a weak fit. 2 = a good fit. 3 = a strong, specific fit.
   When "whyPicked" is empty, targetStrength is 0.
3. Write the description: one or two sentences, at most ${MAX_DESCRIPTION} characters, on why these two should talk.
   - It is shown to both people, so write it neutrally: "One of you ... the other ...", "You both ...". Never "P" or "C1".
   - Be specific about the subject. Build on what they share or what makes their goals fit.
   - Never name a person, a company or a school. Describe instead: "a regulatory software company", "the same university".
4. Call save_pair_review with the two codes, targetStrength and description.`;

const MAIN_PROMPT = `You organise the matching work for an event app.

${RULES_FOR_ALL}

You get one of two jobs:
- "link-names": hand the whole job to the topic-linker subagent, once.
- "judge-pairs": the brief lists one person P and candidates C1, C2, ... Go through the candidates in order and
  hand each pair (P with that candidate) to the pair-judge subagent, one pair per task. Skip none.
  Afterwards call get_pair_review for each pair; if one is missing, hand that pair to pair-judge once more.
Do the work through the subagents. Do not write files.`;

/** The toolbox as LangChain tools. A tool's answer is JSON; an "error" field means it refused. */
function tools(box: Toolbox) {
  const json = (value: unknown) => JSON.stringify(value);
  const ref = z.string().describe('A person code from the brief, e.g. "P" or "C1"');
  return {
    getProfile: tool(async ({ person }) => json(await box.getProfile(person)), {
      name: 'get_profile',
      description: "A person's professional profile: headline, summary, roles, studies, skills, interests, targets. No name.",
      schema: z.object({ person: ref }),
    }),
    sharedBetween: tool(async ({ personA, personB }) => json(await box.sharedBetween(personA, personB)), {
      name: 'shared_between',
      description: 'What two people share or have that is similar, and why they were picked as a possible pair.',
      schema: z.object({ personA: ref, personB: ref }),
    }),
    getPairReview: tool(async ({ personA, personB }) => json(await box.getPairReview(personA, personB)), {
      name: 'get_pair_review',
      description: 'The verdict already saved for a pair, or null.',
      schema: z.object({ personA: ref, personB: ref }),
    }),
    savePairReview: tool(async ({ personA, personB, targetStrength, description }) => json(await box.savePairReview(personA, personB, { targetStrength, description })), {
      name: 'save_pair_review',
      description: 'Save the verdict for a pair: how well their goals go together (0 to 3) and why they should talk.',
      schema: z.object({ personA: ref, personB: ref, targetStrength: z.number().int().min(0).max(3), description: z.string() }),
    }),
    listUnlinkedNames: tool(async () => json(await box.listUnlinkedNames()), {
      name: 'list_unlinked_names',
      description: 'Names of skills, interests and fields of study that still have to be compared, and all names they can be linked to.',
      schema: z.object({}),
    }),
    findSimilarNames: tool(async ({ name }) => json(await box.findSimilarNames(name)), {
      name: 'find_similar_names',
      description: 'The names already linked to this name.',
      schema: z.object({ name: z.string() }),
    }),
    saveSimilarNames: tool(async ({ name, similar }) => json(await box.saveSimilarNames(name, similar)), {
      name: 'save_similar_names',
      description: 'Save which names are closely related to this name. An empty list means none, and marks the name as done.',
      schema: z.object({ name: z.string(), similar: z.array(z.string()) }),
    }),
    recallNotes: tool(async ({ subject }) => json(await box.recallNotes(subject)), {
      name: 'recall_notes',
      description: 'Notes saved in earlier runs about a subject (for example "linking names").',
      schema: z.object({ subject: z.string() }),
    }),
    saveNote: tool(async ({ subject, note }) => json(await box.saveNote(subject, note)), {
      name: 'save_note',
      description: 'Save a short lesson for later runs. Never about a person.',
      schema: z.object({ subject: z.string(), note: z.string() }),
    }),
  };
}

/** The agent built with deepagents on an OpenAI model: a main agent that plans and two subagents that do the work. */
export class DeepAgentRunner implements AgentRunner {
  readonly enabled: boolean;

  constructor(
    private readonly openai: { apiKey?: string; baseUrl: string; timeoutMs: number },
    readonly model: string,
    private readonly saver: RelateSaver,
  ) {
    this.enabled = openai.apiKey !== undefined;
  }

  async run(task: AgentTask, box: Toolbox, threadId: string): Promise<void> {
    const t = tools(box);
    // The library's own default model is Claude, so the OpenAI model is always passed.
    const model = new ChatOpenAI({ apiKey: this.openai.apiKey, model: this.model, timeout: this.openai.timeoutMs, maxRetries: 2, configuration: { baseURL: this.openai.baseUrl } });
    const subagents: SubAgent[] = [
      {
        name: 'topic-linker',
        description: 'Links closely related names of skills, interests and fields of study. Give it the job "link-names".',
        systemPrompt: LINKER_PROMPT,
        tools: [t.listUnlinkedNames, t.findSimilarNames, t.saveSimilarNames, t.recallNotes, t.saveNote],
      },
      {
        name: 'pair-judge',
        description: 'Judges one pair of people and saves the verdict. Give it the two codes, e.g. "P and C2".',
        systemPrompt: JUDGE_PROMPT,
        tools: [t.getProfile, t.sharedBetween, t.getPairReview, t.savePairReview, t.recallNotes, t.saveNote],
      },
    ];
    // No backend is passed: files the agent writes stay in the run's own state, never on the server's disk.
    const agent = createDeepAgent({ model, systemPrompt: MAIN_PROMPT, tools: [t.getPairReview], subagents, checkpointer: this.saver, name: 'match-agent' });
    try {
      await agent.invoke(
        { messages: [{ role: 'user', content: `Job: ${task.job}\n\n${task.brief}` }] },
        { configurable: { thread_id: threadId }, recursionLimit: 150 },
      );
    } finally {
      this.saver.release(threadId);
    }
  }
}
