import path from 'node:path';
import { NOT_A_FILE, readdirIfPresent, readTextFile } from './util.js';

export async function discoverListings({ configDir, cwd, plugins }) {
  const items = [];
  const skillRoots = [
    { dir: path.join(configDir, 'skills'), source: 'user' },
    { dir: path.join(cwd, '.claude', 'skills'), source: 'project' },
    ...plugins.flatMap((plugin) => plugin.skillsDirs.map((dir) => ({
      dir,
      source: `plugin:${plugin.name}`,
      mayBeSkillDir: Boolean(plugin.singleSkillDirs && plugin.singleSkillDirs.has(dir)),
    }))),
  ];
  const agentRoots = [
    { dir: path.join(configDir, 'agents'), source: 'user' },
    { dir: path.join(cwd, '.claude', 'agents'), source: 'project' },
    ...plugins.flatMap((plugin) => plugin.agentsDirs.map((dir) => ({ dir, source: `plugin:${plugin.name}` }))),
  ];

  for (const root of skillRoots) items.push(...await discoverSkills(root.dir, root.source, Boolean(root.mayBeSkillDir)));
  for (const root of agentRoots) items.push(...await discoverAgents(root.dir, root.source));
  return { items };
}

async function discoverSkills(root, source, mayBeSkillDir) {
  // Only a plugin.json skills path may name a single skill directory holding SKILL.md directly;
  // the user and project roots hold `*/SKILL.md` only, so a stray SKILL.md there is ignored.
  const direct = mayBeSkillDir ? await readTextFile(path.join(root, 'SKILL.md'), { allowNotFile: true }) : null;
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
  // Claude Code names a skill by its directory when `name` is absent, but does not load an agent without one.
  const missingName = kind === 'agent' && !frontmatter.name;
  const note = !hasDescription ? 'no description' : missingName ? 'no name' : undefined;
  const contextText = note ? '' : `${name}: ${frontmatter.description}`;
  return {
    kind,
    source,
    name,
    path: file,
    note,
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
  if (lines[lines.length - 1] === '') lines.pop();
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
// plain multi-line with trailing comments, and single or double quoted.
function scalarValue(rawValue, continuation) {
  const block = rawValue.match(/^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:\s+#.*)?$/u);
  if (block) {
    const [, style, chompA, indentA, indentB, chompB] = block;
    return blockScalar(style, chompA || chompB || '', continuation, Number(indentA || indentB) || null);
  }
  if (rawValue.startsWith('"') || rawValue.startsWith("'")) return quoted(foldQuoted(rawValue, continuation));
  // Plain folding: a break between text lines is a space, each blank line is a newline.
  const lines = [rawValue, ...continuation].map(stripComment);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let out = '';
  let blanks = 0;
  for (const line of lines) {
    if (line === '') {
      blanks += 1;
      continue;
    }
    if (out !== '') out += blanks > 0 ? '\n'.repeat(blanks) : ' ';
    out += line;
    blanks = 0;
  }
  return out;
}

// Flow folding for quoted scalars: a line break between text is a space, each blank line is a
// newline, and in double quotes a line ending in an unescaped backslash joins with nothing.
function foldQuoted(first, continuation) {
  const lines = [first, ...continuation];
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  let out = lines[0].trimEnd();
  let blanks = 0;
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    if (line === '') {
      blanks += 1;
      continue;
    }
    const escapedBreak = first[0] === '"' && /(^|[^\\])(\\\\)*\\$/u.test(out);
    if (escapedBreak) out = out.slice(0, -1);
    else out += blanks > 0 ? '\n'.repeat(blanks) : ' ';
    out += line;
    blanks = 0;
  }
  return out;
}

function stripComment(line) {
  const match = line.match(/(^|\s)#/u);
  return (match ? line.slice(0, match.index) : line).trim();
}

// `explicitIndent` is the header's indentation indicator; keys here are top level, so it is the
// content indent itself.
function blockScalar(style, chomp, continuation, explicitIndent = null) {
  const lines = [...continuation];
  const filled = lines.filter((line) => line.trim());
  // An all-blank block is empty, but keep chomping (`|+`) still keeps its line breaks.
  if (filled.length === 0 && explicitIndent === null) return chomp === '+' ? '\n'.repeat(lines.length) : '';
  const indent = explicitIndent ?? Math.min(...filled.map((line) => line.match(/^\s*/u)[0].length));
  // A whitespace-only line is empty only up to the block indent; spaces past it are content.
  const empty = (line) => line.trim() === '' && line.length <= indent;
  let trailing = 0;
  while (lines.length > 0 && empty(lines[lines.length - 1])) {
    lines.pop();
    trailing += 1;
  }
  if (lines.length === 0) return chomp === '+' ? '\n'.repeat(trailing) : '';
  const body = lines.map((line) => (empty(line) ? '' : line.slice(indent)));
  let text;
  if (style === '|') {
    text = body.join('\n');
  } else {
    // Folding: a single break between two normal lines becomes a space; blank lines and
    // breaks next to more-indented lines are kept.
    text = '';
    let blanks = 0;
    let started = false;
    let prevMore = false;
    for (const line of body) {
      if (line === '') {
        blanks += 1;
        continue;
      }
      const more = /^\s/u.test(line);
      if (!started) text += '\n'.repeat(blanks);
      else if (blanks > 0) text += '\n'.repeat(blanks + (more || prevMore ? 1 : 0));
      else text += more || prevMore ? '\n' : ' ';
      text += line;
      started = true;
      prevMore = more;
      blanks = 0;
    }
  }
  if (chomp === '-') return text;
  if (chomp === '+') return `${text}\n${'\n'.repeat(trailing)}`;
  return `${text}\n`;
}

const ESCAPES = { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', '\\': '\\', '/': '/', ' ': ' ', b: '\b', f: '\f', e: '\x1b', a: '\x07', v: '\v', N: '\u0085', _: '\u00a0' };

function quoted(value) {
  const quote = value[0];
  if (quote === "'") {
    let out = '';
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] !== "'") out += value[i];
      else if (value[i + 1] === "'") {
        out += "'";
        i += 1;
      } else return out;
    }
    return value;
  }
  let out = '';
  for (let i = 1; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '"') return out;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = value[i + 1];
    const hex = { x: 2, u: 4, U: 8 }[next];
    if (hex && /^[0-9a-fA-F]+$/u.test(value.slice(i + 2, i + 2 + hex)) && value.slice(i + 2, i + 2 + hex).length === hex) {
      out += String.fromCodePoint(parseInt(value.slice(i + 2, i + 2 + hex), 16));
      i += 1 + hex;
    } else {
      out += ESCAPES[next] ?? next ?? '';
      i += 1;
    }
  }
  return value;
}
