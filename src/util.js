import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class MalformedInputError extends Error {
  constructor(file, problem) {
    super(`${file}: ${problem}`);
    this.name = 'MalformedInputError';
    this.file = file;
    this.problem = problem;
    this.exitCode = 2;
  }
}

export function malformed(file, problem) {
  throw new MalformedInputError(file, problem);
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function expandHome(value, home = process.env.HOME || os.homedir()) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

export function resolveHome(value, home = process.env.HOME || os.homedir()) {
  return path.resolve(expandHome(value, home));
}

export function defaultManagedDir(env = process.env, platform = process.platform) {
  if (env.CC_STARTUP_MANAGED_DIR) return path.resolve(env.CC_STARTUP_MANAGED_DIR);
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  return '/etc/claude-code';
}

export function claudeJsonPath(configDir, home = process.env.HOME || os.homedir()) {
  const defaultConfigDir = path.resolve(path.join(home, '.claude'));
  if (path.resolve(configDir) === defaultConfigDir) return path.join(home, '.claude.json');
  return path.join(configDir, '.claude.json');
}

export async function readJsonFile(file) {
  const text = await readTextFile(file);
  if (text === null) return { present: false, data: null };
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    malformed(file, `invalid JSON: ${error.message}`);
  }
  if (!isPlainObject(data)) malformed(file, 'top level is not an object');
  return { present: true, data };
}

export const NOT_A_FILE = Symbol('not a file');

// null when absent. With allowNotFile, a directory (or a path through a file) gives NOT_A_FILE
// instead of the malformed-input exit: used for @imports and listing probes, never for config files.
export async function readTextFile(file, { allowNotFile = false } = {}) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    if (allowNotFile && error && (error.code === 'EISDIR' || error.code === 'ENOTDIR')) return NOT_A_FILE;
    malformed(file, `unreadable: ${error.code || error.message}`);
  }
}

export async function readdirIfPresent(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    malformed(dir, `unreadable: ${error.code || error.message}`);
  }
}

export function roundMs(value) {
  return Math.round(value * 10) / 10;
}

export function utf8Bytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

export function assignStableIds(items) {
  const counts = new Map();
  for (const item of items) {
    const base = `${item.kind}:${item.source}:${item.name}`;
    const seen = counts.get(base) || 0;
    counts.set(base, seen + 1);
    item.id = seen === 0 ? base : `${base}#${seen + 1}`;
  }
}

export function compareIdsAscending(a, b) {
  const left = String(a.id);
  const right = String(b.id);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// Every hook and server process group still running, so an interrupt can take them down with us.
const liveChildren = new Set();

export function trackChild(child) {
  if (!child || !child.pid) return;
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
}

export function installInterruptCleanup() {
  const codes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const [signal, code] of Object.entries(codes)) {
    process.once(signal, () => {
      for (const child of liveChildren) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
          }
        }
      }
      process.exit(code);
    });
  }
}
