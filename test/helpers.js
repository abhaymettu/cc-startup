import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const BIN = path.join(REPO_ROOT, 'bin', 'cc-startup.js');

// Extra allowance for upper timing bounds on a loaded machine: 20 times the median cost of
// spawning `sh -c true`, measured once per test process. On an idle box this is tens of ms;
// lower bounds stay strict. CC_STARTUP_TEST_SLACK_MS overrides it.
// The fixture hook's sentinel cannot see its own `sh` and `perl` start before the start stamp or
// its file writes after the end stamp. On a loaded runner those process starts cost hundreds of
// ms, so C77 allows 20 times their median measured cost (capped like TIMING_SLACK_MS).
export const SENTINEL_OVERHEAD_MS = (() => {
  if (process.env.CC_STARTUP_TEST_SLACK_MS) return Number(process.env.CC_STARTUP_TEST_SLACK_MS);
  const samples = [];
  for (let i = 0; i < 7; i += 1) {
    const start = performance.now();
    spawnSync('/bin/sh', ['-c', "perl -MTime::HiRes=time -e 1; perl -MTime::HiRes=time -e 1"]);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return Math.min(1000, Math.round(20 * samples[3]));
})();

export const TIMING_SLACK_MS = (() => {
  if (process.env.CC_STARTUP_TEST_SLACK_MS) return Number(process.env.CC_STARTUP_TEST_SLACK_MS);
  const samples = [];
  for (let i = 0; i < 7; i += 1) {
    const start = performance.now();
    spawnSync('/bin/sh', ['-c', 'true']);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  // Capped so a gross regression (hooks run one after another) still fails on a loaded box.
  return Math.min(1000, Math.round(20 * samples[3]));
})();

export function fixturePath(name) {
  return path.join(REPO_ROOT, 'test', 'fixtures', ...name.split('/'));
}

export async function copyFixture(name) {
  // realpath: on macOS the temp dir is behind the /var -> /private/var link, and children see the real path.
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccs-fixture-')));
  const destination = path.join(temporary, 'fixture');
  await fs.cp(fixturePath(name), destination, { recursive: true });
  return destination;
}

export async function runCcStartup(fixtureRoot, {
  args = [],
  extraEnv = {},
  timeoutMs = 15000,
  useDefaultCwd = false,
  useEnvConfig = false,
  useDefaultOut = false,
  processCwd = null,
  clearConfigEnv = false,
} = {}) {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccs-run-')));
  const outDir = path.join(temporary, 'out');
  const sentinelDir = path.join(temporary, 'sentinels');
  const projectDir = path.join(fixtureRoot, 'project');
  const configDir = path.join(fixtureRoot, 'config');
  const managedDir = path.join(fixtureRoot, 'managed');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: fixtureRoot,
    CLAUDE_CONFIG_DIR: configDir,
    CC_STARTUP_MANAGED_DIR: managedDir,
    CC_STARTUP_SENTINEL_DIR: sentinelDir,
    LANG: process.env.LANG || 'C.UTF-8',
    ...extraEnv,
  };
  if (clearConfigEnv) delete env.CLAUDE_CONFIG_DIR;

  const cliArgs = [];
  if (!useDefaultCwd) cliArgs.push('--cwd', projectDir);
  if (!useEnvConfig) cliArgs.push('--config-dir', configDir);
  if (!useDefaultOut) cliArgs.push('--out', outDir);
  cliArgs.push(...args);
  const result = await spawnProcess(cliArgs, env, timeoutMs, processCwd || projectDir);

  const jsonPath = path.join(outDir, 'cc-startup.json');
  const htmlPath = path.join(outDir, 'cc-startup.html');
  const reportText = await readIfPresent(jsonPath);
  const html = await readIfPresent(htmlPath);
  return {
    ...result,
    temporary,
    outDir,
    sentinelDir,
    jsonPath,
    htmlPath,
    report: reportText ? JSON.parse(reportText) : null,
    html,
  };
}

async function spawnProcess(args, env, timeoutMs, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cc-startup timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export async function readIfPresent(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function hashTree(root) {
  const entries = {};
  await walk(root, root);
  return entries;

  async function walk(directory, base) {
    const children = await fs.readdir(directory, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const file = path.join(directory, child.name);
      const relative = path.relative(base, file);
      if (child.isDirectory()) {
        await walk(file, base);
      } else if (child.isFile()) {
        const [data, stat] = await Promise.all([fs.readFile(file), fs.stat(file)]);
        entries[relative] = {
          sha256: crypto.createHash('sha256').update(data).digest('hex'),
          mtimeMs: stat.mtimeMs,
        };
      }
    }
  }
}

export async function readSentinel(sentinelDir, name) {
  const file = path.join(sentinelDir, `${name}.json`);
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export async function sentinelNames(sentinelDir) {
  try {
    return (await fs.readdir(sentinelDir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
}

export function findItem(report, kind, name) {
  return report.items.find((item) => item.kind === kind && item.name === name);
}

export function itemNames(report, kind) {
  return report.items.filter((item) => item.kind === kind).map((item) => item.name);
}
