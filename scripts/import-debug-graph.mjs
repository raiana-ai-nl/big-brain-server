// Usage: node scripts/import-debug-graph.mjs <graph.json from /debug/kg/graph.json> <new store folder>
// Builds a Relate store from a debug export, for testing locally on another server's graph.
import fs from 'node:fs';
import { Database } from '@relate/relate';

const [file, out] = process.argv.slice(2);
if (!file || !out || fs.existsSync(out)) {
  console.error('Usage: node scripts/import-debug-graph.mjs <graph.json> <new store folder (must not exist)>');
  process.exit(1);
}

const LABEL = /^[A-Za-z_][A-Za-z0-9_]*$/;
const name = (label) => {
  if (!LABEL.test(label)) throw new Error(`Unexpected label or type: ${label}`);
  return `\`${label}\``;
};
// Whole numbers stay integers. Push tokens are redacted in the export: dropped, so nothing is ever sent.
const value = (v) => (typeof v === 'number' && Number.isInteger(v) ? BigInt(v) : Array.isArray(v) ? v.map(value) : v);
const props = (properties) =>
  Object.fromEntries(Object.entries(properties).filter(([k, v]) => v !== null && k !== 'pushToken').map(([k, v]) => [k, value(v)]));

const graph = JSON.parse(fs.readFileSync(file, 'utf8'));
const conn = Database.open(out).connect();
const ids = new Map();
for (const node of graph.nodes) {
  const labels = node.labels.map(name).join(':');
  const [row] = conn.query(`CREATE (n:${labels}) SET n = $props RETURN elementId(n) AS id`, { props: props(node.properties) }).rows;
  ids.set(node.eid, row.id);
}
for (const rel of graph.relationships) {
  const [start, end] = [ids.get(rel.start), ids.get(rel.end)];
  if (!start || !end) throw new Error(`Relationship ${rel.eid} points at a node that is not in the export`);
  conn.query(`MATCH (a), (b) WHERE elementId(a) = $start AND elementId(b) = $end CREATE (a)-[r:${name(rel.type)}]->(b) SET r = $props`, {
    start,
    end,
    props: props(rel.properties),
  });
}
const count = (cypher) => Number(conn.query(cypher).rows[0].n);
console.log(`Imported ${count('MATCH (n) RETURN count(n) AS n')} nodes and ${count('MATCH ()-[r]->() RETURN count(r) AS n')} relationships into ${out}`);
