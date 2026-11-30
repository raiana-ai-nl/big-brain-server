import { afterEach, describe, expect, it } from 'vitest';
import { initSync, RelateDb } from '@relate/relate-wasm';
import { WASM_LOAD } from '../../src/debug/kg-view-page.js';
import { auth, createTestApp, personBatch, registerDevice, type TestContext } from '../helpers/app.js';

describe('debug knowledge-graph view', () => {
  let ctx: TestContext | undefined;
  afterEach(async () => {
    await ctx?.app.close();
    ctx = undefined;
  });

  it('is not served unless ENABLE_DEBUG_KG_VIEW is on', async () => {
    ctx = await createTestApp();
    for (const url of ['/debug/kg', '/debug/kg/graph.json', '/debug/kg/relate/relate_bg.wasm']) {
      expect((await ctx.app.inject({ method: 'GET', url })).statusCode).toBe(404);
    }
  });

  it('serves the page, the assets and the whole graph, which loads into Relate WASM', async () => {
    ctx = await createTestApp({ env: { ENABLE_DEBUG_KG_VIEW: 'true' } });
    const { app } = ctx;
    const { deviceId } = await registerDevice(app, 'alice', { personId: 'alice-p', pushToken: 'secret-push-token-0123456789' });
    const pushed = await app.inject({
      method: 'POST',
      url: '/api/v1/sync/push',
      headers: auth('alice'),
      payload: personBatch(deviceId, 'b1', { id: 'alice-p', name: 'Alice', skills: ['Rust', 'Cypher'] }),
    });
    expect(pushed.statusCode).toBe(200);

    const page = await app.inject({ method: 'GET', url: '/debug/kg' });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('/debug/kg/relate/relate.js');

    const cyto = await app.inject({ method: 'GET', url: '/debug/kg/cytoscape.mjs' });
    expect(cyto.statusCode).toBe(200);
    const glue = await app.inject({ method: 'GET', url: '/debug/kg/relate/relate.js' });
    expect(glue.statusCode).toBe(200);
    const snippet = /from '\.\/(snippets\/[^']+)'/.exec(glue.body)?.[1];
    expect(snippet).toBeDefined();
    expect((await app.inject({ method: 'GET', url: `/debug/kg/relate/${snippet}` })).statusCode).toBe(200);
    const wasm = await app.inject({ method: 'GET', url: '/debug/kg/relate/relate_bg.wasm' });
    expect(wasm.statusCode).toBe(200);
    expect(wasm.headers['content-type']).toBe('application/wasm');
    for (const url of ['/debug/kg/relate/../package.json', '/debug/kg/relate/%2e%2e/%2e%2e/package.json', '/debug/kg/relate/README.md']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    }

    const graphRes = await app.inject({ method: 'GET', url: '/debug/kg/graph.json' });
    expect(graphRes.statusCode).toBe(200);
    const graph = graphRes.json();
    expect(graphRes.body).not.toContain('secret-push-token-0123456789');
    const device = graph.nodes.find((n: { labels: string[] }) => n.labels.includes('Device'));
    expect(device.properties.pushToken).toBe('[redacted]');

    // Replay exactly as the page does, then query in WASM.
    initSync({ module: wasm.rawPayload });
    const db = new RelateDb();
    const run = (q: string, params?: object) => {
      const env = JSON.parse(db.execute(q, params ? JSON.stringify(params) : null));
      if (env.error) throw new Error(env.error);
      return env as { rows: Record<string, unknown>[] };
    };
    run(WASM_LOAD.createIndex);
    run(WASM_LOAD.nodes, { rows: graph.nodes });
    run(WASM_LOAD.relationships, { rows: graph.relationships });
    run(WASM_LOAD.removeLabel);
    run(WASM_LOAD.dropIndex);

    expect(run('MATCH (n) RETURN count(n) AS c').rows[0]!.c).toBe(graph.nodes.length);
    expect(run('MATCH ()-[r]->() RETURN count(r) AS c').rows[0]!.c).toBe(graph.relationships.length);
    expect(run('MATCH (n:_BBLoad) RETURN count(n) AS c').rows[0]!.c).toBe(0);
    const skills = run('MATCH (:Person {name: "Alice"})-[:HAS_SKILL]->(s:Skill) RETURN s.name AS name ORDER BY name').rows;
    expect(skills.map((r) => r.name)).toEqual(['Cypher', 'Rust']);
    db.free();
  });
});
