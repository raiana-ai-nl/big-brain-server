/**
 * The public live status board served at GET /. One self-contained page: it
 * polls ./status.json every 10 seconds and animates the changes. Everything
 * (word-cloud layout included) runs in the browser without third-party
 * scripts; the web fonts are optional and fall back to system fonts. Colours
 * and type follow the Big Brain app (big-brain/src/features/onboarding/theme.ts).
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
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@500&family=Space+Grotesk:wght@600&display=swap">
<style>
/* The Big Brain app's design identity (big-brain/src/features/onboarding/theme.ts) */
:root {
  --background: #eef0f4;
  --surface: #fbfbfd;
  --card: #ffffff;
  --tint: #f1f3f7;
  --ink: #121826;
  --ink-soft: #2c3446;
  --muted: #6b7385;
  --line: #dde1e9;
  --edge: #cdd2dc;
  --accent: #12a07c;
  --accent-soft: #dcf3ec;
  --person: #3f6fdc;
  --skill: #12a07c;
  --company: #d98a2b;
  --school: #c4477b;
  --interest: #7b5cc4;
  --interest-soft: #ece6f8;
  --display: 'Space Grotesk', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
  --body: 'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  --mono: 'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, monospace;
  --shadow: 0 6px 12px rgba(18, 24, 38, .08);
  --ease: cubic-bezier(.22, 1, .36, 1);
  --gap: clamp(12px, 1.4vw, 24px);
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; }
body {
  background:
    radial-gradient(900px 600px at 100% 0%, rgba(123, 92, 196, .07), transparent 70%),
    radial-gradient(900px 600px at 0% 100%, rgba(18, 160, 124, .07), transparent 70%),
    var(--background);
  color: var(--ink);
  font-family: var(--body);
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
}

.app {
  position: relative; height: 100vh;
  display: grid; grid-template-rows: auto auto minmax(0, 1fr); gap: var(--gap);
  padding: clamp(16px, 2vw, 38px);
}

/* Header */
.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: clamp(12px, 1.2vw, 20px); min-width: 0; }
.logo { width: clamp(46px, 3.6vw, 64px); height: clamp(46px, 3.6vw, 64px); flex: none; border-radius: 30%; background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow); padding: 6px; }
.logo .dot { animation: node 3.2s ease-in-out infinite; transform-origin: center; transform-box: fill-box; }
.logo .dot:nth-of-type(2) { animation-delay: -.6s; }
.logo .dot:nth-of-type(3) { animation-delay: -1.2s; }
.logo .dot:nth-of-type(4) { animation-delay: -1.8s; }
.logo .dot:nth-of-type(5) { animation-delay: -2.4s; }
@keyframes node { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.3); } }
.date { font-family: var(--mono); font-size: clamp(11px, .8vw, 14px); color: var(--muted); }
h1 { font-family: var(--display); font-weight: 600; font-size: clamp(28px, 2.6vw, 48px); line-height: 1.05; letter-spacing: -.025em; color: var(--ink); margin-top: 2px; }
h1 span { color: var(--muted); }
.hottest { display: flex; align-items: center; gap: 10px; min-width: 0; }
.hottest .tag { font-size: clamp(12px, .9vw, 15px); color: var(--muted); white-space: nowrap; }
.chip {
  display: inline-flex; align-items: center; gap: 8px; max-width: 34vw;
  padding: 7px 14px; border-radius: 999px; background: var(--interest-soft); color: var(--interest);
  font-weight: 600; font-size: clamp(13px, 1vw, 17px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  transition: opacity .45s, transform .45s var(--ease);
}
.chip::before { content: ''; flex: none; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.chip.out { opacity: 0; transform: translateY(6px); }
.chip.idle { background: var(--tint); color: var(--muted); }
.meta { display: flex; align-items: center; gap: clamp(10px, 1.2vw, 20px); }
.ago { font-family: var(--mono); font-size: clamp(11px, .8vw, 13px); color: var(--muted); }
.pill {
  display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px 7px 11px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--card);
  font-weight: 500; font-size: clamp(12px, .85vw, 14px); color: var(--ink);
}
.pill::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: ping 1.8s infinite; }
.pill.off::before { background: var(--company); animation: none; }
@keyframes ping { 0% { box-shadow: 0 0 0 0 rgba(18, 160, 124, .45); } 100% { box-shadow: 0 0 0 10px rgba(18, 160, 124, 0); } }
.clock { font-family: var(--display); font-weight: 600; font-size: clamp(22px, 1.9vw, 34px); letter-spacing: -.02em; color: var(--ink); font-variant-numeric: tabular-nums; }

