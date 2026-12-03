import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Toolbox } from '../../src/services/agent-tools.js';
import type { AgentRunner, AgentTask } from '../../src/services/match-agent.js';
import { auth, createTestApp, personBatch, registerDevice, tempDir, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;

const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;
const SCHEDULE = {
  venue: 'Conference Centre, Street 1',
  timezone: 'Europe/Amsterdam',
  slots: [
    { id: 'a1', room: 'Room A', start: '2099-06-01T10:00', end: '2099-06-01T10:30', capacity: 3 },
    { id: 'b1', room: 'Room B', start: '2099-06-01T11:00', end: '2099-06-01T11:30' },
  ],
};

describe('meetups', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  /** An app with a slots file; groups form from two people on, unless the test says otherwise. */
  async function start(options: { schedule?: object | null; minSize?: number; agent?: AgentRunner } = {}) {
    const dir = tempDir();
    const slotsPath = path.join(dir, 'slots.json');
    if (options.schedule !== null) fs.writeFileSync(slotsPath, JSON.stringify(options.schedule ?? SCHEDULE));
    ctx = await createTestApp({
      dbPath: path.join(dir, 'relate'),
      env: { MEETUP_SLOTS_PATH: slotsPath, MEETUP_MIN_SIZE: String(options.minSize ?? 2) },
      ...(options.agent ? { agent: options.agent } : {}),
    });
  }

  /** Registers a phone (with a push token unless told not to) and pushes the person's graph; waits for the background work. */
  async function join(user: User, skills: string[], options: { batchId?: string; pushToken?: boolean; interests?: string[] } = {}) {
    const deviceId = `${user}-phone`;
    const person = { id: `${user}-id`, name: user, skills, interests: options.interests ?? [] };
    await registerDevice(ctx.app, user, { deviceId, personId: person.id, ...(options.pushToken === false ? {} : { pushToken: token(user) }) });
    const res = await call(user, 'POST', '/sync/push', personBatch(deviceId, options.batchId ?? 'b1', person));
    expect(res.statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const meetupsOf = async (user: User) => (await call(user, 'GET', '/meetups')).json().meetups;
  const groups = () => ctx.app.services.meetupStore.groups();
  const events = () => ctx.app.services.meetupStore.events().map((e) => [e.event, e.uid, e.deviceId, e.detail]);
  const invites = () => ctx.push.sent.filter((s) => s.payload.event === 'MEETUP_INVITE');

  it('groups people who share a skill into the first slot and pushes each an invite', async () => {
    await start();
    await join('alice', ['Neo4j', 'Rust']);
    expect(groups()).toEqual([]);
    expect(await meetupsOf('alice')).toEqual([]);
    expect(invites()).toEqual([]);

    await join('bob', ['Neo4j']);
    const [group] = groups();
    expect(group).toMatchObject({ skillId: 'Skill:neo4j', slotId: 'a1', memberUids: ['uid-alice', 'uid-bob'] });

    // One push per person, with only the meetup id and a fixed line of text.
    expect(invites().map((s) => s.tokens).flat().sort()).toEqual([token('alice'), token('bob')].sort());
    expect(invites()[0]!.payload).toEqual({
      event: 'MEETUP_INVITE',
      data: { meetupId: group!.id },
      alert: { title: 'Big Brain', body: 'You are invited to a meetup' },
    });
    expect(JSON.stringify(invites())).not.toMatch(/Neo4j|Room A|alice-id|bob-id/);

    // The app reads the invite itself: what, where, when, and how many people.
    expect(await meetupsOf('alice')).toEqual([
      {
        id: group!.id,
        skill: 'Neo4j',
        interest: null,
        room: 'Room A',
        venue: 'Conference Centre, Street 1',
        startsAt: '2099-06-01T08:00:00.000Z',
        endsAt: '2099-06-01T08:30:00.000Z',
        timezone: 'Europe/Amsterdam',
        people: 2,
        recommended: true,
        myDecision: 'PENDING',
        going: 0,
        notGoing: 0,
        pending: 2,
        coveredTopics: [],
        description: null,
        topics: [],
        shares: [],
      },
    ]);
    expect((await meetupsOf('bob'))[0].id).toBe(group!.id);

    expect(events()).toEqual([
      ['GROUP_CREATED', null, null, 'Skill:neo4j'],
      ['MEMBER_ADDED', 'uid-alice', null, null],
      ['MEMBER_ADDED', 'uid-bob', null, null],
      ['INVITE_SENT', 'uid-alice', 'alice-phone', null],
      ['INVITE_SENT', 'uid-bob', 'bob-phone', null],
    ]);
  });

  it('groups people who share only an interest, and says so in the invite', async () => {
    await start();
    await join('alice', ['Rust'], { interests: ['Ontology'] });
    await join('bob', ['Figma'], { interests: ['Ontology'] });
    expect(groups()[0]).toMatchObject({ skillId: 'Interest:ontology', slotId: 'a1', memberUids: ['uid-alice', 'uid-bob'] });
    expect(await meetupsOf('bob')).toMatchObject([{ skill: null, interest: 'Ontology', room: 'Room A', people: 2 }]);
    expect(invites()).toHaveLength(2);
  });

  it('lets a later person join an interest group like a skill group', async () => {
    await start({ minSize: 2 });
    await join('alice', ['Neo4j'], { interests: ['Ontology'] });
    await join('mallory', ['Cobol'], { interests: ['Ontology'] });
    await join('bob', ['Neo4j'], { interests: ['Ontology'] });
    // Alice and Mallory were placed on the interest first; Bob joins them there.
    expect(groups()[0]).toMatchObject({ skillId: 'Interest:ontology', memberUids: ['uid-alice', 'uid-mallory', 'uid-bob'] });
    // Alice and Bob also share a skill, so they get a second table for it, at another time.
    expect(groups()).toHaveLength(2);
    expect(groups()[1]).toMatchObject({ skillId: 'Skill:neo4j', slotId: 'b1', memberUids: ['uid-alice', 'uid-bob'] });
  });

  it('records each person\'s answer, and counts invited, going, not going and pending', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Neo4j']);
    const id = groups()[0]!.id;
    const decide = (user: User, going: boolean) => call(user, 'POST', `/meetups/${id}/decision`, { going });
    expect((await meetupsOf('alice'))[0]).toMatchObject({ people: 3, myDecision: 'PENDING', going: 0, notGoing: 0, pending: 3 });

    const yes = await decide('alice', true);
    expect(yes.statusCode).toBe(200);
    expect(yes.json()).toMatchObject({ id, myDecision: 'GOING', going: 1, notGoing: 0, pending: 2 });
    await decide('bob', false);
    // Each sees their own answer and the same counts; Mallory has not answered.
    expect((await meetupsOf('bob'))[0]).toMatchObject({ people: 3, myDecision: 'NOT_GOING', going: 1, notGoing: 1, pending: 1 });
    expect((await meetupsOf('mallory'))[0]).toMatchObject({ myDecision: 'PENDING', going: 1, notGoing: 1, pending: 1 });

    // The same answer again is not logged twice; a changed answer is.
    await decide('alice', true);
    await decide('bob', true);
    expect((await meetupsOf('bob'))[0]).toMatchObject({ myDecision: 'GOING', going: 2, notGoing: 0, pending: 1 });
    expect(events().filter(([event]) => event === 'GOING' || event === 'NOT_GOING')).toEqual([
      ['GOING', 'uid-alice', null, null],
      ['NOT_GOING', 'uid-bob', null, null],
      ['GOING', 'uid-bob', null, null],
    ]);
    // Declining never takes someone out of the group.
    expect(groups()[0]!.memberUids).toHaveLength(3);
  });

  it('takes an answer only for a meetup that exists, and only before it starts', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('dave', ['Cobol']);
    const id = groups()[0]!.id;
    expect((await call('alice', 'POST', '/meetups/unknown/decision', { going: true })).statusCode).toBe(404);
    expect((await call('alice', 'POST', `/meetups/${id}/decision`, {})).statusCode).toBe(400);

    ctx.app.services.matchStore.db.prepare("UPDATE meetup_groups SET starts_at = '2000-01-01T10:00:00.000Z'").run();
    expect((await call('alice', 'POST', `/meetups/${id}/decision`, { going: true })).statusCode).toBe(409);
    expect((await meetupsOf('alice'))[0]).toMatchObject({ myDecision: 'PENDING', pending: 2 });
  });

  it('lists every meetup, marking the caller\'s own as recommended', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    await join('dave', ['Cobol']);
    const all = async (user: User) => (await call(user, 'GET', '/meetups/all')).json().meetups as { skill: string; recommended: boolean; room: string; people: number; myDecision: string }[];
    await call('alice', 'POST', `/meetups/${groups()[0]!.id}/decision`, { going: true });

    expect((await all('alice')).map((m) => [m.skill, m.room, m.recommended, m.people, m.myDecision])).toEqual([
      ['Neo4j', 'Room A', true, 2, 'GOING'],
      ['Cobol', 'Room B', false, 2, 'PENDING'],
    ]);
    expect((await all('dave')).map((m) => [m.skill, m.recommended])).toEqual([['Neo4j', false], ['Cobol', true]]);
    // The recommended list stays the caller's own only, and nobody is named in either.
    expect(await meetupsOf('alice')).toHaveLength(1);
    expect(JSON.stringify(await all('alice'))).not.toMatch(/uid-|alice|bob|mallory|dave/);
  });

  it('lets a person go to a meetup they were not invited to, next to their own', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    await join('dave', ['Cobol']);
    const [neo4j, cobol] = groups();
    const all = async (user: User) => (await call(user, 'GET', '/meetups/all')).json().meetups as { id: string; recommended: boolean; people: number; myDecision: string; going: number; pending: number }[];

    const joined = await call('alice', 'POST', `/meetups/${cobol!.id}/decision`, { going: true });
    expect(joined.statusCode).toBe(200);
    // Still not her recommended one, and the invited count stays: she is counted as going only.
    expect(joined.json()).toMatchObject({ id: cobol!.id, recommended: false, people: 2, myDecision: 'GOING', going: 1, pending: 2 });
    expect((await all('dave'))[1]).toMatchObject({ people: 2, going: 1, pending: 2 });
    expect(await meetupsOf('alice')).toMatchObject([{ id: neo4j!.id, recommended: true, myDecision: 'PENDING' }]);
    expect(groups()[1]!.memberUids).toEqual(['uid-dave', 'uid-mallory']);
    expect(events().filter(([event]) => event === 'GOING')).toEqual([['GOING', 'uid-alice', null, null]]);

    // She can change her mind there too, and answer her own separately.
    await call('alice', 'POST', `/meetups/${cobol!.id}/decision`, { going: false });
    await call('alice', 'POST', `/meetups/${neo4j!.id}/decision`, { going: true });
    expect((await all('alice')).map((m) => [m.recommended, m.myDecision, m.going])).toEqual([[true, 'GOING', 1], [false, 'NOT_GOING', 0]]);
  });

  it('refuses someone who was not invited once the meetup is full', async () => {
    await start({ schedule: { ...SCHEDULE, slots: [{ ...SCHEDULE.slots[0], capacity: 2 }, SCHEDULE.slots[1]] } });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    const id = groups()[0]!.id;
    const res = await call('mallory', 'POST', `/meetups/${id}/decision`, { going: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/full/);
    // The invited keep their seat whatever happens.
    expect((await call('alice', 'POST', `/meetups/${id}/decision`, { going: true })).statusCode).toBe(200);
  });

  it('upgrades a meetup file from when a person could only be in one meetup', async () => {
    const dir = tempDir();
    const dbFile = path.join(dir, 'matches.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(dbFile);
    old.exec(`CREATE TABLE meetup_members (uid TEXT PRIMARY KEY, group_id TEXT NOT NULL, joined_at TEXT NOT NULL);
      INSERT INTO meetup_members VALUES ('uid-alice', 'g1', '2026-12-01T10:00:00.000Z');`);
    old.close();
    const { MeetupStore } = await import('../../src/services/meetup-store.js');
    const db = new DatabaseSync(dbFile);
    const store = new MeetupStore(db);
    expect(store.decisions('g1')).toEqual([{ uid: 'uid-alice', decision: 'PENDING', invited: true }]);
    store.decide('g2', 'uid-alice', 'GOING', '2026-12-01T11:00:00.000Z');
    expect(store.decisions('g2')).toEqual([{ uid: 'uid-alice', decision: 'GOING', invited: false }]);
    db.close();
    ctx = await createTestApp();
  });

  describe('with the agent', () => {
    /** Stands in for the model: links the names a test gives it and describes every table it is handed. */
    class ScriptedAgent implements AgentRunner {
      readonly enabled = true;
      readonly model = 'scripted';
      readonly tasks: AgentTask[] = [];
      links: Record<string, string[]> = {};
      note = { description: 'A table for people who work with graph databases.', topics: ['Graph RAG', 'Modelling', 'Query tips'], shares: ['Someone here has run a graph database in production.'] };
      seen = '';
      answers: unknown[] = [];

      async run(task: AgentTask, tools: Toolbox, _threadId: string, resume = false): Promise<void> {
        if (!resume) this.tasks.push(task);
        if (task.job === 'link-names') for (const name of (await tools.listUnlinkedNames()).toCompare) await tools.saveSimilarNames(name, this.links[name] ?? []);
        if (task.job === 'judge-pairs') for (const c of task.refs.filter((ref) => ref !== 'P')) await tools.savePairReview('P', c, { targetStrength: 0, description: 'You share a subject.' });
        if (task.job === 'describe-tables') {
          for (const table of task.refs) {
            this.seen += JSON.stringify(await tools.getTableMembers(table));
            this.answers.push(await tools.saveTableNote(table, this.note));
          }
        }
      }
    }

    it('fills one table with people whose skills and interests are similar, not the same', async () => {
      const agent = new ScriptedAgent();
      agent.links = { Neo4j: ['Cypher', 'Graph databases'] };
      // The first room of the default schedule seats three; this test needs a fourth seat.
      await start({ minSize: 3, agent, schedule: { ...SCHEDULE, slots: [{ ...SCHEDULE.slots[0], capacity: 8 }, SCHEDULE.slots[1]] } });
      await join('alice', ['Neo4j']);
      await join('bob', ['Cypher']);
      expect(groups()).toEqual([]);
      await join('mallory', ['Rust'], { interests: ['Graph databases'] });

      expect(groups()).toHaveLength(1);
      expect(groups()[0]!.memberUids.sort()).toEqual(['uid-alice', 'uid-bob', 'uid-mallory']);
      const [mine] = await meetupsOf('bob');
      expect([mine.skill, mine.interest].filter(Boolean)).toHaveLength(1);
      expect([mine.skill ?? mine.interest, ...mine.coveredTopics].sort()).toEqual(['Cypher', 'Graph databases', 'Neo4j']);
      expect(invites()).toHaveLength(3);

      // A newcomer with yet another similar name joins the same table.
      agent.links = { 'Graph data modelling': ['Neo4j'] };
      await join('dave', ['Graph data modelling']);
      expect(groups()).toHaveLength(1);
      expect(groups()[0]!.memberUids).toContain('uid-dave');
    });

    it('describes a table, and writes it again when more people are invited but not when someone answers', async () => {
      const agent = new ScriptedAgent();
      await start({ agent });
      await join('alice', ['Neo4j']);
      await join('bob', ['Neo4j']);
      const describing = () => agent.tasks.filter((task) => task.job === 'describe-tables').length;
      expect((await meetupsOf('alice'))[0]).toMatchObject({ description: agent.note.description, topics: agent.note.topics, shares: agent.note.shares });
      expect(describing()).toBe(1);
      // The agent saw the profiles, but nobody's name, id or email.
      expect(agent.seen).toMatch(/"subject":"Neo4j"/);
      expect(agent.seen).not.toMatch(/alice|bob|uid-|@/i);

      await call('alice', 'POST', `/meetups/${groups()[0]!.id}/decision`, { going: true });
      await join('alice', ['Neo4j'], { batchId: 'b2' });
      expect(describing()).toBe(1);

      agent.note = { ...agent.note, description: 'A bigger table on graph databases.' };
      await join('mallory', ['Neo4j']);
      expect(describing()).toBe(2);
      expect((await meetupsOf('mallory'))[0]).toMatchObject({ description: 'A bigger table on graph databases.', people: 3 });
      expect(events().filter(([event]) => event === 'DESCRIPTION_WRITTEN')).toHaveLength(2);
    });

    it('refuses a table note that names someone or has the wrong shape', async () => {
      const agent = new ScriptedAgent();
      agent.note = { description: 'A table for Raiana people.', topics: ['a', 'b', 'c'], shares: ['Someone here builds graphs.'] };
      await start({ agent });
      await registerDevice(ctx.app, 'alice', { deviceId: 'alice-phone', personId: 'alice-id' });
      await call('alice', 'POST', '/sync/push', personBatch('alice-phone', 'b1', { id: 'alice-id', name: 'alice', skills: ['Neo4j'], companies: ['Raiana'] }));
      await ctx.app.services.notifications.drain();
      await join('bob', ['Neo4j']);
      expect(JSON.stringify(agent.answers)).toMatch(/Do not name people, companies or schools/);
      expect((await meetupsOf('bob'))[0]).toMatchObject({ description: null, topics: [], shares: [] });

      agent.answers = [];
      agent.note = { description: 'Fine.', topics: ['only one'], shares: ['M1 can explain graphs.'] };
      await join('bob', ['Neo4j'], { batchId: 'b2' });
      expect(JSON.stringify(agent.answers)).toMatch(/3 to 5 topics/);
    });
  });

  it('adds a later person to the existing group and invites only them', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    ctx.push.sent = [];

    await join('mallory', ['Cobol', 'Neo4j']);
    expect(groups()).toHaveLength(1);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob', 'uid-mallory']);
    expect(invites().map((s) => s.tokens).flat()).toEqual([token('mallory')]);
    // Everyone sees the new head count.
    expect((await meetupsOf('alice'))[0].people).toBe(3);
  });

  it('never invites anyone twice to the same table, however often they sync', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('alice', ['Neo4j'], { batchId: 'b2' });
    await join('bob', ['Neo4j'], { batchId: 'b2' });
    expect(groups()).toHaveLength(1);
    expect(invites().map((s) => s.tokens).flat()).toHaveLength(2);
  });

  it('invites a person to more tables for other subjects, up to the limit and never two at the same time', async () => {
    const slot = (id: string, start: string, end: string) => ({ id, room: `Room ${id}`, start: `2099-06-01T${start}`, end: `2099-06-01T${end}` });
    // Two rooms at ten, then one each at eleven, twelve and one.
    const schedule = { ...SCHEDULE, slots: [slot('a', '10:00', '10:30'), slot('b', '10:00', '10:30'), slot('c', '11:00', '11:30'), slot('d', '12:00', '12:30'), slot('e', '13:00', '13:30')] };
    await start({ schedule });
    await join('alice', ['Neo4j', 'Rust', 'Figma', 'Cobol']);
    await join('bob', ['Neo4j', 'Rust', 'Figma', 'Cobol']);

    const mine = (await meetupsOf('alice')) as { id: string; skill: string; room: string; startsAt: string; recommended: boolean }[];
    // Four shared skills, but three tables each: the limit.
    expect(mine).toHaveLength(3);
    expect(mine.every((m) => m.recommended)).toBe(true);
    expect(new Set(mine.map((m) => m.skill)).size).toBe(3);
    // The second room at ten stays empty for them: nobody sits at two tables at once.
    expect(mine.map((m) => m.room)).toEqual(['Room a', 'Room c', 'Room d']);
    expect(new Set(mine.map((m) => m.startsAt)).size).toBe(3);
    // One push per table and person, and each table is answered on its own.
    expect(invites().map((s) => s.tokens).flat()).toHaveLength(6);
    await call('alice', 'POST', `/meetups/${mine[0]!.id}/decision`, { going: true });
    expect((await meetupsOf('alice')).map((m: { myDecision: string }) => m.myDecision)).toEqual(['GOING', 'PENDING', 'PENDING']);

    await join('alice', ['Neo4j', 'Rust', 'Figma', 'Cobol'], { batchId: 'b2' });
    expect(groups()).toHaveLength(3);
    expect(invites().map((s) => s.tokens).flat()).toHaveLength(6);
  });

  it('waits until enough people share a skill', async () => {
    await start({ minSize: 3 });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    expect(groups()).toEqual([]);
    await join('mallory', ['Neo4j']);
    expect(groups()[0]!.memberUids).toHaveLength(3);
    expect(invites().map((s) => s.tokens).flat()).toHaveLength(3);
  });

  it('logs once when a skill has enough people but no slot is left', async () => {
    await start({ schedule: { ...SCHEDULE, slots: [{ ...SCHEDULE.slots[0], capacity: 2 }] } });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Neo4j']);
    await join('dave', ['Neo4j']);
    // The only slot is full and taken: mallory and dave would make a second group, but there is no room.
    expect(groups()).toHaveLength(1);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob']);
    expect(await meetupsOf('dave')).toEqual([]);
    expect(events().filter(([event]) => event === 'NO_SLOT_LEFT')).toEqual([['NO_SLOT_LEFT', null, null, 'Skill:neo4j']]);
    await join('dave', ['Neo4j'], { batchId: 'b2' });
    expect(events().filter(([event]) => event === 'NO_SLOT_LEFT')).toHaveLength(1);
  });

  it('places a person whose phone has no push token and logs the invite as skipped', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j'], { pushToken: false });
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob']);
    expect(invites().map((s) => s.tokens).flat()).toEqual([token('alice')]);
    expect(events()).toContainEqual(['INVITE_SKIPPED', 'uid-bob', 'bob-phone', 'no push token']);
    // Without a push the invite is still there when the app asks.
    expect((await meetupsOf('bob'))[0]).toMatchObject({ skill: 'Neo4j', room: 'Room A' });
  });

  it('keeps the group when the push fails, and logs the reason', async () => {
    await start();
    await join('alice', ['Neo4j']);
    ctx.push.failWith = new Error('FCM unavailable');
    await join('bob', ['Neo4j']);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob']);
    expect(events().filter(([event]) => event === 'INVITE_FAILED')).toEqual([
      ['INVITE_FAILED', 'uid-alice', 'alice-phone', 'FCM unavailable'],
      ['INVITE_FAILED', 'uid-bob', 'bob-phone', 'FCM unavailable'],
    ]);
    expect(await meetupsOf('bob')).toHaveLength(1);
  });

  it('records that a device confirmed the invite, for that device and that meetup only', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    const [{ id }] = await meetupsOf('alice');

    const res = await call('alice', 'POST', `/meetups/${id}/received`, { deviceId: 'alice-phone' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ deviceId: 'alice-phone', sentAt: expect.any(String), receivedAt: expect.any(String) });
    // Confirming again keeps the first time.
    const again = await call('alice', 'POST', `/meetups/${id}/received`, { deviceId: 'alice-phone' });
    expect(again.json().receivedAt).toBe(res.json().receivedAt);
    expect(events().filter(([event]) => event === 'INVITE_RECEIVED')).toEqual([['INVITE_RECEIVED', 'uid-alice', 'alice-phone', null]]);

    // Somebody else's device, somebody who is not in the meetup, an unknown meetup.
    expect((await call('alice', 'POST', `/meetups/${id}/received`, { deviceId: 'bob-phone' })).statusCode).toBe(403);
    expect((await call('mallory', 'POST', `/meetups/${id}/received`, { deviceId: 'mallory-phone' })).statusCode).toBe(404);
    expect((await call('alice', 'POST', '/meetups/unknown/received', { deviceId: 'alice-phone' })).statusCode).toBe(404);
  });

  it('does nothing when there is no slots file', async () => {
    await start({ schedule: null });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    expect(ctx.app.services.meetups.enabled).toBe(false);
    expect(groups()).toEqual([]);
    expect(events()).toEqual([]);
    expect(invites()).toEqual([]);
    expect(await meetupsOf('alice')).toEqual([]);
  });

  it('refuses to start with a slots file that makes no sense', async () => {
    await start({ schedule: null });
    const bad = { ...SCHEDULE, slots: [{ id: 'a1', room: 'Room A', start: '2099-06-01T10:30', end: '2099-06-01T10:00' }] };
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'slots.json'), JSON.stringify(bad));
    await expect(createTestApp({ dbPath: path.join(dir, 'relate'), env: { MEETUP_SLOTS_PATH: path.join(dir, 'slots.json') } })).rejects.toThrow(
      /"end" must be after "start"/,
    );
  });

  it('on revoke, takes the person out of their group and removes their lines from the log', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    const removed = await ctx.app.services.matching.forget(USERS.alice.uid);
    expect(removed.meetups).toBe(1);
    expect(groups()[0]!.memberUids).toEqual(['uid-bob']);
    expect(await meetupsOf('alice')).toEqual([]);
    expect(events().some(([, uid]) => uid === 'uid-alice')).toBe(false);
    expect(events().some(([, uid]) => uid === 'uid-bob')).toBe(true);
  });
});
