import path from 'node:path';
import { NOT_A_FILE, readdirIfPresent, readTextFile } from './util.js';

export async function discoverListings({ configDir, cwd, plugins }) {
  const items = [];
  const skillRoots = [
    { dir: path.join(configDir, 'skills'), source: 'user' },
    { dir: path.join(cwd, '.claude', 'skills'), source: 'project' },
    ...plugins.flatMap((plugin) => plugin.skillsDirs.map((dir) => ({ dir, source: `plugin:${plugin.name}` }))),
  ];
  const agentRoots = [
    { dir: path.join(configDir, 'agents'), source: 'user' },
    { dir: path.join(cwd, '.claude', 'agents'), source: 'project' },
    ...plugins.flatMap((plugin) => plugin.agentsDirs.map((dir) => ({ dir, source: `plugin:${plugin.name}` }))),
  ];

  for (const root of skillRoots) items.push(...await discoverSkills(root.dir, root.source));
  for (const root of agentRoots) items.push(...await discoverAgents(root.dir, root.source));
  return { items };
}

async function discoverSkills(root, source) {
  // A path that is itself a skill directory holds SKILL.md directly.
  const direct = await readTextFile(path.join(root, 'SKILL.md'), { allowNotFile: true });
  if (typeof direct === 'string') {
    return [listingItem({ kind: 'skill', source, fallbackName: path.basename(root), file: path.join(root, 'SKILL.md'), text: direct })];
  }
  const entries = await readdirIfPresent(root);
  if (!entries) return [];
  const items = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const file = path.join(root, entry.name, 'SKILL.md');
    const text = await readTextFile(file, { allowNotFile: true });
    if (text === null || text === NOT_A_FILE) continue;
    items.push(listingItem({
      kind: 'skill',
      source,
      fallbackName: entry.name,
      file,
      text,
    }));
  }
  return items;
}

async function discoverAgents(root, source) {
  if (root.endsWith('.md')) {
    const text = await readTextFile(root, { allowNotFile: true });
    if (typeof text !== 'string') return [];
    return [listingItem({ kind: 'agent', source, fallbackName: path.basename(root, '.md'), file: root, text })];
  }
  const entries = await readdirIfPresent(root);
  if (!entries) return [];
  const items = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.md')) continue;
    const file = path.join(root, entry.name);
    const text = await readTextFile(file, { allowNotFile: true });
    if (text === null || text === NOT_A_FILE) continue;
    items.push(listingItem({
      kind: 'agent',
      source,
      fallbackName: entry.name.replace(/\.md$/u, ''),
      file,
      text,
    }));
  }
  return items;
}

function listingItem({ kind, source, fallbackName, file, text }) {
  const frontmatter = parseFrontmatter(text);
  const name = frontmatter.name || fallbackName;
  const hasDescription = typeof frontmatter.description === 'string' && frontmatter.description.length > 0;
  const contextText = hasDescription ? `${name}: ${frontmatter.description}` : '';
  return {
    kind,
    source,
    name,
    path: file,
    note: hasDescription ? undefined : 'no description',
    bytes: 0,
    tokens: 0,
    _content: contextText,
  };
}

export function parseFrontmatter(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return {};
  const endMatch = normalized.slice(4).match(/^---\s*$|^\.{3}\s*$/mu);
  if (!endMatch || endMatch.index === undefined) return {};
  const body = normalized.slice(4, 4 + endMatch.index);
  const lines = body.split('\n');
  const result = {};

  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*?))?\s*$/u);
    if (!match) continue;
    const [, key, rawValue = ''] = match;
    // Continuation lines: indented or blank, up to the next top-level key.
    let end = index;
    while (end + 1 < lines.length && (/^\s+\S/u.test(lines[end + 1]) || lines[end + 1].trim() === '')) end += 1;
    const continuation = lines.slice(index + 1, end + 1);
    if (key === 'name' || key === 'description') result[key] = scalarValue(rawValue, continuation);
    index = end;
  }
  return result;
}

// The YAML scalar forms frontmatter uses: block literal and folded with chomping indicators,
// plain multi-line, and single or double quoted on one line.
function scalarValue(rawValue, continuation) {
  const block = rawValue.match(/^([|>])([+-]?)\d*(?:\s+#.*)?$/u);
  if (block) {
    const [, style, chomp] = block;
    while (continuation.length > 0 && continuation[continuation.length - 1].trim() === '') continuation.pop();
    const indent = Math.min(...continuation.filter((line) => line.trim()).map((line) => line.match(/^\s*/u)[0].length));
    const body = continuation.map((line) => line.slice(Number.isFinite(indent) ? indent : 0));
    let text;
    if (style === '|') {
      text = body.join('\n');
    } else {
      text = body.reduce((acc, line) => {
        if (line === '') return `${acc}\n`;
        if (acc === '' || acc.endsWith('\n')) return acc + line;
        return `${acc} ${line}`;
      }, '');
    }
    if (text === '') return '';
    return chomp === '-' ? text : `${text}\n`;
  }
  const lines = [rawValue, ...continuation.map((line) => line.trim())].filter((line) => line !== '');
  return unquote(lines.join(' ').trim());
}

function unquote(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}