/* Counters */
.counters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--gap); }
.card {
  position: relative; overflow: hidden; border-radius: 22px;
  padding: clamp(14px, 1.3vw, 24px) clamp(16px, 1.5vw, 28px);
  background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow);
  transition: box-shadow .6s var(--ease);
}
.card.bump { animation: ring 1.8s var(--ease); }
@keyframes ring {
  0% { box-shadow: var(--shadow), 0 0 0 0 color-mix(in srgb, var(--kind) 35%, transparent); }
  30% { box-shadow: var(--shadow), 0 0 0 5px color-mix(in srgb, var(--kind) 22%, transparent); }
  100% { box-shadow: var(--shadow), 0 0 0 0 color-mix(in srgb, var(--kind) 0%, transparent); }
}
.label { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: clamp(13px, 1vw, 17px); color: var(--ink); }
.icon {
  width: clamp(30px, 2.3vw, 40px); height: clamp(30px, 2.3vw, 40px); border-radius: 33%; flex: none;
  display: grid; place-items: center; background: var(--tint); color: var(--kind);
}
.icon svg { width: 58%; height: 58%; }
.value {
  display: inline-block; transform-origin: left 70%;
  font-family: var(--display); font-weight: 600; font-size: clamp(40px, 4.4vw, 88px);
  letter-spacing: -.04em; line-height: 1; margin-top: clamp(10px, 1vw, 16px);
  color: var(--ink); font-variant-numeric: tabular-nums; transition: color .8s;
}
.card.bump .value { animation: bump 1s var(--ease); }
@keyframes bump { 0% { transform: scale(1); } 30% { transform: scale(1.1); color: var(--kind); } 100% { transform: scale(1); } }
.unit { font-size: clamp(11px, .8vw, 13px); font-family: var(--mono); color: var(--muted); margin-left: 6px; }
.delta {
  position: absolute; right: clamp(14px, 1.3vw, 24px); top: clamp(14px, 1.3vw, 24px);
  padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: clamp(12px, .9vw, 15px);
  color: var(--kind); background: color-mix(in srgb, var(--kind) 13%, white);
  opacity: 0; transform: translateY(6px) scale(.85);
}
.card.bump .delta { animation: delta 2.6s var(--ease); }
@keyframes delta {
  0% { opacity: 0; transform: translateY(6px) scale(.85); }
  15%, 70% { opacity: 1; transform: translateY(0) scale(1); }
  100% { opacity: 0; transform: translateY(-8px) scale(.95); }
}

