import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, tempDir, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;

const ROOMS = {
  venue: 'Conference Centre',
  timezone: 'UTC',
  slots: [
    { id: 'noon', room: 'Room A', start: '2099-06-01T12:00', end: '2099-06-01T12:30' },
    { id: 'two', room: 'Room A', start: '2099-06-01T14:00', end: '2099-06-01T14:30' },
  ],
};

describe('people who met in person', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx.app.close();
  });

  async function start(minSize = 3) {
    const dir = tempDir();
    const slotsPath = path.join(dir, 'slots.json');
    fs.writeFileSync(slotsPath, JSON.stringify(ROOMS));
    ctx = await createTestApp({ dbPath: path.join(dir, 'relate'), env: { MEETUP_SLOTS_PATH: slotsPath, MEETUP_MIN_SIZE: String(minSize) } });
  }

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const matchesOf = async (user: User) => (await call(user, 'GET', '/matches')).json().matches as { id: string; met: boolean; status: string }[];
  const groups = () => ctx.app.services.meetupStore.groups();

  async function join(user: User, skills: string[], batchId = 'b1') {
    const deviceId = `${user}-phone`;
    const person = { id: `${user}-id`, name: user, skills };
    await registerDevice(ctx.app, user, { deviceId, personId: person.id });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, batchId, person))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  /** Alice and Bob share a skill, accept each other, and are recorded as having met. Returns their match id. */
  async function aliceAndBobMet(aliceSkills = ['Neo4j'], bobSkills = ['Neo4j']): Promise<string> {
    await join('alice', aliceSkills);
    await join('bob', bobSkills);
    const id = (await matchesOf('alice'))[0]!.id;
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    ctx.app.services.matching.confirmMet(id);
    return id;
  }

  it('can only be recorded once both accepted, and shows on the match for both', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    const id = (await matchesOf('alice'))[0]!.id;
    expect((await matchesOf('alice'))[0]).toMatchObject({ met: false });

    // Not before both said yes.
    expect(() => ctx.app.services.matching.confirmMet(id)).toThrow(/after both accepted/);
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(() => ctx.app.services.matching.confirmMet(id)).toThrow(/after both accepted/);
    expect(() => ctx.app.services.matching.confirmMet('unknown')).toThrow(/not found/);

    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    ctx.app.services.matching.confirmMet(id);
    ctx.app.services.matching.confirmMet(id); // again: harmless, logged once
    expect((await matchesOf('alice'))[0]).toMatchObject({ status: 'ACCEPTED', met: true });
    expect((await matchesOf('bob'))[0]).toMatchObject({ met: true });
    expect(ctx.app.services.matchStore.events(id).filter((e) => e.event === 'MET_CONFIRMED')).toHaveLength(1);
  });

  it('is met once both phones report it', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    const id = (await matchesOf('alice'))[0]!.id;

    // Not before both accepted, and not for someone outside the match.
    expect((await call('alice', 'POST', `/matches/${id}/met`)).statusCode).toBe(409);
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    expect((await call('mallory', 'POST', `/matches/${id}/met`)).statusCode).toBe(404);

    // One report is not enough, however often it is sent.
    expect((await call('alice', 'POST', `/matches/${id}/met`)).json()).toMatchObject({ id, met: false });
    expect((await call('alice', 'POST', `/matches/${id}/met`)).json()).toMatchObject({ met: false });
    expect((await matchesOf('bob'))[0]).toMatchObject({ met: false });

    expect((await call('bob', 'POST', `/matches/${id}/met`)).json()).toMatchObject({ id, met: true });
    expect((await call('alice', 'POST', `/matches/${id}/met`)).json()).toMatchObject({ met: true });
    const events = ctx.app.services.matchStore.events(id).map((e) => e.event);
    expect(events.filter((e) => e === 'MET_REPORTED')).toHaveLength(2);
    expect(events.filter((e) => e === 'MET_CONFIRMED')).toHaveLength(1);
  });

  it('takes the report by person id, as a phone knows it after scanning a code', async () => {
    await start();
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    await join('mallory', ['Cobol']);
    const id = (await matchesOf('alice'))[0]!.id;
    const met = async (user: User, personId: string) => (await call(user, 'POST', '/met', { personId })).json();

    // No accepted match yet, no match at all, an unknown person: nothing is recorded.
    expect(await met('alice', 'bob-id')).toEqual({ matchId: null, met: false });
    expect(await met('alice', 'mallory-id')).toEqual({ matchId: null, met: false });
    expect(await met('alice', 'nobody')).toEqual({ matchId: null, met: false });

    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    expect(await met('alice', 'bob-id')).toEqual({ matchId: id, met: false });
    expect(await met('bob', 'alice-id')).toEqual({ matchId: id, met: true });
    expect((await matchesOf('alice'))[0]).toMatchObject({ met: true });
  });

  it('hands over the other person\'s whole graph only after they met', async () => {
    await start();
    await join('alice', ['Neo4j', 'Rust']);
    await join('bob', ['Neo4j', 'Figma']);
    const id = (await matchesOf('alice'))[0]!.id;

    // Pending, then accepted by both: still not enough.
    expect((await call('alice', 'GET', `/matches/${id}/graph`)).statusCode).toBe(403);
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    const early = await call('alice', 'GET', `/matches/${id}/graph`);
    expect(early.statusCode).toBe(403);
    expect(early.json().message).toMatch(/met in person/);

    ctx.app.services.matching.confirmMet(id);
    const res = await call('alice', 'GET', `/matches/${id}/graph`);
    expect(res.statusCode).toBe(200);
    // Bob's graph as his phone sent it: his Person and his skills, including the one Alice shares, but not Alice's own.
    expect(res.json()).toEqual({
      personId: 'bob-id',
      nodes: [
        { id: 'Skill:figma', labels: ['Skill'], properties: { name: 'Figma', key: 'figma' } },
        { id: 'Skill:neo4j', labels: ['Skill'], properties: { name: 'Neo4j', key: 'neo4j' } },
        { id: 'bob-id', labels: ['Person'], properties: { name: 'bob', headline: "bob's headline" } },
      ],
      relationships: [
        { type: 'HAS_SKILL', from: 'bob-id', to: 'Skill:figma', properties: {} },
        { type: 'HAS_SKILL', from: 'bob-id', to: 'Skill:neo4j', properties: {} },
      ],
    });
    expect(JSON.stringify(res.json())).not.toMatch(/bb_|alice|Rust/);
    // And Bob gets Alice's.
    expect((await call('bob', 'GET', `/matches/${id}/graph`)).json().personId).toBe('alice-id');
  });

  it('keeps the graph from anyone who is not in the match', async () => {
    await start();
    const id = await aliceAndBobMet();
    await join('mallory', ['Cobol']);
    expect((await call('mallory', 'GET', `/matches/${id}/graph`)).statusCode).toBe(404);
    expect((await call('alice', 'GET', '/matches/unknown/graph')).statusCode).toBe(404);
  });

  it('still places people who met one to one in group meetups', async () => {
    await start(3);
    await aliceAndBobMet();
    // Meeting a match changes nothing for groups: they are invited like anyone else and decide themselves.
    await join('mallory', ['Neo4j']);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob', 'uid-mallory']);
    expect((await call('alice', 'GET', '/meetups')).json().meetups).toHaveLength(1);
  });

  it('still groups everyone when nobody has met yet', async () => {
    await start(3);
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    const id = (await matchesOf('alice'))[0]!.id;
    // Accepting is not meeting: both stay eligible.
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    await join('mallory', ['Neo4j']);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob', 'uid-mallory']);
  });

  it('does not take someone out of a group they were already in when they meet', async () => {
    await start(2);
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob']);
    const id = (await matchesOf('alice'))[0]!.id;
    await call('alice', 'POST', `/matches/${id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${id}/decision`, { accept: true });
    ctx.app.services.matching.confirmMet(id);

    await join('mallory', ['Neo4j']);
    // The group keeps Alice and Bob, and still takes a newcomer.
    expect(groups()).toHaveLength(1);
    expect(groups()[0]!.memberUids).toEqual(['uid-alice', 'uid-bob', 'uid-mallory']);
    expect((await call('alice', 'GET', '/meetups')).json().meetups).toHaveLength(1);
  });

  it('keeps each room in SQLite with a status that follows the groups', async () => {
    await start(2);
    const timetable = () => ctx.app.services.resources.all().map((slot) => [slot.name, slot.startsAt.slice(11, 16), slot.status, slot.bookingId !== null]);
    expect(timetable()).toEqual([
      ['Room A', '12:00', 'AVAILABLE', false],
      ['Room A', '14:00', 'AVAILABLE', false],
    ]);
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    expect(timetable()).toEqual([
      ['Room A', '12:00', 'OCCUPIED', true],
      ['Room A', '14:00', 'AVAILABLE', false],
    ]);
    expect(ctx.app.services.resources.all()[0]!.bookingId).toBe(groups()[0]!.id);
  });
});
