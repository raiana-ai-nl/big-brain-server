/**
 * The debug knowledge-graph viewer served at GET /debug/kg.
 *
 * Kept as a string (not a static file) so `tsc` ships it in dist/ without a
 * copy step. The client script deliberately uses no template literals, so it
 * can live inside this one.
 *
 * Flow in the browser:
 *   1. load @relate/relate-wasm and create an in-memory RelateDb;
 *   2. fetch /debug/kg/graph.json (every node and relationship on the server);
 *   3. replay it into the WASM database (UNWIND batches, dynamic labels/types);
 *   4. run Cypher locally and render the returned nodes/relationships with Cytoscape.
 */
/** Cypher the page runs to replay /debug/kg/graph.json into the in-memory WASM database (exported for tests). */
export const WASM_LOAD = {
  createIndex: 'CREATE INDEX bb_debug_load IF NOT EXISTS FOR (n:_BBLoad) ON (n._eid)',
  nodes: 'UNWIND $rows AS r CREATE (n:_BBLoad) SET n = r.properties, n._eid = r.eid SET n:$(r.labels)',
  relationships:
    'UNWIND $rows AS r MATCH (a:_BBLoad {_eid: r.start}), (b:_BBLoad {_eid: r.end}) ' +
    'CREATE (a)-[x:$(r.type)]->(b) SET x = r.properties, x._eid = r.eid',
  removeLabel: 'MATCH (n:_BBLoad) REMOVE n:_BBLoad',
  dropIndex: 'DROP INDEX bb_debug_load',
} as const;

