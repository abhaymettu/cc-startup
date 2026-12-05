import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { discoverAll } from './discover.js';
import { renderHtml } from './html.js';
import { buildReport, formatCutList, markNotRun } from './report.js';
import { runHooks } from './run-hooks.js';
import { runMcpServers } from './run-mcp.js';
import { applyTokenCounts } from './tokens.js';
import { defaultManagedDir, expandHome, installInterruptCleanup, MalformedInputError, malformed } from './util.js';

const VERSION = '0.1.0';

export async function runCli(argv, io = process) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof MalformedInputError) {
      io.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    io.stdout.write(`${usage()}\n`);
    return 0;
  }

  let outDir = null;
  try {
    const home = process.env.HOME || os.homedir();
    const cwd = path.resolve(expandHome(options.cwd, home));
    const cwdStat = await fs.stat(cwd).catch(() => null);
    if (!cwdStat || !cwdStat.isDirectory()) malformed(cwd, '--cwd is not an existing directory');
    const configDir = path.resolve(expandHome(options.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), home));
    outDir = path.resolve(expandHome(options.out || path.join(cwd, 'cc-startup-report'), home));
    const managedDir = defaultManagedDir(process.env, process.platform);

    const discovery = await discoverAll({ cwd, configDir, managedDir, home });
    if (options.noRun) {
      markNotRun(discovery.items);
    } else {
      const profileStart = performance.now();
      installInterruptCleanup();
      const hookRuns = runHooks(discovery.hooks, {
        cwd,
        timeoutMs: options.timeoutMs,
        profileStart,
      });
      const serverRuns = runMcpServers(discovery.servers, {
        cwd,
        timeoutMs: options.timeoutMs,
        profileStart,
        version: VERSION,
      });
      await Promise.all([hookRuns, serverRuns]);
    }

    applyTokenCounts(discovery.items);
    const report = buildReport({
      version: VERSION,
      cwd,
      configDir,
      sources: discovery.sources,
      items: discovery.items,
      noRun: options.noRun,
      whatIfN: options.whatIf,
    });
    const html = renderHtml(report);
    const json = `${JSON.stringify(report, null, 2)}\n`;

    await fs.mkdir(outDir, { recursive: true });
    const jsonPath = path.join(outDir, 'cc-startup.json');
    const htmlPath = path.join(outDir, 'cc-startup.html');
    await writeReportFile(jsonPath, json);
    await writeReportFile(htmlPath, html);

    if (options.json) {
      io.stdout.write(json);
    } else {
      io.stdout.write(formatCutList(report, htmlPath));
    }
    return 0;
  } catch (error) {
    if (error instanceof MalformedInputError) {
      io.stderr.write(`${error.message}\n`);
      // A report left from an earlier run would read as this run's result.
      if (outDir) {
        for (const name of ['cc-startup.json', 'cc-startup.html']) {
          try {
            await fs.rm(path.join(outDir, name), { force: true });
          } catch (cleanupError) {
            io.stderr.write(`cc-startup: could not remove stale report ${path.join(outDir, name)}: ${cleanupError.code || cleanupError.message}\n`);
          }
        }
      }
      return 2;
    }
    io.stderr.write(`cc-startup: ${error && error.message ? error.message : String(error)}\n`);
    return 1;
  }
}

export function parseArgs(argv) {
  const options = {
    cwd: process.cwd(),
    configDir: null,
    out: null,
    whatIf: 0,
    noRun: false,
    timeoutMs: null,
    json: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) malformed('command line', `unexpected argument ${arg}`);
    const equals = arg.indexOf('=');
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const inlineValue = equals === -1 ? null : arg.slice(equals + 1);

    if (flag === '--no-run' || flag === '--json' || flag === '--help') {
      if (inlineValue !== null) malformed('command line', `${flag} does not take a value`);
      if (flag === '--no-run') options.noRun = true;
      if (flag === '--json') options.json = true;
      if (flag === '--help') options.help = true;
      continue;
    }

    if (!['--cwd', '--config-dir', '--out', '--what-if', '--timeout-ms'].includes(flag)) {
      malformed('command line', `unknown option ${flag}`);
    }
    let value = inlineValue;
    if (value === null) {
      index += 1;
      if (index >= argv.length) malformed('command line', `${flag} needs a value`);
      value = argv[index];
    }
    if (flag === '--cwd') options.cwd = value;
    if (flag === '--config-dir') options.configDir = value;
    if (flag === '--out') options.out = value;
    if (flag === '--what-if') options.whatIf = nonNegativeInteger(value, flag);
    if (flag === '--timeout-ms') options.timeoutMs = positiveNumber(value, flag);
  }
  return options;
}

function nonNegativeInteger(value, flag) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) malformed('command line', `${flag} must be a non-negative integer`);
  return number;
}

function positiveNumber(value, flag) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) malformed('command line', `${flag} must be a positive number`);
  return number;
}

function usage() {
  return 'Usage: npx cc-startup [--cwd DIR] [--config-dir DIR] [--out DIR] [--what-if N] [--no-run] [--timeout-ms MS] [--json]';
}

// Remove whatever sits at a report path first (a symlink included) and create the file exclusively,
// so a planted link can never redirect the write outside --out.
async function writeReportFile(file, text) {
  await fs.rm(file, { force: true });
  await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx' });
}
