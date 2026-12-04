import { whatIfItems } from './report.js';
import { roundMs } from './util.js';

const COLORS = {
  hook: '#E69F00',
  mcp: '#56B4E9',
  memory: '#009E73',
  skill: '#CC79A7',
  agent: '#0072B2',
  hookOutput: '#D55E00',
};

const TOKEN_KINDS = [
  { kind: 'memory', label: 'memory', color: COLORS.memory },
  { kind: 'skill', label: 'skill', color: COLORS.skill },
  { kind: 'agent', label: 'agent', color: COLORS.agent },
  { kind: 'mcp', label: 'mcp schema', color: COLORS.mcp },
  { kind: 'hook', label: 'hook output', color: COLORS.hookOutput },
];

export function renderHtml(report) {
  const before = renderChart(report.items, report.totals, 'Before', 'before');
  const body = report.whatIf
    ? `<div class="compare">${before}${renderChart(whatIfItems(report.items, report), report.whatIf.totals, `After top ${report.whatIf.n} cuts`, 'after')}</div>`
    : before;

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
  --fg: #17202a;
  --muted: #5f6b7a;
  --line: #d7dde5;
  --panel: #f6f8fa;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #12161c;
    --fg: #edf1f5;
    --muted: #a8b2bf;
    --line: #38414d;
    --panel: #1b222b;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
h1 { margin: 0 0 6px; font-size: 24px; }
h2 { margin: 0 0 8px; font-size: 18px; }
h3 { margin: 18px 0 8px; font-size: 14px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
p { margin: 0; }
.meta, footer { color: var(--muted); font-size: 13px; }
.chart {
  min-width: 0;
  margin-top: 20px;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
}
.compare {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
  gap: 16px;
  align-items: start;
}
svg { display: block; width: 100%; height: auto; overflow: visible; }
.axis { stroke: var(--line); stroke-width: 1; }
.axis-label, .row-label, .bar-label, .empty-label { fill: var(--fg); font-size: 11px; }
.bar-label { font-weight: 600; }
.token-label { fill: #111111; font-size: 10px; font-weight: 600; }
.muted { fill: var(--muted); }
footer { margin-top: 18px; }
</style>
</head>
<body>
<h1>cc-startup</h1>
<p class="meta">${escapeHtml(report.cwd)}</p>
${body}
<footer>Token counts are approximate. Tokenizer: ${escapeHtml(report.tokenizer)}.</footer>
</body>
</html>
`;
}

function renderChart(items, totals, title, suffix) {
  const wall = typeof totals.wallMs === 'number' ? `${totals.wallMs} ms` : 'not run';
  return `<section class="chart">
<h2>${escapeHtml(title)}</h2>
<p class="meta">wall ${escapeHtml(wall)}, ${escapeHtml(totals.tokens)} approximate tokens</p>
<h3>Wall time</h3>
${timelineSvg(items, suffix)}
<h3>Context tokens</h3>
${tokenBarsSvg(items, suffix)}
</section>`;
}

function timelineSvg(items, suffix) {
  const rows = items
    .filter((item) => item.kind === 'hook' || item.kind === 'mcp')
    .sort((a, b) => startOrder(a) - startOrder(b) || String(a.id).localeCompare(String(b.id)));
  const rowHeight = 34;
  const top = 32;
  const left = 230;
  const chartWidth = 690;
  const width = 960;
  const height = top + Math.max(1, rows.length) * rowHeight + 18;
  const maxEnd = Math.max(1, ...rows.flatMap((item) => [
    typeof item.startMs === 'number' ? item.startMs : 0,
    typeof item.endMs === 'number' ? item.endMs : 0,
  ]));
  const xFor = (ms) => left + (ms / maxEnd) * chartWidth;
  const parts = [
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Startup wall time flame chart">`,
    hatchDefs(suffix),
    `<line class="axis" x1="${left}" y1="${top - 8}" x2="${left + chartWidth}" y2="${top - 8}"/>`,
    `<text class="axis-label" x="${left}" y="14">0 ms</text>`,
    `<text class="axis-label" x="${left + chartWidth}" y="14" text-anchor="end">${escapeHtml(roundMs(maxEnd))} ms</text>`,
  ];

  if (rows.length === 0) {
    parts.push(`<text class="empty-label muted" x="${left}" y="${top + 18}">no hooks or servers</text>`);
  }

  rows.forEach((item, index) => {
    const y = top + index * rowHeight;
    const centerY = y + 17;
    parts.push(`<text class="row-label" x="0" y="${centerY + 4}">${escapeHtml(item.kind)}  ${escapeHtml(item.name)}</text>`);
    parts.push(`<line class="axis" x1="0" y1="${y + rowHeight}" x2="${width}" y2="${y + rowHeight}" opacity="0.35"/>`);

    if (typeof item.startMs !== 'number' || typeof item.endMs !== 'number') {
      const note = item.startMs === 'not run' ? 'not run' : (item.skipped || 'not measured');
      parts.push(`<text class="empty-label muted" x="${left + 4}" y="${centerY + 4}">${escapeHtml(note)}</text>`);
      return;
    }

    const start = xFor(item.startMs);
    const end = xFor(item.endMs);
    const widthMs = Math.max(0, item.endMs - item.startMs);
    const duration = `${roundMs(widthMs)} ms`;
    const failed = item.ran === false;
    const color = item.kind === 'hook' ? COLORS.hook : COLORS.mcp;
    const fill = failed ? `url(#hatch-${item.kind}-${suffix})` : color;
    const reason = failed && item.reason ? `, ${item.reason}` : '';

    if (item.kind === 'mcp' && typeof item.initMs === 'number' && item.initMs >= item.startMs && item.initMs <= item.endMs) {
      const init = xFor(item.initMs);
      const firstWidth = Math.max(1, init - start);
      const secondWidth = Math.max(1, end - init);
      parts.push(`<rect x="${start}" y="${y + 7}" width="${firstWidth}" height="18" fill="${fill}" opacity="0.62" rx="2"/>`);
      parts.push(`<rect x="${init}" y="${y + 7}" width="${secondWidth}" height="18" fill="${fill}" rx="2"/>`);
      parts.push(`<text class="bar-label" x="${start + 4}" y="${centerY + 4}">${escapeHtml(item.name)} init ${escapeHtml(roundMs(item.initMs - item.startMs))} ms</text>`);
      parts.push(`<text class="bar-label" x="${init + 4}" y="${centerY + 4}">${escapeHtml(item.name)} tools ${escapeHtml(roundMs(item.endMs - item.initMs))} ms, total ${escapeHtml(duration)}${escapeHtml(reason)}</text>`);
    } else {
      const barWidth = Math.max(2, end - start);
      parts.push(`<rect x="${start}" y="${y + 7}" width="${barWidth}" height="18" fill="${fill}" rx="2"/>`);
      parts.push(`<text class="bar-label" x="${start + 4}" y="${centerY + 4}">${escapeHtml(item.name)} ${escapeHtml(duration)}${escapeHtml(reason)}</text>`);
    }
  });

  parts.push('</svg>');
  return parts.join('\n');
}

function hatchDefs(suffix) {
  return `<defs>
<pattern id="hatch-hook-${suffix}" patternUnits="userSpaceOnUse" width="7" height="7">
<rect width="7" height="7" fill="${COLORS.hook}" opacity="0.25"/>
<path d="M0 7 L7 0" stroke="${COLORS.hook}" stroke-width="2"/>
</pattern>
<pattern id="hatch-mcp-${suffix}" patternUnits="userSpaceOnUse" width="7" height="7">
<rect width="7" height="7" fill="${COLORS.mcp}" opacity="0.25"/>
<path d="M0 7 L7 0" stroke="${COLORS.mcp}" stroke-width="2"/>
</pattern>
</defs>`;
}

function tokenBarsSvg(items, suffix) {
  const rowHeight = 40;
  const top = 12;
  const left = 120;
  const chartWidth = 800;
  const width = 960;
  const height = top + TOKEN_KINDS.length * rowHeight + 12;
  const totals = TOKEN_KINDS.map(({ kind }) => items
    .filter((item) => item.kind === kind)
    .reduce((sum, item) => sum + numeric(item.tokens), 0));
  const maxTotal = Math.max(1, ...totals);
  const parts = [`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Startup context token bars">`];

  TOKEN_KINDS.forEach((kindInfo, index) => {
    const y = top + index * rowHeight;
    const centerY = y + 19;
    const kindItems = items
      .filter((item) => item.kind === kindInfo.kind && numeric(item.tokens) > 0)
      .sort((a, b) => b.tokens - a.tokens || String(a.id).localeCompare(String(b.id)));
    const total = totals[index];
    parts.push(`<text class="row-label" x="0" y="${centerY + 4}">${escapeHtml(kindInfo.label)}</text>`);
    if (kindItems.length === 0) {
      parts.push(`<rect x="${left}" y="${y + 6}" width="2" height="20" fill="${kindInfo.color}" opacity="0.3"/>`);
      parts.push(`<text class="empty-label muted" x="${left + 8}" y="${centerY + 4}">0 approximate tokens</text>`);
      return;
    }

    let x = left;
    kindItems.forEach((item, segmentIndex) => {
      const segmentWidth = Math.max(1.5, (numeric(item.tokens) / maxTotal) * chartWidth);
      const opacity = segmentIndex % 3 === 0 ? '0.96' : segmentIndex % 3 === 1 ? '0.74' : '0.54';
      parts.push(`<rect x="${x}" y="${y + 6}" width="${segmentWidth}" height="20" fill="${kindInfo.color}" opacity="${opacity}" stroke="rgba(255,255,255,0.55)" stroke-width="0.5"/>`);
      parts.push(`<text class="token-label" x="${x + 4}" y="${centerY + 4}">${escapeHtml(item.name)} ${escapeHtml(item.tokens)} tok</text>`);
      x += segmentWidth;
    });
    parts.push(`<text class="row-label" x="${left + (total / maxTotal) * chartWidth + 8}" y="${centerY + 4}">${escapeHtml(total)} tok</text>`);
  });

  parts.push('</svg>');
  return parts.join('\n');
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