export const KG_VIEW_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Big Brain graph</title>
<style>
  :root {
    --bg: #f7f7f8; --panel: #ffffff; --text: #1d1d1f; --muted: #6b6b73; --border: #dcdce0;
    --accent: #2f6fde; --error: #c62828; --edge: #9a9aa3; --select: #f5a623; --code-bg: #f0f0f3;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141416; --panel: #1d1d20; --text: #ececf0; --muted: #9a9aa3; --border: #34343a;
      --accent: #6b9cff; --error: #ff6b6b; --edge: #5c5c66; --select: #f5c26b; --code-bg: #26262b;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text);
    font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { display: grid; grid-template-rows: auto auto 1fr; height: 100vh; }
  header { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: baseline; padding: 10px 16px;
    border-bottom: 1px solid var(--border); background: var(--panel); }
  header h1 { font-size: 16px; margin: 0; }
  .badge { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
    color: var(--error); border: 1px solid var(--error); border-radius: 4px; padding: 1px 6px; }
  #status { color: var(--muted); font-size: 13px; }
  #status.error { color: var(--error); }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 16px; border-bottom: 1px solid var(--border);
    background: var(--panel); align-items: stretch; }
  textarea { flex: 1 1 420px; min-height: 38px; height: 38px; resize: vertical; font: 13px/1.4 ui-monospace, Menlo, monospace;
    padding: 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--code-bg); color: var(--text); }
  select, button, input { font: inherit; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px;
    background: var(--panel); color: var(--text); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  button:disabled { opacity: .5; }
  main { display: grid; grid-template-columns: 1fr 340px; min-height: 0; }
  #cy { min-height: 0; min-width: 0; }
  aside { border-left: 1px solid var(--border); background: var(--panel); overflow: auto; padding: 12px 14px; }
  aside h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 14px 0 6px; }
  aside h2:first-child { margin-top: 0; }
  #legend { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 2px 8px; border-radius: 999px;
    border: 1px solid var(--border); cursor: pointer; user-select: none; }
  .chip.off { opacity: .35; }
  .dot { width: 10px; height: 10px; border-radius: 50%; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  td, th { text-align: left; vertical-align: top; padding: 3px 6px 3px 0; border-bottom: 1px solid var(--border); }
  td:first-child { color: var(--muted); white-space: nowrap; }
  td code, .mono { font-family: ui-monospace, Menlo, monospace; word-break: break-word; }
  .hint { color: var(--muted); font-size: 12px; }
  @media (max-width: 760px) {
    main { grid-template-columns: 1fr; grid-template-rows: 1fr 40%; }
    aside { border-left: 0; border-top: 1px solid var(--border); }
  }
</style>
</head>
<body>
<header>
  <h1>Big Brain knowledge graph</h1>
  <span class="badge">debug</span>
  <span id="status">Loading Relate WebAssembly…</span>
</header>
<div class="bar">
  <select id="preset" aria-label="Preset queries">
    <option value="MATCH (n) OPTIONAL MATCH (n)-[r]->(m) RETURN n, r, m">Whole graph</option>
    <option value="MATCH (n:Knowledge) OPTIONAL MATCH (n)-[r]->(m:Knowledge) RETURN n, r, m">Knowledge only</option>
    <option value="MATCH (p:Person) OPTIONAL MATCH (p)-[r:HAS_SKILL]->(s:Skill) RETURN p, r, s">People and skills</option>
    <option value="MATCH (n) WHERE NOT n:Knowledge OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m">System: users, devices, matches</option>
    <option value="MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS nodes ORDER BY nodes DESC">Label counts (table)</option>
  </select>
  <textarea id="query" spellcheck="false" aria-label="Cypher query">MATCH (n) OPTIONAL MATCH (n)-[r]->(m) RETURN n, r, m</textarea>
  <button id="run" class="primary" disabled title="Ctrl/Cmd + Enter">Run</button>
  <input id="search" type="search" placeholder="Highlight…" aria-label="Highlight nodes">
  <button id="relayout" disabled>Re-layout</button>
  <button id="reload" disabled title="Fetch the graph from the server again">Reload</button>
</div>
<main>
  <div id="cy"></div>
  <aside>
    <h2>Labels</h2>
    <div id="legend"><span class="hint">—</span></div>
    <h2>Selection</h2>
    <div id="details"><span class="hint">Click a node or relationship. Queries run locally in the browser on the WebAssembly copy of the graph.</span></div>
  </aside>
</main>
<script type="module">
import init, { RelateDb } from '/debug/kg/relate/relate.js';
import cytoscape from '/debug/kg/cytoscape.mjs';

var $ = function (id) { return document.getElementById(id); };
var statusEl = $('status');
var db = null;
var cy = null;
var hiddenLabels = new Set();
var CHUNK = 1000;
var LOAD = ${JSON.stringify(WASM_LOAD).replace(/</g, '\\u003c')};
var PALETTE = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#76b7b2', '#edc948', '#b07aa1', '#ff9da7', '#9c755f', '#86bcb6', '#d37295', '#8cd17d'];
var colorOf = {};

function setStatus(text, isError) {
  statusEl.textContent = text;
  statusEl.className = isError ? 'error' : '';
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function run(cypher, params) {
  var env = JSON.parse(db.execute(cypher, params ? JSON.stringify(params) : null));
  if (env.error) throw new Error(env.error);
  return env;
}

function labelColor(label) {
  if (!colorOf[label]) colorOf[label] = PALETTE[Object.keys(colorOf).length % PALETTE.length];
  return colorOf[label];
}

function primaryLabel(labels) {
  var own = labels.filter(function (l) { return l !== 'Knowledge'; });
  return own[0] || labels[0] || '(none)';
}

function caption(node) {
  var p = node.properties;
  var keys = ['name', 'title', 'label', 'email', 'bb_id', 'deviceId', 'matchId', 'brainId', 'uid'];
  for (var i = 0; i < keys.length; i++) {
    if (p[keys[i]] !== undefined && p[keys[i]] !== null) {
      var s = String(p[keys[i]]);
      return s.length > 32 ? s.slice(0, 30) + '…' : s;
    }
  }
  return primaryLabel(node.labels);
}

// ---- Load the server graph into the WASM database ---------------------------
async function loadGraph() {
  setStatus('Fetching graph from server…');
  var t0 = performance.now();
  var res = await fetch('/debug/kg/graph.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('graph.json: HTTP ' + res.status);
  var graph = await res.json();
  var t1 = performance.now();

  if (db) db.free();
  db = new RelateDb();
  setStatus('Loading ' + graph.nodes.length + ' nodes and ' + graph.relationships.length + ' relationships into Relate WASM…');
  run(LOAD.createIndex);
  for (var i = 0; i < graph.nodes.length; i += CHUNK) run(LOAD.nodes, { rows: graph.nodes.slice(i, i + CHUNK) });
  for (var j = 0; j < graph.relationships.length; j += CHUNK) run(LOAD.relationships, { rows: graph.relationships.slice(j, j + CHUNK) });
  run(LOAD.removeLabel);
  run(LOAD.dropIndex);
  var t2 = performance.now();
  setStatus(graph.nodes.length + ' nodes · ' + graph.relationships.length + ' relationships · exported ' +
    new Date(graph.exportedAt).toLocaleTimeString() + ' · fetch ' + Math.round(t1 - t0) + ' ms, WASM load ' + Math.round(t2 - t1) + ' ms');
}

// ---- Turn query rows into graph elements --------------------------------------
function collect(value, nodes, rels) {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach(function (v) { collect(v, nodes, rels); }); return; }
  if (value.kind === 'node') { nodes.set(value.id, value); return; }
  if (value.kind === 'relationship') { rels.set(value.id, value); return; }
  Object.keys(value).forEach(function (k) { collect(value[k], nodes, rels); });
}

function render(nodes, rels) {
  var elements = [];
  nodes.forEach(function (n) {
    var label = primaryLabel(n.labels);
    elements.push({ group: 'nodes', data: { id: 'n' + n.id, caption: caption(n), color: labelColor(label), label: label, raw: n } });
  });
  rels.forEach(function (r) {
    elements.push({ group: 'edges', data: { id: 'r' + r.id, source: 'n' + r.start_node, target: 'n' + r.end_node, caption: r.type, raw: r } });
  });

  if (cy) cy.destroy();
  cy = cytoscape({
    container: $('cy'),
    elements: elements,
    wheelSensitivity: 0.3,
    style: [
      { selector: 'node', style: {
        'background-color': 'data(color)', label: 'data(caption)', 'font-size': 10, color: getCss('--text'),
        'text-valign': 'bottom', 'text-margin-y': 3, width: 22, height: 22,
        'text-outline-width': 2, 'text-outline-color': getCss('--bg') } },
      { selector: 'edge', style: {
        width: 1.2, 'line-color': getCss('--edge'), 'target-arrow-color': getCss('--edge'),
        'target-arrow-shape': 'triangle', 'curve-style': 'bezier', 'arrow-scale': 0.8,
        label: 'data(caption)', 'font-size': 7, color: getCss('--muted'), 'text-rotation': 'autorotate',
        'text-outline-width': 2, 'text-outline-color': getCss('--bg') } },
      { selector: ':selected', style: { 'border-width': 3, 'border-color': getCss('--select'), 'line-color': getCss('--select'), 'target-arrow-color': getCss('--select') } },
      { selector: '.match', style: { 'border-width': 4, 'border-color': getCss('--accent'), width: 30, height: 30, 'z-index': 10 } },
      { selector: '.faded', style: { opacity: 0.15 } },
      { selector: '.hidden', style: { display: 'none' } },
    ],
  });
  cy.on('tap', 'node, edge', function (evt) { showDetails(evt.target.data('raw')); });
  cy.on('tap', function (evt) { if (evt.target === cy) $('details').innerHTML = '<span class="hint">Nothing selected.</span>'; });
  hiddenLabels.clear();
  renderLegend();
  layout();
  applySearch();
}

function layout() {
  if (!cy) return;
  var big = cy.nodes().length > 1500;
  cy.layout(big
    ? { name: 'grid', avoidOverlap: true }
    : { name: 'cose', animate: false, nodeRepulsion: function () { return 9000; }, idealEdgeLength: function () { return 70; }, numIter: 1500 }
  ).run();
}

function renderLegend() {
  var counts = {};
  cy.nodes().forEach(function (n) { counts[n.data('label')] = (counts[n.data('label')] || 0) + 1; });
  var labels = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
  $('legend').innerHTML = labels.length ? labels.map(function (l) {
    return '<span class="chip" data-label="' + esc(l) + '"><span class="dot" style="background:' + labelColor(l) + '"></span>' +
      esc(l) + ' <span class="hint">' + counts[l] + '</span></span>';
  }).join('') : '<span class="hint">No nodes in the result.</span>';
}

$('legend').addEventListener('click', function (e) {
  var chip = e.target.closest('.chip');
  if (!chip || !cy) return;
  var label = chip.getAttribute('data-label');
  if (hiddenLabels.has(label)) hiddenLabels.delete(label); else hiddenLabels.add(label);
  chip.classList.toggle('off', hiddenLabels.has(label));
  cy.nodes().forEach(function (n) { n.toggleClass('hidden', hiddenLabels.has(n.data('label'))); });
});

function showDetails(raw) {
  var head = raw.kind === 'node'
    ? '<p><strong>' + esc(raw.labels.join(', ') || '(no labels)') + '</strong> <span class="hint">node #' + raw.id + '</span></p>'
    : '<p><strong>' + esc(raw.type) + '</strong> <span class="hint">relationship #' + raw.id + ' (' + raw.start_node + ' → ' + raw.end_node + ')</span></p>';
  var keys = Object.keys(raw.properties).sort();
  var rows = keys.map(function (k) {
    var v = raw.properties[k];
    return '<tr><td>' + esc(k) + '</td><td><code>' + esc(typeof v === 'string' ? v : JSON.stringify(v)) + '</code></td></tr>';
  }).join('');
  $('details').innerHTML = head + (rows ? '<table>' + rows + '</table>' : '<span class="hint">No properties.</span>');
}

function showTable(env) {
  if (cy) { cy.destroy(); cy = null; }
  $('legend').innerHTML = '<span class="hint">Result has no nodes or relationships.</span>';
  var head = '<tr>' + env.columns.map(function (c) { return '<th>' + esc(c) + '</th>'; }).join('') + '</tr>';
  var body = env.rows.map(function (row) {
    return '<tr>' + env.columns.map(function (c) {
      var v = row[c];
      return '<td class="mono">' + esc(typeof v === 'string' ? v : JSON.stringify(v)) + '</td>';
    }).join('') + '</tr>';
  }).join('');
  $('details').innerHTML = '<p class="hint">' + env.rows.length + ' row(s)</p><table>' + head + body + '</table>';
}

function applySearch() {
  if (!cy) return;
  var q = $('search').value.trim().toLowerCase();
  cy.elements().removeClass('match faded');
  if (!q) return;
  var hits = cy.nodes().filter(function (n) {
    return JSON.stringify(n.data('raw').properties).toLowerCase().indexOf(q) !== -1 || n.data('label').toLowerCase().indexOf(q) !== -1;
  });
  cy.elements().not(hits).not(hits.connectedEdges()).addClass('faded');
  hits.addClass('match');
  if (hits.length) cy.animate({ fit: { eles: hits, padding: 60 }, duration: 300 });
}

function runQuery() {
  var cypher = $('query').value.trim();
  if (!cypher || !db) return;
  try {
    var t0 = performance.now();
    var env = run(cypher);
    var nodes = new Map();
    var rels = new Map();
    collect(env.rows, nodes, rels);
    // Fetch endpoints of returned relationships that the rows did not include.
    var missing = [];
    rels.forEach(function (r) {
      if (!nodes.has(r.start_node)) missing.push(r.start_node);
      if (!nodes.has(r.end_node)) missing.push(r.end_node);
    });
    if (missing.length) collect(run('MATCH (n) WHERE id(n) IN $ids RETURN n', { ids: missing }).rows, nodes, rels);
    var ms = Math.round(performance.now() - t0);
    if (nodes.size === 0) {
      showTable(env);
    } else {
      $('details').innerHTML = '<span class="hint">' + nodes.size + ' nodes, ' + rels.size + ' relationships in ' + ms + ' ms. Click one for details.</span>';
      render(nodes, rels);
    }
  } catch (err) {
    $('details').innerHTML = '<p style="color:var(--error)">' + esc(err.message || err) + '</p>';
  }
}

function getCss(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

$('preset').addEventListener('change', function () { $('query').value = this.value; runQuery(); });
$('run').addEventListener('click', runQuery);
$('query').addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runQuery(); }
});
$('search').addEventListener('input', applySearch);
$('relayout').addEventListener('click', layout);
$('reload').addEventListener('click', async function () {
  try { await loadGraph(); runQuery(); } catch (err) { setStatus(String(err.message || err), true); }
});

try {
  await init({ module_or_path: '/debug/kg/relate/relate_bg.wasm' });
  await loadGraph();
  ['run', 'relayout', 'reload'].forEach(function (id) { $(id).disabled = false; });
  runQuery();
} catch (err) {
  console.error(err);
  setStatus('Failed: ' + (err.message || err), true);
}
</script>
</body>
</html>
`;
