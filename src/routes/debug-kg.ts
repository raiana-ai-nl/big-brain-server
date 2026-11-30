import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';
import { KG_VIEW_HTML } from '../debug/kg-view-page.js';
import type { DatabaseService } from '../services/database.js';

/**
 * Debug-only knowledge-graph viewer (ENABLE_DEBUG_KG_VIEW).
 *
 *   GET /debug/kg                 the viewer page
 *   GET /debug/kg/graph.json      every node and relationship in the store
 *   GET /debug/kg/relate/*        @relate/relate-wasm (JS glue + .wasm)
 *   GET /debug/kg/cytoscape.mjs   the graph renderer
 *
 * The browser loads the whole graph into an in-memory Relate WebAssembly
 * database and runs Cypher against it locally, so ad-hoc queries never touch
 * the server's queue. No authentication: never enable this in production.
 */

export interface ExportedNode {
  /** Server elementId. */
  eid: string;
  labels: string[];
  properties: Record<string, unknown>;
}

export interface ExportedRelationship {
  eid: string;
  type: string;
  /** Start / end node elementIds. */
  start: string;
  end: string;
  properties: Record<string, unknown>;
}

export interface GraphExport {
  exportedAt: string;
  nodes: ExportedNode[];
  relationships: ExportedRelationship[];
}

/** Property values never sent to the browser, even in debug mode. */
const REDACTED_PROPERTIES = new Set(['pushToken']);

const require = createRequire(import.meta.url);
const relateWasmDir = path.dirname(require.resolve('@relate/relate-wasm'));
const cytoscapeFile = path.join(path.dirname(require.resolve('cytoscape')), 'cytoscape.esm.min.mjs');

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

const pad = (n: unknown, width = 2) => String(n).padStart(width, '0');

/**
 * Turn a native Relate value into plain JSON: bigint becomes a number when
 * safe (else a string), temporal/spatial classes become readable strings.
 */
export function toJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(toJsonValue);

  const v = value as Record<string, unknown>;
  switch (value.constructor?.name) {
    case 'CypherFloat':
      return toJsonValue(v.value);
    case 'CypherVector':
      return (v.values as unknown[]).map(toJsonValue);
    case 'CypherDate':
      return `${pad(v.year, 4)}-${pad(v.month)}-${pad(v.day)}`;
    case 'CypherLocalTime':
    case 'CypherTime':
      return `${pad(v.hour)}:${pad(v.minute)}:${pad(v.second)}${offset(v.offsetSeconds)}`;
    case 'CypherLocalDateTime':
    case 'CypherDateTime':
      return (
        `${pad(v.year, 4)}-${pad(v.month)}-${pad(v.day)}T${pad(v.hour)}:${pad(v.minute)}:${pad(v.second)}` +
        offset(v.offsetSeconds) +
        (v.zone ? `[${String(v.zone)}]` : '')
      );
    case 'CypherDuration':
      return `P${v.months}M${v.days}DT${v.seconds}S`;
    case 'CypherPoint':
      return { srid: v.srid, x: v.x, y: v.y, ...(v.z === undefined ? {} : { z: v.z }) };
    default: {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v)) out[k] = toJsonValue(inner);
      return out;
    }
  }
}

function offset(seconds: unknown): string {
  if (seconds === undefined || seconds === null) return '';
  const s = Number(seconds);
  if (s === 0) return 'Z';
  const abs = Math.abs(s);
  return `${s < 0 ? '-' : '+'}${pad(Math.floor(abs / 3600))}:${pad(Math.floor((abs % 3600) / 60))}`;
}

function cleanProperties(props: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props ?? {})) {
    out[k] = REDACTED_PROPERTIES.has(k) && v !== null ? '[redacted]' : toJsonValue(v);
  }
  return out;
}

/** Read the entire store (all namespaces' default graph) in one queued operation. */
export async function exportGraph(db: DatabaseService): Promise<GraphExport> {
  return db.read('debug.kg.export', async (tx) => {
    const nodes = await tx.query<{ eid: string; labels: string[]; props: Record<string, unknown> }>(
      'MATCH (n) RETURN elementId(n) AS eid, labels(n) AS labels, properties(n) AS props',
    );
    const rels = await tx.query<{ eid: string; type: string; s: string; e: string; props: Record<string, unknown> }>(
      'MATCH (a)-[r]->(b) RETURN elementId(r) AS eid, type(r) AS type, elementId(a) AS s, elementId(b) AS e, properties(r) AS props',
    );
    return {
      exportedAt: new Date().toISOString(),
      nodes: nodes.map((n) => ({ eid: n.eid, labels: n.labels, properties: cleanProperties(n.props) })),
      relationships: rels.map((r) => ({ eid: r.eid, type: r.type, start: r.s, end: r.e, properties: cleanProperties(r.props) })),
    };
  });
}

export const debugKgRoutes: FastifyPluginAsync<{ db: DatabaseService }> = async (app, { db }) => {
  const noStore = { 'cache-control': 'no-store' };

  app.get('/debug/kg', { schema: { hide: true } }, async (_request, reply) => {
    void reply.headers(noStore).type('text/html; charset=utf-8');
    return KG_VIEW_HTML;
  });

  app.get('/debug/kg/graph.json', { schema: { hide: true } }, async (_request, reply) => {
    void reply.headers(noStore);
    return exportGraph(db);
  });

  app.get('/debug/kg/cytoscape.mjs', { schema: { hide: true } }, async (_request, reply) => {
    void reply.type(CONTENT_TYPES['.mjs']!);
    return fs.createReadStream(cytoscapeFile);
  });

  // relate.js imports its OPFS helper from ./snippets/<hash>/js/opfs.js, so serve the package tree.
  app.get<{ Params: { '*': string } }>('/debug/kg/relate/*', { schema: { hide: true } }, async (request, reply) => {
    const rel = request.params['*'];
    const file = path.resolve(relateWasmDir, rel);
    const type = CONTENT_TYPES[path.extname(file)];
    if (!type || !file.startsWith(relateWasmDir + path.sep) || !fs.existsSync(file)) {
      return reply.callNotFound();
    }
    void reply.type(type);
    return fs.createReadStream(file);
  });
};
