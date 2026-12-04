import os from 'node:os';
import { whatIfItems } from './report.js';
import { roundMs } from './util.js';

// Okabe-Ito. Every bar also carries its kind and value as text, so colour is never the only cue.
const COLORS = {
  hook: '#E69F00',
  mcp: '#56B4E9',
  memory: '#009E73',
  skill: '#CC79A7',
  agent: '#0072B2',
  hookOutput: '#D55E00',
};

const TOKEN_KINDS = [
  { kind: 'skill', label: 'skill listing', color: COLORS.skill },
  { kind: 'memory', label: 'CLAUDE.md', color: COLORS.memory },
  { kind: 'mcp', label: 'mcp schema', color: COLORS.mcp },
  { kind: 'hook', label: 'hook output', color: COLORS.hookOutput },
  { kind: 'agent', label: 'agent listing', color: COLORS.agent },
];

const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function renderHtml(report) {
  const after = report.whatIf ? whatIfItems(report.items, report) : null;
  const removed = new Set(report.whatIf ? report.whatIf.removed.union : []);
  const scaleMs = timeScale(report.items);
  const scaleTokens = tokenScale(report.items);
  const sections = [
    renderView({
      id: 'before',
      title: report.whatIf ? 'Before' : 'Session start',
      items: report.items,
      totals: report.totals,
      scaleMs,
      scaleTokens,
      ghosts: new Set(),
    }),
  ];
  if (after) {
    sections.push(renderView({
      id: 'after',
      title: `After top ${report.whatIf.n} cuts`,
      subtitle: 'simulated, nothing was changed',
      items: report.items,
      totals: report.whatIf.totals,
      scaleMs,
      scaleTokens,
      ghosts: removed,
      before: report.totals,
    }));
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>cc-startup report</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #111418;
  --muted: #5b6573;
  --line: #e2e6eb;
  --track: #f1f3f6;
  --panel: #f8f9fb;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0e1116;
    --fg: #eef1f5;
    --muted: #9aa5b3;
    --line: #2a313b;
    --track: #1a2028;
    --panel: #141920;
  }
}
:root[data-theme="dark"] {
  --bg: #0e1116;
  --fg: #eef1f5;
  --muted: #9aa5b3;
  --line: #2a313b;
  --track: #1a2028;
  --panel: #141920;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.4 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-variant-numeric: tabular-nums;
}
main { max-width: 1120px; margin: 0 auto; padding: 28px 16px 40px; }
h1 { margin: 0; font-size: 22px; letter-spacing: -0.01em; }
h2 { margin: 0; font-size: 18px; }
h3 { margin: 22px 0 10px; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
.meta { color: var(--muted); font-size: 13px; }
.view { margin-top: 22px; padding: 20px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); }
.view-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-top: 14px; }
.tile { padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); }
.tile b { display: block; font-size: 24px; letter-spacing: -0.02em; }
.tile span { color: var(--muted); font-size: 12px; }
.tile s { color: var(--muted); font-weight: 400; font-size: 14px; margin-right: 6px; }
.rows { display: grid; gap: 4px; }
.row { display: grid; grid-template-columns: 60px minmax(90px, 190px) 1fr 150px; gap: 10px; align-items: center; min-height: 24px; }
.kind { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.track { position: relative; height: 16px; border-radius: 4px; background: var(--track); overflow: hidden; }
.bar { position: absolute; top: 0; bottom: 0; border-radius: 3px; }
.bar.init { opacity: 0.55; }
.bar.hatch { background-image: repeating-linear-gradient(135deg, currentColor 0 3px, transparent 3px 7px) !important; background-color: transparent !important; }
.value { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.value .why { color: var(--muted); }
.row.ghost .name, .row.ghost .value { color: var(--muted); text-decoration: line-through; }
.row.ghost .bar { background: transparent !important; border: 1.5px dashed var(--muted); }
.row.ghost .kind { color: var(--fg); font-weight: 700; }
.note { color: var(--muted); font-size: 13px; }
.row.sub { min-height: 0; margin-top: -2px; }
.items { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.items s.ghost { text-decoration: line-through; }
.seg.ghost { background: transparent; border: 1.5px dashed var(--muted); box-sizing: border-box; border-radius: 3px; }
.seg { position: absolute; top: 0; bottom: 0; border-right: 1px solid var(--panel); }
.cuts { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
.cuts ol { margin: 0; padding-left: 22px; }
.cuts li { margin: 2px 0; }
.cuts li span { color: var(--muted); }
footer { margin-top: 18px; color: var(--muted); font-size: 12px; }
body.solo .view:not(.shown), body.solo .cutlist { display: none; }
@media (max-width: 640px) {
  .row { grid-template-columns: 36px 96px 1fr 84px; gap: 6px; }
  .view { padding: 14px; }
}
</style>
</head>
<body>
<main>
<h1>cc-startup</h1>
<p class="meta">${escapeHtml(displayPath(report.cwd))}</p>
${sections.join('\n')}
${renderCutList(report)}
<footer>Wall time is the parallel critical path: Claude Code starts SessionStart hooks and MCP servers together. Token counts are approximate. Tokenizer: ${escapeHtml(report.tokenizer)}. Remote MCP servers are listed, not measured.</footer>
</main>
<script>
(function () {
  var parts = location.hash.slice(1).split(',');
  if (parts.indexOf('dark') >= 0) document.documentElement.setAttribute('data-theme', 'dark');
  if (parts.indexOf('light') >= 0) document.documentElement.setAttribute('data-theme', 'light');
  var view = document.getElementById('view-' + parts[0]);
  if (view) { document.body.classList.add('solo'); view.classList.add('shown'); }
})();
</script>
</body>
</html>
`;
}

function renderView({ id, title, subtitle, items, totals, scaleMs, scaleTokens, ghosts, before }) {
  const ran = (kind) => items.filter((item) => item.kind === kind && item.ran === true && !ghosts.has(item.id)).length;
  const remote = items.filter((item) => item.kind === 'mcp' && item.skipped === 'not measured: remote').length;
  const wall = typeof totals.wallMs === 'number' ? `${fmt.format(totals.wallMs)} ms` : 'not run';
  const was = (value, unit) => (before && typeof value === 'number' ? `<s>${escapeHtml(fmt.format(value))}${unit}</s>` : '');
  return `<section class="view" id="view-${id}">
<div class="view-head"><h2>${escapeHtml(title)}</h2>${subtitle ? `<span class="meta">${escapeHtml(subtitle)}</span>` : ''}</div>
<div class="tiles">
<div class="tile"><b>${before ? was(before.wallMs, ' ms') : ''}${escapeHtml(wall)}</b><span>hooks and MCP servers before the first prompt</span></div>
<div class="tile"><b>${before ? was(before.tokens, '') : ''}${escapeHtml(fmt.format(totals.tokens))}</b><span>approximate context tokens before the first prompt</span></div>
<div class="tile"><b>${ran('hook')} / ${ran('mcp')}</b><span>hooks ran / stdio servers started${remote ? `, ${remote} remote` : ''}</span></div>
</div>
<h3>Wall time</h3>
${timelineRows(items, scaleMs, ghosts)}
<h3>Context tokens</h3>
${tokenRows(items, scaleTokens, ghosts)}
</section>`;
}

function timelineRows(items, scaleMs, ghosts) {
  const rows = items
    .filter((item) => (item.kind === 'hook' || item.kind === 'mcp') && !item.skipped)
    .sort((a, b) => startOrder(a) - startOrder(b) || duration(b) - duration(a) || String(a.id).localeCompare(String(b.id)));
  if (rows.length === 0 && !items.some((item) => item.skipped === 'not measured: remote')) return '<p class="note">no hooks or servers</p>';
  const pct = (ms) => `${Math.max(0, Math.min(100, (ms / scaleMs) * 100)).toFixed(2)}%`;
  const out = rows.map((item) => {
    const ghost = ghosts.has(item.id);
    const head = `<div class="row${ghost ? ' ghost' : ''}" title="${escapeHtml(item.name)}"><span class="kind">${ghost ? `cut ${escapeHtml(item.kind)}` : escapeHtml(item.kind)}</span><span class="name">${escapeHtml(item.name)}</span>`;
    if (typeof item.startMs !== 'number' || typeof item.endMs !== 'number') {
      const note = item.startMs === 'not run' ? 'not run' : (item.skipped || 'not measured');
      return `${head}<span class="note">${escapeHtml(note)}</span><span></span></div>`;
    }
    const color = item.kind === 'hook' ? COLORS.hook : COLORS.mcp;
    const failed = item.ran === false;
    const ms = `${fmt.format(roundMs(item.endMs - item.startMs))} ms`;
    const detail = failed ? item.reason : item.note;
    const why = detail ? ` <span class="why">${escapeHtml(detail)}</span>` : '';
    const style = (from, to) => `left:${pct(from)};width:max(2px, calc(${pct(to)} - ${pct(from)}));background:${color};color:${color}`;
    let bars;
    if (item.kind === 'mcp' && typeof item.initMs === 'number' && item.initMs >= item.startMs && item.initMs <= item.endMs) {
      bars = `<span class="bar init${failed ? ' hatch' : ''}" style="${style(item.startMs, item.initMs)}"></span><span class="bar${failed ? ' hatch' : ''}" style="${style(item.initMs, item.endMs)}"></span>`;
    } else {
      bars = `<span class="bar${failed ? ' hatch' : ''}" style="${style(item.startMs, item.endMs)}"></span>`;
    }
    return `${head}<span class="track">${bars}</span><span class="value">${escapeHtml(ms)}${why}</span></div>`;
  });
  const remote = items.filter((item) => item.kind === 'mcp' && item.skipped === 'not measured: remote');
  if (remote.length > 0) {
    out.push(`<div class="row"><span class="kind">mcp</span><span class="name">${remote.length} remote</span><span class="note">not measured: ${escapeHtml(remote.map((item) => item.name).join(', '))}</span><span></span></div>`);
  }
  return `<div class="rows" role="img" aria-label="Startup wall time flame chart">\n${out.join('\n')}\n</div>`;
}

function tokenRows(items, scaleTokens, ghosts) {
  const out = TOKEN_KINDS.map(({ kind, label, color }) => {
    const all = items.filter((item) => item.kind === kind && numeric(item.tokens) > 0)
      .sort((a, b) => b.tokens - a.tokens || String(a.id).localeCompare(String(b.id)));
    const kept = all.filter((item) => !ghosts.has(item.id));
    const total = kept.reduce((sum, item) => sum + item.tokens, 0);
    const cut = all.length - kept.length;
    let x = 0;
    const segs = kept.map((item) => {
      const w = (item.tokens / scaleTokens) * 100;
      const seg = `<span class="seg" style="left:${x.toFixed(3)}%;width:${w.toFixed(3)}%;background:${color}" title="${escapeHtml(`${item.name} ${item.tokens}`)}"></span>`;
      x += w;
      return seg;
    }).join('');
    const ghostSegs = all.filter((item) => ghosts.has(item.id)).map((item) => {
      const w = (item.tokens / scaleTokens) * 100;
      const seg = `<span class="seg ghost" style="left:${x.toFixed(3)}%;width:${w.toFixed(3)}%" title="${escapeHtml(`cut ${item.name} ${item.tokens}`)}"></span>`;
      x += w;
      return seg;
    }).join('');
    const shown = kept.slice(0, 3).map((item) => `${escapeHtml(item.name)} ${escapeHtml(fmt.format(item.tokens))}`);
    if (kept.length > 3) shown.push(`+${kept.length - 3} more`);
    const cuts = all.filter((item) => ghosts.has(item.id))
      .map((item) => `<s class="ghost">cut: ${escapeHtml(item.name)} ${escapeHtml(fmt.format(item.tokens))}</s>`);
    const line = shown.length || cuts.length
      ? `<div class="row sub"><span></span><span></span><span class="items">${shown.join(' · ')}${shown.length && cuts.length ? ' · ' : ''}</span><span></span></div>`
      : '';
    const sub = line && cuts.length ? line.replace('</span><span></span></div>', `${cuts.join(' · ')}</span><span></span></div>`) : line;
    return `<div class="row"><span class="kind">${escapeHtml(kind === 'hook' ? 'hook' : kind)}</span><span class="name">${escapeHtml(label)}</span><span class="track">${segs}${ghostSegs}</span><span class="value">${escapeHtml(fmt.format(total))} tok <span class="why">${kept.length} ${kept.length === 1 ? 'item' : 'items'}${cut ? `, ${cut} cut` : ''}</span></span></div>${sub}`;
  });
  return `<div class="rows" role="img" aria-label="Startup context token bars">\n${out.join('\n')}\n</div>`;
}

function renderCutList(report) {
  const list = (entries, value, label) => (entries.length === 0
    ? '<p class="note">none</p>'
    : `<ol>${entries.slice(0, 10).map((entry) => `<li><b>${escapeHtml(value(entry))}</b> ${escapeHtml(label(entry))}</li>`).join('')}</ol>`);
  const cuts = report.cuts || { time: [], token: [], plugin: [] };
  return `<section class="view cutlist">
<h2>Cut list</h2>
<div class="cuts">
<div><h3>Time</h3>${list(cuts.time, (c) => `${fmt.format(c.ms)} ms`, (c) => `${c.kind} ${c.name} (${c.source})`)}</div>
<div><h3>Tokens</h3>${list(cuts.token, (c) => fmt.format(c.tokens), (c) => `${c.kind} ${c.name} (${c.source})`)}</div>
<div><h3>Plugins</h3>${list(cuts.plugin || [], (c) => fmt.format(c.tokens), (c) => `${c.source.slice('plugin:'.length)}, ${c.items} items${c.ms ? `, ${fmt.format(c.ms)} ms` : ''}`)}</div>
</div>
</section>`;
}

function timeScale(items) {
  return Math.max(1, ...items.flatMap((item) => [item.startMs, item.endMs].filter((v) => typeof v === 'number')));
}

function tokenScale(items) {
  const totals = TOKEN_KINDS.map(({ kind }) => items
    .filter((item) => item.kind === kind)
    .reduce((sum, item) => sum + numeric(item.tokens), 0));
  return Math.max(1, ...totals);
}

function displayPath(value) {
  const home = process.env.HOME || os.homedir();
  const text = String(value ?? '');
  return home && (text === home || text.startsWith(`${home}/`)) ? `~${text.slice(home.length)}` : text;
}

function duration(item) {
  return typeof item.startMs === 'number' && typeof item.endMs === 'number' ? item.endMs - item.startMs : 0;
}

function startOrder(item) {
  return typeof item.startMs === 'number' ? item.startMs : Number.POSITIVE_INFINITY;
}

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]));
}
