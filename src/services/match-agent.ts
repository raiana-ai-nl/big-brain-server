import { tool } from '@langchain/core/tools';
import { ChatOpenAI } from '@langchain/openai';
import { createDeepAgent, type SubAgent } from 'deepagents';
import { z } from 'zod';
import { MAX_DESCRIPTION, type Toolbox } from './agent-tools.js';
import type { RelateSaver } from './relate-checkpointer.js';

/** The jobs the agent is started for. */
export type AgentJob = 'link-names' | 'describe-companies' | 'judge-pairs' | 'describe-tables';

export interface AgentTask {
  job: AgentJob;
  /** What the agent is asked to do, in words. Refers to people only by their codes. */
  brief: string;
  /** The codes of the people ("P", "C1"), companies ("K1") or tables ("T1") the agent has to handle; empty for a job without any. */
  refs: string[];
}

/** Runs the agent on a task. Everything it finds is saved through the toolbox; nothing is read from its answer. */
export interface AgentRunner {
  readonly enabled: boolean;
  readonly model: string;
  /** With `resume`, the run of this thread is continued from its last checkpoint instead of started. */
  run(task: AgentTask, tools: Toolbox, threadId: string, resume?: boolean): Promise<void>;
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
   When "whyPicked" says nothing about goals, targetStrength is 0.
   Decide the two company strengths the same way, 0 to 3, only when "companies" in shared_between is not null:
   - similarCompanyStrength, when its relation includes "similar": their companies work in the same field. Is this person
     someone the other could usefully compare notes with?
   - companyServiceStrength, when its relation includes "services": one company offers what the other uses. Is this person
     the right contact for that (someone who does or decides that work, not an unrelated role)?
   Both are 0 when "companies" is null.
3. Write the description: one or two sentences, at most ${MAX_DESCRIPTION} characters, on why these two should talk.
   - It is shown to both people, so write it neutrally: "One of you ... the other ...", "You both ...". Never "P" or "C1".
   - Be specific about the subject. Build on what they share or what makes their goals fit.
   - Never name a person, a company or a school. Describe instead: "a regulatory software company", "the same university".
   - Say only what connects them. Do not mention goals that do not go together, scores, or how you were asked.
4. Call save_pair_review with the two codes, the three strengths and the description.`;

const COMPANY_PROMPT = `You work out what a company does from what its people at an event say about their work, and which other companies it belongs with.

${RULES_FOR_ALL}
You never see a company's name, and you must not guess it or use what you know about any company.

For the company you are given:
1. Call get_company_profile_text. It gives, for each attendee who works there, their role, headline and summary.
2. Call save_company_card with:
   - domains: 1 to 4 fields the company works in ("regulatory affairs", "medical devices").
   - offers: 1 to 4 things it makes or does for others ("AI tooling for regulatory documents").
   - serves: 1 to 4 kinds of people or organisations that would use that ("regulatory consultants", "quality teams").
   Use only what the text supports. If it says little, say little.
3. Call list_company_cards to see the cards of all companies, by their codes.
4. Call save_company_links for your company with:
   - similarTo: companies that work in the same field as yours, so their people could compare notes.
   - needEachOther: companies where one offers what the other uses, in either direction.
   Be strict: most companies belong with none, and both lists may be empty. Empty lists still have to be saved.`;

const HOST_PROMPT = `You prepare a table at an event: a small group of attendees who share a subject and will sit together.

${RULES_FOR_ALL}

For the table you are given:
1. Call get_table_members. It gives the subject, the similar subjects the table also covers, and the members' profiles as M1, M2, ...
2. Write:
   - description: one or two sentences, at most ${MAX_DESCRIPTION} characters, on what this table will talk about.
   - topics: 3 to 5 short talking points that fit these particular people, not the subject in general.
   - shares: 1 to 5 things the people here can share with each other, taken from their profiles.
     Write them as "Someone here has ...", "Someone here is ...". Never say who, and never use the codes M1, M2.
   Never name a person, a company or a school. Describe instead: "a regulatory software company".
3. Call save_table_note with the table code, description, topics and shares.`;

const MAIN_PROMPT = `You organise the matching work for an event app.

${RULES_FOR_ALL}

You get one of four jobs:
- "link-names": hand the whole job to the topic-linker subagent, once.
- "describe-companies": the brief lists companies K1, K2, ... Hand each one to the company-analyst subagent, one company per task, in order. Skip none.
- "judge-pairs": the brief lists one person P and candidates C1, C2, ... Go through the candidates in order and
  hand each pair (P with that candidate) to the pair-judge subagent, one pair per task. Skip none.
  Afterwards call get_pair_review for each pair; if one is missing, hand that pair to pair-judge once more.
- "describe-tables": the brief lists tables T1, T2, ... Hand each table to the meetup-host subagent, one table per task. Skip none.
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
    savePairReview: tool(async ({ personA, personB, ...verdict }) => json(await box.savePairReview(personA, personB, verdict)), {
      name: 'save_pair_review',
      description: 'Save the verdict for a pair: how well their goals and their companies go together (each 0 to 3) and why they should talk.',
      schema: z.object({
        personA: ref,
        personB: ref,
        targetStrength: z.number().int().min(0).max(3),
        similarCompanyStrength: z.number().int().min(0).max(3),
        companyServiceStrength: z.number().int().min(0).max(3),
        description: z.string(),
      }),
    }),
    getCompanyProfileText: tool(async ({ company }) => json(await box.getCompanyProfileText(company)), {
      name: 'get_company_profile_text',
      description: 'What the attendees who work at a company say about their work: role, headline, summary. No names.',
      schema: z.object({ company: z.string().describe('A company code from the brief, e.g. "K1"') }),
    }),
    saveCompanyCard: tool(async ({ company, domains, offers, serves }) => json(await box.saveCompanyCard(company, { domains, offers, serves })), {
      name: 'save_company_card',
      description: 'Save what a company works on (domains), what it offers, and who would use that (serves).',
      schema: z.object({ company: z.string(), domains: z.array(z.string()), offers: z.array(z.string()), serves: z.array(z.string()) }),
    }),
    listCompanyCards: tool(async () => json(await box.listCompanyCards()), {
      name: 'list_company_cards',
      description: 'The cards of all companies, by their codes.',
      schema: z.object({}),
    }),
    saveCompanyLinks: tool(async ({ company, similarTo, needEachOther }) => json(await box.saveCompanyLinks(company, { similarTo, needEachOther })), {
      name: 'save_company_links',
      description: 'Save which other companies this one is similar to, and which it fits with as provider or user. Empty lists mean none.',
      schema: z.object({ company: z.string(), similarTo: z.array(z.string()), needEachOther: z.array(z.string()) }),
    }),
    getTableMembers: tool(async ({ table }) => json(await box.getTableMembers(table)), {
      name: 'get_table_members',
      description: "A table's subject and the profiles of the people invited to it, without names.",
      schema: z.object({ table: z.string().describe('A table code from the brief, e.g. "T1"') }),
    }),
    saveTableNote: tool(async ({ table, description, topics, shares }) => json(await box.saveTableNote(table, { description, topics, shares })), {
      name: 'save_table_note',
      description: 'Save what a table will talk about, 3 to 5 talking points, and 1 to 5 things its people can share with each other.',
      schema: z.object({ table: z.string(), description: z.string(), topics: z.array(z.string()), shares: z.array(z.string()) }),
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

/** The agent built with deepagents on an OpenAI model: a main agent that hands out the work and four subagents that do it. */
export class DeepAgentRunner implements AgentRunner {
  readonly enabled: boolean;

  constructor(
    private readonly openai: { apiKey?: string; baseUrl: string; timeoutMs: number },
    readonly model: string,
    private readonly saver: RelateSaver,
  ) {
    this.enabled = openai.apiKey !== undefined;
  }

  async run(task: AgentTask, box: Toolbox, threadId: string, resume = false): Promise<void> {
    const t = tools(box);
    // The library's own default model is Claude, so the OpenAI model is always passed. Responses API: gpt-6-luna refuses tools on Chat Completions.
    const model = new ChatOpenAI({ apiKey: this.openai.apiKey, model: this.model, timeout: this.openai.timeoutMs, maxRetries: 2, useResponsesApi: true, configuration: { baseURL: this.openai.baseUrl } });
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
      {
        name: 'company-analyst',
        description: 'Works out what one company does and which other companies it belongs with, and saves both. Give it the company code, e.g. "K1".',
        systemPrompt: COMPANY_PROMPT,
        tools: [t.getCompanyProfileText, t.saveCompanyCard, t.listCompanyCards, t.saveCompanyLinks, t.recallNotes, t.saveNote],
      },
      {
        name: 'meetup-host',
        description: 'Describes one table of attendees and saves it. Give it the table code, e.g. "T1".',
        systemPrompt: HOST_PROMPT,
        tools: [t.getTableMembers, t.saveTableNote, t.recallNotes, t.saveNote],
      },
    ];
    // No backend is passed: files the agent writes stay in the run's own state, never on the server's disk.
    const agent = createDeepAgent({ model, systemPrompt: MAIN_PROMPT, tools: [t.getPairReview], subagents, checkpointer: this.saver, name: 'match-agent' });
    try {
      // No input on a thread that has checkpoints means: go on from the last one. The saver reads them back from the store.
      const input = resume ? null : { messages: [{ role: 'user', content: `Job: ${task.job}\n\n${task.brief}` }] };
      await agent.invoke(input as Parameters<typeof agent.invoke>[0], { configurable: { thread_id: threadId }, recursionLimit: 150 });
    } finally {
      this.saver.release(threadId);
    }
  }
}
