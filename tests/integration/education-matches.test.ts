import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auth, createTestApp, personBatch, registerDevice, USERS, type TestContext } from '../helpers/app.js';

type User = keyof typeof USERS;
type Person = Omit<Parameters<typeof personBatch>[2], 'id' | 'name'>;

describe('matches on education, and never on the employer', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.app.close();
  });

  const call = (user: User, method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({ method, url: `/api/v1${url}`, headers: auth(user), ...(payload ? { payload } : {}) });
  const matchesOf = async (user: User) => (await call(user, 'GET', '/matches')).json().matches;

  async function join(user: User, person: Person) {
    const deviceId = `${user}-phone`;
    await registerDevice(ctx.app, user, { deviceId, personId: `${user}-id` });
    expect((await call(user, 'POST', '/sync/push', personBatch(deviceId, 'b1', { id: `${user}-id`, name: user, ...person }))).statusCode).toBe(200);
    await ctx.app.services.notifications.drain();
  }

  it('matches two people who studied at the same school, and names it only once both accepted', async () => {
    await join('alice', { skills: ['Rust'], studies: [{ school: 'TU Delft', field: 'Physics' }] });
    await join('bob', { skills: ['Figma'], studies: [{ school: 'TU Delft', field: 'Design' }] });
    await join('mallory', { skills: ['Cobol'], studies: [{ school: 'MIT' }] });

    const [mine] = await matchesOf('alice');
    expect(mine).toMatchObject({ score: 1, fit: 40, sharedSkills: [], sharedSchools: [], sharedSchoolCount: 1, sharedFields: [] });
    expect(await matchesOf('mallory')).toEqual([]);

    await call('alice', 'POST', `/matches/${mine.id}/decision`, { accept: true });
    await call('bob', 'POST', `/matches/${mine.id}/decision`, { accept: true });
    expect((await matchesOf('bob'))[0]).toMatchObject({ sharedSchools: ['TU Delft'], sharedSchoolCount: 1 });
  });

  it('matches on the same field of study, however it is spelled', async () => {
    await join('alice', { skills: ['Rust'], studies: [{ school: 'TU Delft', field: 'Computer Science' }] });
    await join('bob', { skills: ['Figma'], studies: [{ school: 'MIT', field: '  computer   science ' }, { school: 'MIT', field: 'Art' }] });
    expect((await matchesOf('bob'))[0]).toMatchObject({ score: 1, sharedFields: ['  computer   science '], sharedSchoolCount: 0 });
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 1 });
  });

  it('adds school and field to the one score of a match', async () => {
    await join('alice', { skills: ['Neo4j'], languages: ['Dutch'], studies: [{ school: 'TU Delft', field: 'Computer Science' }] });
    await join('bob', { skills: ['Neo4j'], languages: ['Dutch'], studies: [{ school: 'TU Delft', field: 'Computer Science' }] });
    // Skill 1 + language 1 + school 1 + field 1.
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 4, fit: 87, sharedSkills: ['Neo4j'], sharedSchoolCount: 1, sharedFields: ['Computer Science'] });
    expect(await matchesOf('alice')).toHaveLength(1);
  });

  it('never matches two people because they share an employer, and gives it no points', async () => {
    await join('alice', { skills: ['Rust'], companies: ['Raiana'] });
    await join('bob', { skills: ['Figma'], companies: ['Raiana'] });
    expect(await matchesOf('alice')).toEqual([]);
    expect(await matchesOf('bob')).toEqual([]);

    // Colleagues who do share a skill match on the skill alone.
    await join('mallory', { skills: ['Rust'], companies: ['Raiana'] });
    expect((await matchesOf('alice'))[0]).toMatchObject({ score: 1, sharedSkills: ['Rust'] });
    expect(JSON.stringify(await matchesOf('alice'))).not.toMatch(/Raiana/);
  });
});
