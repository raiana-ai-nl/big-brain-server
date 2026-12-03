import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, tempDir, USERS, type TestContext } from '../helpers/app.js';
import { loadEventsFile } from '../../src/services/event-store.js';

type User = keyof typeof USERS;
const token = (n: string) => `fcm-${n}-${'x'.repeat(40)}`;

const SUMMIT = { id: 'summit', name: 'Raiana Summit', city: 'Amsterdam', venue: 'Kromhouthal', startsAt: '2026-12-04T09:00:00+01:00', cover: 'stage', people: 128 };
const CONNECT = { id: 'connect', name: 'Neo4j Connect', city: 'Utrecht', venue: 'Jaarbeurs', startsAt: '2026-12-16T10:00:00+01:00', cover: 'hall' };

describe('events', () => {
  let ctx: TestContext;
  afterEach(async () => {
    await ctx?.app.close();
  });

  /** Starts the server on `dir`, with this events file (or none). */
  async function start(dir: string, file?: object) {
    const eventsPath = path.join(dir, 'events.json');
    if (file) fs.writeFileSync(eventsPath, JSON.stringify(file));
    ctx = await createTestApp({ dbPath: path.join(dir, 'relate'), env: { EVENTS_PATH: eventsPath } });
  }

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });

  async function join(user: User, skills: string[], pushToken?: string) {
    const deviceId = `${user}-phone`;
    await registerDevice(ctx.app, user, { deviceId, personId: `${user}-id`, ...(pushToken ? { pushToken } : {}) });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, 'b1', { id: `${user}-id`, name: user, skills }))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  it('lists the events of the file, in its order, with the current one marked', async () => {
    await start(tempDir(), { current: 'summit', events: [SUMMIT, CONNECT] });
    const res = await call('alice', 'GET', '/events');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      events: [
        { ...SUMMIT, current: true },
        { ...CONNECT, people: 0, current: false },
      ],
    });
  });

  it('has no events, and matches without one, when there is no file', async () => {
    await start(tempDir());
    expect((await call('alice', 'GET', '/events')).json()).toEqual({ events: [] });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);
    expect((await call('alice', 'GET', '/matches')).json().matches[0]).toMatchObject({ event: null });
  });

  it('links a new match to the current event, in the API and in the push', async () => {
    await start(tempDir(), { current: 'summit', events: [SUMMIT, CONNECT] });
    await join('alice', ['Neo4j'], token('alice'));
    await join('bob', ['Neo4j'], token('bob'));

    const [match] = (await call('alice', 'GET', '/matches')).json().matches;
    expect(match.event).toEqual({ id: 'summit', name: 'Raiana Summit' });
    expect((await call('bob', 'GET', `/matches/${match.id}`)).json().event).toEqual({ id: 'summit', name: 'Raiana Summit' });

    const found = ctx.push.sent.filter((s) => s.payload.event === 'MATCH_FOUND');
    expect(found.length).toBeGreaterThan(0);
    for (const sent of found) expect(sent.payload.data).toMatchObject({ matchId: match.id, eventId: 'summit', eventName: 'Raiana Summit' });
  });

  it('keeps a match at the event it was made at when another event becomes current', async () => {
    await start(tempDir(), { current: 'summit', events: [SUMMIT, CONNECT] });
    await join('alice', ['Neo4j']);
    await join('bob', ['Neo4j']);

    // The organisers move on to the next event: what the server does with the changed file on its next start.
    ctx.app.services.events.sync({ currentId: 'connect', events: [SUMMIT, { ...CONNECT, people: 0 }] }, new Date().toISOString());
    expect((await call('alice', 'GET', '/events')).json().events.map((e: { id: string; current: boolean }) => [e.id, e.current])).toEqual([
      ['summit', false],
      ['connect', true],
    ]);
    expect((await call('alice', 'GET', '/matches')).json().matches[0].event).toEqual({ id: 'summit', name: 'Raiana Summit' });
  });

  it('refuses a file that does not make sense', () => {
    const dir = tempDir();
    const file = path.join(dir, 'events.json');
    const load = (content: object) => {
      fs.writeFileSync(file, JSON.stringify(content));
      return () => loadEventsFile(file);
    };
    expect(load({ current: 'nope', events: [SUMMIT] })).toThrow(/"current" must be the id/);
    expect(load({ events: [SUMMIT, SUMMIT] })).toThrow(/"id" must be unique/);
    expect(load({ events: [{ ...SUMMIT, startsAt: 'soon' }] })).toThrow(/"startsAt" must be a time/);
    expect(load({ events: [{ ...SUMMIT, name: '' }] })).toThrow(/"name" must be a text/);
    expect(loadEventsFile(path.join(dir, 'missing.json'))).toBeUndefined();
  });
});
