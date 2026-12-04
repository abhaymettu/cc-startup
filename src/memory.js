import path from 'node:path';
import { NOT_A_FILE, readTextFile } from './util.js';

export async function discoverMemory({ configDir, cwd, managedDir, home }) {
  const items = [];
  const byPath = new Map();
  const contents = new Map();
  const sourceByPath = new Map();
  const canonical = [
    { file: path.join(managedDir, 'CLAUDE.md'), source: 'managed' },
    { file: path.join(configDir, 'CLAUDE.md'), source: 'user' },
    ...projectMemoryCandidates(cwd, home),
  ];

  for (const candidate of canonical) {
    const file = path.resolve(candidate.file);
    if (byPath.has(file)) continue;
    const text = await readTextFile(file);
    if (text === null) continue;
    const item = {
      kind: 'memory',
      source: candidate.source,
      name: memoryName(file, cwd, candidate.source),
      path: file,
      bytes: 0,
      tokens: 0,
      _content: text,
    };
    byPath.set(file, item);
    contents.set(file, text);
    sourceByPath.set(file, candidate.source);
    items.push(item);
  }

  for (const item of [...items]) {
    await scanImports(item.path, contents.get(item.path), 0, new Set([item.path]));
  }

  return { items };

  async function scanImports(importingFile, text, depth, chain) {
    if (depth >= 5 || typeof text !== 'string') return;
    for (const importRef of extractImports(text)) {
      const importedPath = resolveImport(importRef, importingFile, home);
      let item = byPath.get(importedPath);
      let importedText = contents.get(importedPath);
      if (!item) {
        importedText = await readTextFile(importedPath, { allowNotFile: true });
        if (importedText === null || importedText === NOT_A_FILE) {
          item = {
            kind: 'memory',
            source: sourceByPath.get(importingFile) || 'project',
            name: `@${importRef}`,
            path: importedPath,
            importedBy: importingFile,
            skipped: importedText === null ? 'not found' : 'not a file',
            bytes: 0,
            tokens: 0,
          };
          byPath.set(importedPath, item);
          items.push(item);
          continue;
        }
        item = {
          kind: 'memory',
          source: sourceByPath.get(importingFile) || 'project',
          name: `@${importRef}`,
          path: importedPath,
          importedBy: importingFile,
          bytes: 0,
          tokens: 0,
          _content: importedText,
        };
        byPath.set(importedPath, item);
        contents.set(importedPath, importedText);
        sourceByPath.set(importedPath, item.source);
        items.push(item);
      } else if (!item.importedBy) {
        item.importedBy = importingFile;
      }

      if (!chain.has(importedPath)) {
        const nextChain = new Set(chain);
        nextChain.add(importedPath);
        await scanImports(importedPath, importedText, depth + 1, nextChain);
      }
    }
  }
}

function projectMemoryCandidates(cwd, home) {
  const candidates = [];
  const homeParent = path.dirname(path.resolve(home));
  let dir = path.resolve(cwd);
  for (;;) {
    candidates.push(
      { file: path.join(dir, 'CLAUDE.md'), source: 'project' },
      { file: path.join(dir, '.claude', 'CLAUDE.md'), source: 'project' },
      { file: path.join(dir, 'CLAUDE.local.md'), source: 'local' },
    );
    const parent = path.dirname(dir);
    if (parent === dir || parent === homeParent) break;
    dir = parent;
  }
  return candidates;
}

function memoryName(file, cwd, source) {
  if (source === 'managed') return 'managed CLAUDE.md';
  if (source === 'user') return 'user CLAUDE.md';
  const relative = path.relative(cwd, file);
  return relative || path.basename(file);
}


export function extractImports(text) {
  const imports = [];
  const visible = stripCodeSpansAndFences(text);
  const pattern = /(?:^|[\s(])@([^\s)"']+)/gm;
  let match;
  while ((match = pattern.exec(visible)) !== null) {
    const value = match[1].replace(/[.,;:]+$/u, '');
    if (value.length > 0) imports.push(value);
  }
  return imports;
}

function stripCodeSpansAndFences(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fenced = false;
  let fenceMarker = null;
  return lines.map((line) => {
    const fence = line.match(/^\s*(```+|~~~+)/u);
    if (fence) {
      const marker = fence[1][0];
      if (!fenced) {
        fenced = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        fenced = false;
        fenceMarker = null;
      }
      return '';
    }
    if (fenced) return '';
    return line.replace(/`+[^`\n]*`+/gu, '');
  }).join('\n');
}

function resolveImport(importRef, importingFile, home) {
  let value = importRef;
  if (value === '~' || value.startsWith('~/')) {
    value = path.join(home, value.slice(1).replace(/^\//u, ''));
  }
  if (path.isAbsolute(value)) return path.resolve(value);
  return path.resolve(path.dirname(importingFile), value);
}