/* Word-cloud panels */
.clouds { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--gap); min-height: 0; }
.panel {
  position: relative; display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  border-radius: 22px; background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow);
}
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: clamp(14px, 1.3vw, 24px) clamp(16px, 1.5vw, 28px) 0; }
.panel h2 { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: clamp(14px, 1.15vw, 20px); color: var(--ink); }
.panel h2 .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--kind); }
.panel .hint { font-size: clamp(12px, .85vw, 14px); color: var(--muted); text-align: right; }
.panel .count { font-family: var(--mono); }
.cloud { position: relative; flex: 1; min-height: 0; margin: clamp(6px, .6vw, 12px); }
.w {
  position: absolute; left: 0; top: 0; white-space: nowrap; line-height: 1;
  font-family: var(--display); font-weight: 600; letter-spacing: -.01em; user-select: none;
  transition: transform 1.6s var(--ease), font-size 1.6s var(--ease), color 1.2s ease, opacity 1s ease;
}
.w > b { position: relative; display: inline-block; font-weight: inherit; padding: .08em .1em; isolation: isolate; }
.w.swell > b { animation: swell 1.5s var(--ease); }
.w.shrink > b { animation: shrink 1.5s var(--ease); }
@keyframes swell { 0% { transform: scale(1); } 35% { transform: scale(1.35); } 100% { transform: scale(1); } }
@keyframes shrink { 0% { transform: scale(1); } 35% { transform: scale(.72); opacity: .55; } 100% { transform: scale(1); } }
/* The hottest topic sits on a soft chip, like the app's interest tags */
.w.hottest > b::before {
  content: ''; position: absolute; inset: -.04em -.16em; z-index: -1; border-radius: .32em;
  background: var(--interest-soft); animation: halo 2.8s ease-in-out infinite;
}
@keyframes halo {
  0%, 100% { box-shadow: 0 0 0 0 rgba(123, 92, 196, .28); }
  50% { box-shadow: 0 0 0 .14em rgba(123, 92, 196, 0); }
}
.empty {
  position: absolute; inset: clamp(8px, 1vw, 18px); display: grid; place-items: center; text-align: center; padding: 16px;
  border: 1px dashed var(--line); border-radius: 18px; color: var(--muted); font-size: clamp(14px, 1.05vw, 18px);
  pointer-events: none; opacity: 0; transition: opacity .8s;
}
.empty.show { opacity: 1; }

/* Thin bar that fills up until the next refresh */
.progress { position: fixed; left: 0; right: 0; bottom: 0; height: 3px; z-index: 2; transform-origin: left; transform: scaleX(0); background: var(--accent); opacity: .55; }
.progress.run { transition: transform linear; transform: scaleX(1); }

