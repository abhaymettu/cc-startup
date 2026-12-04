import { compareIdsAscending, roundMs } from './util.js';

export const KINDS = ['hook', 'mcp', 'memory', 'skill', 'agent'];

export function markNotRun(items) {
  for (const item of items) {
    if ((item.kind !== 'hook' && item.kind !== 'mcp') || item.skipped) continue;
    item.startMs = 'not run';
    item.endMs = 'not run';
    if (item.kind === 'mcp') item.initMs = 'not run';
    delete item.ran;
    delete item.reason;
  }
}

export function buildReport({ version, cwd, configDir, sources, items, noRun, whatIfN }) {
  const totals = computeTotals(items, noRun);
  const cuts = computeCuts(items);
  const report = {
    version,
    tokenizer: '@anthropic-ai/tokenizer@0.0.4',
    approximateTokens: true,
    cwd,
    configDir,
    sources,
    items,
    totals,
    cuts,
  };
  if (whatIfN > 0) report.whatIf = computeWhatIf(items, cuts, whatIfN, noRun);
  return report;
}

export function computeTotals(items, noRun = false) {
  const tokensByKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  const bytesByKind = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
  let tokens = 0;
  let bytes = 0;
  for (const item of items) {
    const itemTokens = numberOrZero(item.tokens);
    const itemBytes = numberOrZero(item.bytes);
    tokens += itemTokens;
    bytes += itemBytes;
    if (Object.hasOwn(tokensByKind, item.kind)) {
      tokensByKind[item.kind] += itemTokens;
      bytesByKind[item.kind] += itemBytes;
    }
  }

  return {
    wallMs: noRun ? 'not run' : maxEnd(items, ['hook', 'mcp']),
    hookMs: noRun ? 'not run' : maxEnd(items, ['hook']),
    mcpMs: noRun ? 'not run' : maxEnd(items, ['mcp']),
    tokens,
    bytes,
    tokensByKind,
    bytesByKind,
  };
}

function maxEnd(items, kinds) {
  let max = 0;
  for (const item of items) {
    if (!kinds.includes(item.kind) || item.ran !== true || typeof item.endMs !== 'number') continue;
    max = Math.max(max, item.endMs);
  }
  return roundMs(max);
}

export function computeCuts(items) {
  const time = items
    .filter((item) => (item.kind === 'hook' || item.kind === 'mcp') && item.ran === true)
    .map((item) => ({ item, ms: roundMs(item.endMs - item.startMs) }))
    .sort((a, b) => b.ms - a.ms || compareIdsAscending(a.item, b.item))
    .map(({ item, ms }) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      source: item.source,
      ms,
    }));

  const token = items
    .filter((item) => numberOrZero(item.tokens) > 0)
    .sort((a, b) => b.tokens - a.tokens || compareIdsAscending(a, b))
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      source: item.source,
      tokens: item.tokens,
    }));

  // A plugin is the unit you can actually switch off: its skills, agents, hooks and servers go together.
  const byPlugin = new Map();
  for (const item of items) {
    if (!String(item.source).startsWith('plugin:') || item.skipped) continue;
    const entry = byPlugin.get(item.source) || { source: item.source, tokens: 0, items: 0, ms: 0 };
    entry.tokens += numberOrZero(item.tokens);
    entry.items += 1;
    if (item.ran === true && typeof item.endMs === 'number') entry.ms = Math.max(entry.ms, roundMs(item.endMs - item.startMs));
    byPlugin.set(item.source, entry);
  }
  const plugin = [...byPlugin.values()]
    .filter((entry) => entry.tokens > 0 || entry.ms > 0)
    .sort((a, b) => b.tokens - a.tokens || b.ms - a.ms || a.source.localeCompare(b.source));

  return { time, token, plugin };
}

export function computeWhatIf(items, cuts, n, noRun = false) {
  const time = cuts.time.slice(0, n).map((cut) => cut.id);
  const token = cuts.token.slice(0, n).map((cut) => cut.id);
  const union = [];
  for (const id of [...time, ...token]) {
    if (!union.includes(id)) union.push(id);
  }
  const remaining = items.filter((item) => !union.includes(item.id));
  return {
    n,
    removed: { time, token, union },
    totals: computeTotals(remaining, noRun),
  };
}

export function whatIfItems(items, report) {
  if (!report.whatIf) return items;
  const removed = new Set(report.whatIf.removed.union);
  return items.filter((item) => !removed.has(item.id));
}

export function formatCutList(report, htmlPath) {
  const wall = typeof report.totals.wallMs === 'number' ? `${report.totals.wallMs} ms` : 'not run';
  const lines = [
    `cc-startup: wall ${wall}, ${report.totals.tokens} approximate tokens`,
    'Time cuts (ms):',
    ...cutLines(report.cuts.time, (cut) => String(cut.ms)),
    'Token cuts (approximate tokens):',
    ...cutLines(report.cuts.token, (cut) => String(cut.tokens)),
    'Plugin cuts (approximate tokens, longest hook or server ms):',
    ...pluginLines(report.cuts.plugin || []),
    ...failedLines(report.items || []),
    ...noteLines(report.items || []),
    `HTML: ${htmlPath}`,
  ];
  return `${lines.join('\n')}\n`;
}

function cutLines(cuts, value) {
  if (cuts.length === 0) return ['  none'];
  return cuts.slice(0, 10).map((cut, index) => (
    `${index + 1}. ${value(cut)}  ${cut.kind}  ${cut.name}  ${cut.source}`
  ));
}

function noteLines(items) {
  const noted = items.filter((item) => item.ran === true && item.note);
  if (noted.length === 0) return [];
  return ['Notes:', ...noted.map((item) => `  ${item.kind}  ${item.name}  ${item.source}  ${item.note}`)];
}

function failedLines(items) {
  const failed = items.filter((item) => item.ran === false);
  if (failed.length === 0) return [];
  return ['Failed (not in the rankings):', ...failed.map((item) => `  ${item.kind}  ${item.name}  ${item.source}  ${item.reason}`)];
}

function pluginLines(entries) {
  if (entries.length === 0) return ['  none'];
  return entries.slice(0, 10).map((entry, index) => (
    `${index + 1}. ${entry.tokens}  ${entry.source.slice('plugin:'.length)}  ${entry.items} items${entry.ms ? `  ${entry.ms} ms` : ''}`
  ));
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
