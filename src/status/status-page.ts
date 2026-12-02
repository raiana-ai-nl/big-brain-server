/**
 * The public live status board served at GET /. One self-contained page: it
 * polls ./status.json every 10 seconds and animates the changes. Everything
 * (word-cloud layout included) runs in the browser without third-party
 * scripts; the web font is optional and falls back to the system font.
 *
 * Written as String.raw: the page must not contain backticks or "${".
 */
export const STATUS_PAGE_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Big Brain · Live</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&display=swap">
<style>
:root {
  --bg: #06071a;
  --panel: rgba(255, 255, 255, .045);
  --panel-border: rgba(255, 255, 255, .09);
  --text: #eef0ff;
  --muted: #9ea4cf;
  --dim: #6a70a0;
  --live: #3dffa8;
  --font: 'Space Grotesk', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --ease: cubic-bezier(.22, 1, .36, 1);
  --gap: clamp(12px, 1.5vw, 26px);
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; }
body {
  background:
    radial-gradient(1200px 800px at 0% -10%, #1b1450 0%, transparent 60%),
    radial-gradient(1000px 700px at 110% 115%, #0b2c48 0%, transparent 60%),
    var(--bg);
  color: var(--text);
  font-family: var(--font);
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}

/* Slowly drifting colour fields behind everything */
.aurora { position: fixed; inset: -25%; pointer-events: none; z-index: 0; filter: blur(90px); opacity: .32; }
.aurora i { position: absolute; width: 42vmax; height: 42vmax; border-radius: 50%; animation: drift 30s ease-in-out infinite alternate; }
.aurora i:nth-child(1) { background: #5b2dff; left: 8%; top: 12%; }
.aurora i:nth-child(2) { background: #ff3d81; right: 6%; top: 22%; animation-duration: 36s; animation-delay: -9s; }
.aurora i:nth-child(3) { background: #00b7ff; left: 38%; bottom: 2%; animation-duration: 42s; animation-delay: -18s; }
@keyframes drift {
  0% { transform: translate(0, 0) scale(1); }
  50% { transform: translate(9vw, -7vh) scale(1.18); }
  100% { transform: translate(-7vw, 9vh) scale(.88); }
}

.app {
  position: relative; z-index: 1; height: 100vh;
  display: grid; grid-template-rows: auto auto minmax(0, 1fr); gap: var(--gap);
  padding: clamp(16px, 2vw, 38px);
}

/* Header */
.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 16px; min-width: 0; }
.logo { width: clamp(38px, 3vw, 54px); height: clamp(38px, 3vw, 54px); flex: none; }
.logo circle { animation: node 3.2s ease-in-out infinite; transform-origin: center; transform-box: fill-box; }
.logo circle:nth-of-type(2) { animation-delay: -.8s; }
.logo circle:nth-of-type(3) { animation-delay: -1.6s; }
.logo circle:nth-of-type(4) { animation-delay: -2.4s; }
@keyframes node { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.35); } }
h1 { font-size: clamp(22px, 2.3vw, 42px); font-weight: 700; letter-spacing: -.025em; line-height: 1.05; }
h1 em { font-style: normal; background: linear-gradient(90deg, #ff7a7a, #ffb86b 45%, #c58bff); -webkit-background-clip: text; background-clip: text; color: transparent; }
.hottest { color: var(--muted); font-size: clamp(13px, 1vw, 18px); margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hottest b { color: #ffb86b; font-weight: 600; display: inline-block; transition: opacity .5s, transform .5s var(--ease); }
.hottest b.out { opacity: 0; transform: translateY(8px); }
.meta { display: flex; align-items: center; gap: clamp(12px, 1.4vw, 24px); color: var(--muted); font-variant-numeric: tabular-nums; font-size: clamp(12px, .9vw, 15px); }
.live {
  display: inline-flex; align-items: center; gap: 9px; padding: 7px 14px; border-radius: 999px;
  background: rgba(61, 255, 168, .08); border: 1px solid rgba(61, 255, 168, .28);
  color: var(--live); font-weight: 700; letter-spacing: .16em; font-size: 12px;
}
.live::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: currentColor; animation: ping 1.8s infinite; }
.live.off { color: #ffb86b; background: rgba(255, 184, 107, .08); border-color: rgba(255, 184, 107, .3); }
.live.off::before { animation: none; }
@keyframes ping { 0% { box-shadow: 0 0 0 0 rgba(61, 255, 168, .55); } 100% { box-shadow: 0 0 0 12px rgba(61, 255, 168, 0); } }
.clock { font-size: clamp(20px, 1.8vw, 32px); color: var(--text); font-weight: 500; letter-spacing: -.01em; }

/* Counters */
.counters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--gap); }
.card {
  position: relative; overflow: hidden; border-radius: 24px;
  padding: clamp(14px, 1.3vw, 26px) clamp(16px, 1.5vw, 30px);
  background: var(--panel); border: 1px solid var(--panel-border);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.card::before {
  content: ''; position: absolute; inset: 0 0 auto 0; height: 2px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent); opacity: .8;
}
.card::after {
  content: ''; position: absolute; width: 60%; aspect-ratio: 1; right: -20%; bottom: -60%;
  background: radial-gradient(closest-side, var(--accent), transparent); opacity: .12; transition: opacity 1s;
}
.card.bump::after { animation: glow 2.2s var(--ease); }
@keyframes glow { 0% { opacity: .12; } 25% { opacity: .5; } 100% { opacity: .12; } }
.label { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: clamp(12px, .95vw, 17px); font-weight: 500; letter-spacing: .02em; }
.icon {
  width: clamp(26px, 2vw, 34px); height: clamp(26px, 2vw, 34px); border-radius: 10px; flex: none;
  display: grid; place-items: center; color: var(--accent);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}
.icon svg { width: 62%; height: 62%; }
.value {
  display: inline-block; transform-origin: left 70%;
  font-size: clamp(38px, 4.4vw, 88px); font-weight: 700; letter-spacing: -.045em; line-height: 1;
  margin-top: clamp(8px, .8vw, 14px); font-variant-numeric: tabular-nums;
}
.card.bump .value { animation: bump 1s var(--ease); }
@keyframes bump {
  0% { transform: scale(1); }
  30% { transform: scale(1.14); text-shadow: 0 0 34px var(--accent); }
  100% { transform: scale(1); }
}
.delta {
  position: absolute; right: clamp(14px, 1.3vw, 24px); top: clamp(14px, 1.3vw, 24px);
  padding: 3px 10px; border-radius: 999px; font-weight: 700; font-size: clamp(12px, .9vw, 16px);
  color: var(--bg); background: var(--accent); opacity: 0; transform: translateY(6px) scale(.8);
}
.card.bump .delta { animation: delta 2.6s var(--ease); }
@keyframes delta {
  0% { opacity: 0; transform: translateY(6px) scale(.8); }
  15%, 70% { opacity: 1; transform: translateY(0) scale(1); }
  100% { opacity: 0; transform: translateY(-10px) scale(.9); }
}

/* Word-cloud panels */
.clouds { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gap); min-height: 0; }
.panel {
  position: relative; display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  border-radius: 30px; background: var(--panel); border: 1px solid var(--panel-border);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.panel-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: clamp(16px, 1.4vw, 26px) clamp(18px, 1.6vw, 30px) 0; }
.panel h2 { font-size: clamp(17px, 1.4vw, 26px); font-weight: 600; letter-spacing: -.01em; display: flex; align-items: center; gap: 10px; }
.panel h2 .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 14px var(--accent); }
.panel .hint { color: var(--dim); font-size: clamp(11px, .8vw, 14px); text-align: right; }
.cloud { position: relative; flex: 1; min-height: 0; margin: clamp(6px, .6vw, 12px); }
.w {
  position: absolute; left: 0; top: 0; white-space: nowrap; line-height: 1; font-weight: 600;
  user-select: none;
  transition: transform 1.6s var(--ease), font-size 1.6s var(--ease), color 1.2s ease, opacity 1s ease;
}
.w > b { display: inline-block; font-weight: inherit; padding: .35em .45em; }
.w.swell > b { animation: swell 1.5s var(--ease); }
.w.shrink > b { animation: shrink 1.5s var(--ease); }
@keyframes swell { 0% { transform: scale(1); } 35% { transform: scale(1.4); text-shadow: 0 0 28px currentColor; } 100% { transform: scale(1); } }
@keyframes shrink { 0% { transform: scale(1); } 35% { transform: scale(.7); opacity: .5; } 100% { transform: scale(1); } }
.w.hot { text-shadow: 0 0 22px color-mix(in srgb, currentColor 55%, transparent); }
.w.hottest { animation: burn 2.8s ease-in-out infinite; }
@keyframes burn {
  0%, 100% { text-shadow: 0 0 18px color-mix(in srgb, currentColor 45%, transparent); }
  50% { text-shadow: 0 0 42px currentColor, 0 0 6px currentColor; }
}
.empty {
  position: absolute; inset: 0; display: grid; place-items: center; text-align: center;
  color: var(--dim); font-size: clamp(14px, 1.1vw, 20px); pointer-events: none;
  opacity: 0; transition: opacity .8s;
}
.empty.show { opacity: 1; animation: breathe 3s ease-in-out infinite; }
@keyframes breathe { 50% { opacity: .45; } }

/* Thin bar that fills up until the next refresh */
.progress { position: fixed; left: 0; right: 0; bottom: 0; height: 3px; z-index: 2; transform-origin: left; transform: scaleX(0); background: linear-gradient(90deg, #5b2dff, #ff3d81, #ffb86b); opacity: .7; }
.progress.run { transition: transform linear; transform: scaleX(1); }

@media (max-width: 960px) {
  body { overflow: auto; }
  .app { height: auto; min-height: 100vh; grid-template-rows: auto auto auto; }
  .counters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .clouds { grid-template-columns: minmax(0, 1fr); }
  .panel { height: 70vh; min-height: 380px; }
}
@media (max-width: 520px) {
  .app { padding: 16px; }
  .meta .ago { display: none; }
  .card { border-radius: 18px; }
  .panel { border-radius: 22px; height: 64vh; }
}
@media (prefers-reduced-motion: reduce) {
  .aurora i, .logo circle, .live::before, .w.hottest, .empty.show { animation: none; }
  .w { transition-duration: .01s; }
}
</style>
</head>
<body>
<div class="aurora" aria-hidden="true"><i></i><i></i><i></i></div>
<div class="app">
  <header class="top">
    <div class="brand">
      <svg class="logo" viewBox="0 0 48 48" aria-hidden="true">
        <defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff7a7a"/><stop offset=".5" stop-color="#ffb86b"/><stop offset="1" stop-color="#c58bff"/></linearGradient></defs>
        <g stroke="url(#lg)" stroke-width="2" fill="none" stroke-linecap="round">
          <path d="M12 14 L26 9 L38 20 L30 36 L14 33 Z M12 14 L30 36 M26 9 L24 24 L14 33 M24 24 L38 20"/>
        </g>
        <g fill="url(#lg)">
          <circle cx="12" cy="14" r="3.4"/><circle cx="26" cy="9" r="3"/><circle cx="38" cy="20" r="3.4"/><circle cx="30" cy="36" r="3.2"/>
          <circle cx="14" cy="33" r="2.8"/><circle cx="24" cy="24" r="4"/>
        </g>
      </svg>
      <div style="min-width:0">
        <h1>Big Brain <em>Live</em></h1>
        <p class="hottest" id="hottest">Listening to the room…</p>
      </div>
    </div>
    <div class="meta">
      <span class="ago" id="ago">connecting…</span>
      <span class="live" id="live">LIVE</span>
      <span class="clock" id="clock">--:--</span>
    </div>
  </header>

  <section class="counters" id="counters">
    <article class="card" data-key="people" style="--accent:#ff6b8b">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.3"/><path d="M3 20c0-3.4 2.7-5.8 6-5.8s6 2.4 6 5.8"/><circle cx="17.5" cy="9" r="2.5"/><path d="M16.5 14.3c2.7.2 4.5 2.4 4.5 5.2"/></svg></span>People here</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="meetings" style="--accent:#ffb347">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h11v8H8l-4 3z"/><path d="M15 9h5v8l-3-2.4h-6V13"/></svg></span>Meetings held</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="topicsDiscussed" style="--accent:#4dd4ff">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h15M4 15h15M10 4 8 20M16 4l-2 16"/></svg></span>Topics discussed</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="matches" style="--accent:#b18cff">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="12" r="5.5"/><circle cx="15" cy="12" r="5.5"/></svg></span>Matches made</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
  </section>

  <section class="clouds" id="clouds">
    <article class="panel" style="--accent:#ff7a59">
      <div class="panel-head"><h2><span class="dot"></span>Hot topics</h2><span class="hint">sized by interest</span></div>
      <div class="cloud" id="topics" role="img" aria-label="Topics word cloud"><div class="empty">Waiting for the first conversations…</div></div>
    </article>
    <article class="panel" style="--accent:#38e8c6">
      <div class="panel-head"><h2><span class="dot"></span>Skills in the room</h2><span class="hint">sized by people</span></div>
      <div class="cloud" id="skills" role="img" aria-label="Skills word cloud"><div class="empty">Waiting for people to join…</div></div>
    </article>
  </section>
</div>
<div class="progress" id="progress"></div>

<script>
(function () {
  'use strict';

  var REFRESH_MS = 10000;
  var SHUFFLE_EVERY = 6; // rearrange the board every minute
  var EASE = 'cubic-bezier(.22, 1, .36, 1)';
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var FONT = getComputedStyle(document.documentElement).getPropertyValue('--font').trim();

  function hash(s) {
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  var measureCtx = document.createElement('canvas').getContext('2d');
  function measure(text, size) {
    measureCtx.font = '600 ' + size + 'px ' + FONT;
    return measureCtx.measureText(text).width;
  }

  // ---- Word cloud ---------------------------------------------------------

  function Cloud(el, palette, highlight) {
    this.el = el;
    this.palette = palette;
    this.highlight = highlight;
    this.empty = el.querySelector('.empty');
    this.nodes = new Map();
    this.words = [];
    this.weights = new Map();
    this.pulses = new Map();
    this.phase = Math.random() * Math.PI * 2;
  }

  Cloud.prototype.setWords = function (words, reshuffle) {
    var next = new Map();
    var self = this;
    words.forEach(function (w) {
      var key = w.text.toLowerCase();
      next.set(key, w.weight);
      var before = self.weights.get(key);
      if (before !== undefined && before !== w.weight) self.pulses.set(key, w.weight > before ? 'swell' : 'shrink');
    });
    this.weights = next;
    this.words = words.slice().sort(function (a, b) { return b.weight - a.weight || a.text.localeCompare(b.text); });
    if (reshuffle) this.phase = Math.random() * Math.PI * 2;
    this.render();
  };

  // Archimedean spiral placement, largest words first; shrink everything and retry until all words fit.
  Cloud.prototype.layout = function () {
    var W = this.el.clientWidth, H = this.el.clientHeight, words = this.words;
    if (!words.length || W < 60 || H < 60) return [];
    var sMax = Math.sqrt(words[0].weight), sMin = Math.sqrt(words[words.length - 1].weight);
    var base = Math.min(W * 0.17, H * 0.24, 150);
    var cx = W / 2, cy = H / 2;
    var stretchX = Math.max(1, W / H), stretchY = Math.max(1, H / W);
    var maxRadius = Math.sqrt(W * W + H * H) / 2;
    var phase = this.phase;
    var best = null;

    for (var attempt = 0, scale = 1; attempt < 9; attempt++, scale *= 0.87) {
      var maxFont = base * scale, minFont = Math.max(11, maxFont * 0.2);
      var placed = [], missed = 0;
      for (var i = 0; i < words.length; i++) {
        var w = words[i];
        var t = sMax === sMin ? 1 : (Math.sqrt(w.weight) - sMin) / (sMax - sMin);
        var size = Math.round(minFont + (maxFont - minFont) * t);
        var h = hash(w.text.toLowerCase());
        var vertical = i > 0 && h % 4 === 0;
        var tw = measure(w.text, size), th = size * 1.05, pad = Math.max(2, size * 0.07);
        var bw = (vertical ? th : tw) + pad * 2, bh = (vertical ? tw : th) + pad * 2;
        if (vertical && bh > H) { vertical = false; bw = tw + pad * 2; bh = th + pad * 2; }
        if (bw > W || bh > H) { missed++; continue; }
        var start = phase + (h % 628) / 100, dir = h % 2 ? 1 : -1, spot = null;
        for (var s = 0; s < 6000; s++) {
          var a = s * 0.11, r = a * 1.9;
          if (r > maxRadius) break;
          var x = cx + dir * r * Math.cos(a + start) * stretchX;
          var y = cy + r * Math.sin(a + start) * stretchY;
          if (x - bw / 2 < 0 || x + bw / 2 > W || y - bh / 2 < 0 || y + bh / 2 > H) continue;
          var hit = false;
          for (var k = 0; k < placed.length; k++) {
            var p = placed[k];
            if (Math.abs(x - p.x) * 2 < bw + p.bw && Math.abs(y - p.y) * 2 < bh + p.bh) { hit = true; break; }
          }
          if (!hit) { spot = { x: x, y: y }; break; }
        }
        if (!spot) { missed++; continue; }
        placed.push({ text: w.text, weight: w.weight, key: w.text.toLowerCase(), x: spot.x, y: spot.y, bw: bw, bh: bh, size: size, t: t, vertical: vertical, hash: h, rank: i });
      }
      if (!best || placed.length > best.length) best = placed;
      if (missed === 0) break;
    }
    return best;
  };

  function transformOf(p, scale) {
    return 'translate(' + p.x.toFixed(1) + 'px,' + p.y.toFixed(1) + 'px) translate(-50%,-50%) rotate(' + (p.vertical ? -90 : 0) + 'deg) scale(' + scale + ')';
  }

  function pulse(node, cls) {
    node.classList.remove('swell', 'shrink');
    void node.offsetWidth;
    node.classList.add(cls);
    setTimeout(function () { node.classList.remove(cls); }, 1600);
  }

  Cloud.prototype.render = function () {
    var self = this, seen = new Set(), placed = this.layout();
    placed.forEach(function (p) {
      seen.add(p.key);
      var node = self.nodes.get(p.key);
      if (!node) {
        node = document.createElement('span');
        node.className = 'w';
        var b = document.createElement('b');
        b.textContent = p.text;
        node.appendChild(b);
        // Swell in from nothing at the target spot.
        node.style.transition = 'none';
        node.style.opacity = '0';
        node.style.fontSize = p.size + 'px';
        node.style.transform = transformOf(p, 0.05);
        self.el.appendChild(node);
        void node.offsetWidth;
        node.style.transition = '';
        self.nodes.set(p.key, node);
      }
      node.firstChild.textContent = p.text;
      node.title = p.text + ' · ' + p.weight;
      node.style.color = self.palette[p.hash % self.palette.length];
      node.style.opacity = String(0.6 + 0.4 * p.t);
      node.style.fontSize = p.size + 'px';
      node.style.transform = transformOf(p, 1);
      node.style.zIndex = String(200 - p.rank);
      node.classList.toggle('hot', self.highlight && p.rank < 3);
      node.classList.toggle('hottest', self.highlight && p.rank === 0);
      var change = self.pulses.get(p.key);
      if (change) pulse(node, change);
    });
    this.pulses.clear();
    // Shrink away the words that left the top 50 (or no longer fit).
    this.nodes.forEach(function (node, key) {
      if (seen.has(key)) return;
      self.nodes.delete(key);
      node.classList.remove('hot', 'hottest');
      node.style.opacity = '0';
      node.style.transform = node.style.transform.replace(/scale\([^)]*\)/, 'scale(0.05)');
      setTimeout(function () { node.remove(); }, 1300);
    });
    this.empty.classList.toggle('show', placed.length === 0);
    this.el.setAttribute('aria-label', this.el.id + ': ' + (placed.slice(0, 10).map(function (p) { return p.text; }).join(', ') || 'none yet'));
  };

  // ---- Counters -----------------------------------------------------------

  var counters = {};
  Array.prototype.forEach.call(document.querySelectorAll('.card'), function (card) {
    counters[card.dataset.key] = { card: card, valueEl: card.querySelector('.value'), deltaEl: card.querySelector('.delta'), value: null, shown: 0, raf: 0 };
  });
  var fmt = new Intl.NumberFormat();

  function setCounter(key, value) {
    var c = counters[key];
    if (!c || c.value === value) return;
    var first = c.value === null, delta = first ? 0 : value - c.value;
    c.value = value;
    var from = c.shown, startAt = performance.now(), duration = reduceMotion ? 1 : first ? 1800 : 1300;
    cancelAnimationFrame(c.raf);
    (function step(now) {
      var k = Math.min(1, (now - startAt) / duration), eased = 1 - Math.pow(1 - k, 4);
      c.shown = Math.round(from + (value - from) * eased);
      c.valueEl.textContent = fmt.format(c.shown);
      if (k < 1) c.raf = requestAnimationFrame(step);
    })(startAt);
    if (delta !== 0) {
      c.deltaEl.textContent = (delta > 0 ? '+' : '−') + fmt.format(Math.abs(delta));
      c.card.classList.remove('bump');
      void c.card.offsetWidth;
      c.card.classList.add('bump');
    }
  }

  // ---- Board rearrangement (FLIP) ------------------------------------------

  var cardEls = Array.prototype.slice.call(document.querySelectorAll('.card'));
  var panelEls = Array.prototype.slice.call(document.querySelectorAll('.panel'));
  var cardShift = 0, panelsSwapped = false;

  function rearrange() {
    if (reduceMotion) return;
    var items = cardEls.concat(panelEls);
    var before = items.map(function (el) { return el.getBoundingClientRect(); });
    cardShift = (cardShift + 1) % cardEls.length;
    panelsSwapped = !panelsSwapped;
    cardEls.forEach(function (el, i) { el.style.order = String((i + cardShift) % cardEls.length); });
    panelEls.forEach(function (el, i) { el.style.order = String(panelsSwapped ? panelEls.length - 1 - i : i); });
    items.forEach(function (el, i) {
      var a = before[i], b = el.getBoundingClientRect();
      var dx = a.left - b.left, dy = a.top - b.top;
      if (!dx && !dy) return;
      el.animate(
        [{ transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.94)' }, { transform: 'translate(' + dx / 2 + 'px,' + dy / 2 + 'px) scale(.97)', offset: .5 }, { transform: 'none' }],
        { duration: 1400, easing: EASE }
      );
    });
  }

  // ---- Data -----------------------------------------------------------------

  var topics = new Cloud(document.getElementById('topics'), ['#ff6b6b', '#ff9f43', '#ffd43b', '#f783ac', '#ff8787', '#e599f7', '#ff7a45', '#ffc078'], true);
  var skills = new Cloud(document.getElementById('skills'), ['#4dd4ff', '#38f2c0', '#a9e34b', '#74c0fc', '#9775fa', '#63e6be', '#66d9e8', '#b197fc'], false);
  var liveEl = document.getElementById('live'), agoEl = document.getElementById('ago');
  var hottestEl = document.getElementById('hottest'), progressEl = document.getElementById('progress');
  var lastOk = 0, updates = 0, hottestText = null;

  function setHottest(text) {
    if (text === hottestText) return;
    var first = hottestText === null;
    hottestText = text;
    var draw = function () {
      hottestEl.textContent = '';
      if (!text) { hottestEl.textContent = 'Listening to the room…'; return; }
      hottestEl.appendChild(document.createTextNode('Hottest topic right now: '));
      var b = document.createElement('b');
      b.textContent = text;
      if (!first) b.className = 'out';
      hottestEl.appendChild(b);
      if (!first) requestAnimationFrame(function () { requestAnimationFrame(function () { b.className = ''; }); });
    };
    var current = hottestEl.querySelector('b');
    if (current && !first) { current.className = 'out'; setTimeout(draw, 450); } else draw();
  }

  function apply(data) {
    updates++;
    var reshuffle = updates > 1;
    if (updates > 1 && (updates - 1) % SHUFFLE_EVERY === 0) rearrange();
    Object.keys(data.counters).forEach(function (k) { setCounter(k, data.counters[k]); });
    topics.setWords(data.topics, reshuffle);
    skills.setWords(data.skills, reshuffle);
    setHottest(data.topics.length ? data.topics[0].text : '');
  }

  function restartProgress() {
    progressEl.classList.remove('run');
    progressEl.style.transitionDuration = '0s';
    void progressEl.offsetWidth;
    progressEl.style.transitionDuration = REFRESH_MS + 'ms';
    progressEl.classList.add('run');
  }

  function refresh() {
    fetch('status.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        lastOk = Date.now();
        liveEl.classList.remove('off');
        liveEl.textContent = 'LIVE';
        apply(data);
      })
      .catch(function () {
        liveEl.classList.add('off');
        liveEl.textContent = 'RECONNECTING';
      })
      .then(function () {
        restartProgress();
        setTimeout(refresh, REFRESH_MS);
      });
  }

  // ---- Clock, resize, fonts ---------------------------------------------------

  var clockEl = document.getElementById('clock');
  function tick() {
    var now = new Date();
    clockEl.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (lastOk) {
      var s = Math.round((Date.now() - lastOk) / 1000);
      agoEl.textContent = s < 2 ? 'updated just now' : 'updated ' + s + 's ago';
    }
  }
  setInterval(tick, 1000);
  tick();

  var resizeTimer = 0;
  function relayout() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { topics.render(); skills.render(); }, 180);
  }
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(relayout);
    ro.observe(topics.el);
    ro.observe(skills.el);
  } else {
    window.addEventListener('resize', relayout);
  }
  // Measurements change once the web font arrives.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(relayout);

  refresh();
})();
</script>
</body>
</html>
`;