@media (max-width: 960px) {
  body { overflow: auto; }
  .app { height: auto; min-height: 100vh; grid-template-rows: auto auto auto; }
  .counters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .clouds { grid-template-columns: minmax(0, 1fr); }
  .panel { height: 70vh; min-height: 380px; }
  .chip { max-width: 60vw; }
}
@media (max-width: 520px) {
  .app { padding: 16px; }
  .ago, .hottest .tag { display: none; }
  .panel { height: 64vh; }
}
@media (prefers-reduced-motion: reduce) {
  .logo .dot, .pill::before, .w.hottest > b::before { animation: none; }
  .w { transition-duration: .01s; }
}
</style>
</head>
<body>
<div class="app">
  <header class="top">
    <div class="brand">
      <svg class="logo" viewBox="0 0 48 48" aria-hidden="true">
        <g stroke="#cdd2dc" stroke-width="1.4">
          <line x1="24" y1="24" x2="10" y2="13"/><line x1="24" y1="24" x2="37" y2="10"/><line x1="24" y1="24" x2="40" y2="29"/>
          <line x1="24" y1="24" x2="29" y2="40"/><line x1="24" y1="24" x2="9" y2="33"/>
        </g>
        <circle class="dot" cx="10" cy="13" r="3.6" fill="#12a07c"/>
        <circle class="dot" cx="37" cy="10" r="3.6" fill="#7b5cc4"/>
        <circle class="dot" cx="40" cy="29" r="3.6" fill="#d98a2b"/>
        <circle class="dot" cx="29" cy="40" r="3.6" fill="#c4477b"/>
        <circle class="dot" cx="9" cy="33" r="3.6" fill="#7b5cc4"/>
        <circle cx="24" cy="24" r="8.5" fill="#f1f3f7"/>
        <circle cx="24" cy="24" r="7" fill="#3f6fdc"/>
      </svg>
      <div style="min-width:0">
        <p class="date" id="date"></p>
        <h1>Big Brain <span>live</span></h1>
      </div>
    </div>
    <div class="hottest">
      <span class="tag">Hottest topic</span>
      <span class="chip idle" id="hottest">Listening to the room…</span>
    </div>
    <div class="meta">
      <span class="ago" id="ago">connecting…</span>
      <span class="pill" id="live">Live</span>
      <span class="clock" id="clock">--:--</span>
    </div>
  </header>

  <section class="counters" id="counters">
    <article class="card" data-key="people" style="--kind:#3f6fdc">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.3"/><path d="M3 20c0-3.4 2.7-5.8 6-5.8s6 2.4 6 5.8"/><circle cx="17.5" cy="9" r="2.5"/><path d="M16.5 14.3c2.7.2 4.5 2.4 4.5 5.2"/></svg></span>People here</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="meetings" style="--kind:#d98a2b">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 5h11v8H8l-4 3z"/><path d="M15 9h5v8l-3-2.4h-6V13"/></svg></span>Meetings held</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="topicsDiscussed" style="--kind:#7b5cc4">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h15M4 15h15M10 4 8 20M16 4l-2 16"/></svg></span>Topics discussed</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
    <article class="card" data-key="matches" style="--kind:#12a07c">
      <div class="label"><span class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="12" r="5.5"/><circle cx="15" cy="12" r="5.5"/></svg></span>Matches made</div>
      <div class="value">0</div><span class="delta"></span>
    </article>
  </section>

  <section class="clouds" id="clouds">
    <article class="panel" style="--kind:#7b5cc4">
      <div class="panel-head"><h2><span class="dot"></span>Hot topics</h2><span class="hint">sized by interest</span></div>
      <div class="cloud" id="topics" role="img" aria-label="Topics word cloud"><div class="empty">Waiting for the first conversations…</div></div>
    </article>
    <article class="panel" style="--kind:#12a07c">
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
  var FONT = getComputedStyle(document.documentElement).getPropertyValue('--display').trim();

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
        var hottest = this.highlight && i === 0;
        var tw = measure(w.text, size), th = size * 1.05, pad = Math.max(2, size * (hottest ? 0.2 : 0.07));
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
      node.style.color = self.palette[(p.hash >>> 9) % self.palette.length];
      node.style.opacity = String(0.78 + 0.22 * p.t);
      node.style.fontSize = p.size + 'px';
      node.style.transform = transformOf(p, 1);
      node.style.zIndex = String(200 - p.rank);
      node.classList.toggle('hottest', self.highlight && p.rank === 0);
      var change = self.pulses.get(p.key);
      if (change) pulse(node, change);
    });
    this.pulses.clear();
    // Shrink away the words that left the top 50 (or no longer fit).
    this.nodes.forEach(function (node, key) {
      if (seen.has(key)) return;
      self.nodes.delete(key);
      node.classList.remove('hottest');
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

  var topics = new Cloud(document.getElementById('topics'), ['#7b5cc4', '#5d41a8', '#9478d6', '#c4477b', '#3f6fdc', '#6a4fb8', '#a0447f', '#8466cc'], true);
  var skills = new Cloud(document.getElementById('skills'), ['#12a07c', '#0d7a5e', '#1aa985', '#3f6fdc', '#d98a2b', '#0f8f6f', '#2f5fc8', '#0b6b52'], false);
  var liveEl = document.getElementById('live'), agoEl = document.getElementById('ago');
  var hottestEl = document.getElementById('hottest'), progressEl = document.getElementById('progress');
  var lastOk = 0, updates = 0, hottestText = null;

  function setHottest(text) {
    if (text === hottestText) return;
    var first = hottestText === null;
    hottestText = text;
    var draw = function () {
      hottestEl.textContent = text || 'Listening to the room…';
      hottestEl.title = text || '';
      hottestEl.classList.toggle('idle', !text);
      hottestEl.classList.remove('out');
    };
    if (first) { draw(); return; }
    hottestEl.classList.add('out');
    setTimeout(draw, 450);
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
        liveEl.textContent = 'Live';
        apply(data);
      })
      .catch(function () {
        liveEl.classList.add('off');
        liveEl.textContent = 'Reconnecting';
      })
      .then(function () {
        restartProgress();
        setTimeout(refresh, REFRESH_MS);
      });
  }

  // ---- Clock, resize, fonts ---------------------------------------------------

  var clockEl = document.getElementById('clock'), dateEl = document.getElementById('date');
  function tick() {
    var now = new Date();
    clockEl.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    dateEl.textContent = now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase();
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
