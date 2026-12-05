import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { renderHtml } from '../src/html.js';
import { formatCutList } from '../src/report.js';
import { countTokens } from '@anthropic-ai/tokenizer';
import { countTokens as reusedCountTokens } from '../src/tokens.js';
import { extractSessionHooks, hookLabel } from '../src/settings.js';
import { extractImports } from '../src/memory.js';
import { runHooks } from '../src/run-hooks.js';
import { runMcpServers } from '../src/run-mcp.js';
import { claudeJsonPath, defaultManagedDir } from '../src/util.js';
import {
  copyFixture,
  findItem,
  fixturePath,
  hashTree,
  itemNames,
  readSentinel,
  runCcStartup,
  sentinelNames,
  SENTINEL_OVERHEAD_MS,
  TIMING_SLACK_MS,
} from './helpers.js';

const basicFixture = fixturePath('basic');
const projectDir = path.join(basicFixture, 'project');
let basicRun;
let hashesBefore;
let hashesAfter;

before(async () => {
  hashesBefore = await hashTree(basicFixture);
  basicRun = await runCcStartup(basicFixture, { args: ['--what-if', '2'] });
  hashesAfter = await hashTree(basicFixture);
  assert.equal(basicRun.code, 0, basicRun.stderr);
  assert.ok(basicRun.report, 'basic fixture did not write a JSON report');
});

test('C1 C2 C4 C7 C111 S1 command line writes reports and prints ranked cut list', () => {
  assert.match(basicRun.stdout, /^cc-startup: wall \d+(?:\.\d)? ms, \d+ approximate tokens\n/u);
  assert.match(basicRun.stdout, /\nTime cuts \(ms\):\n/u);
  assert.match(basicRun.stdout, /\nPlugin cuts \(approximate tokens, longest hook or server ms\):\n/u);
  assert.match(basicRun.stdout, /\n1\. \d+(?:\.\d)?  hook  slow hook  project\n/u);
  assert.match(basicRun.stdout, /\nToken cuts \(approximate tokens\):\n/u);
  assert.match(basicRun.stdout, /\n1\. 110  mcp  fixture-tools  project\n/u);
  assert.ok(basicRun.stdout.includes(`HTML: ${basicRun.htmlPath}`));
  assert.ok(basicRun.html.includes('<!doctype html>'));
  assert.equal(path.basename(basicRun.jsonPath), 'cc-startup.json');
  assert.equal(path.basename(basicRun.htmlPath), 'cc-startup.html');
});

test('C5 C6 C7 C107 S1 defaults use process cwd CLAUDE_CONFIG_DIR and the cwd report directory', async () => {
  // C107: npx runs the package bin, which must be a node script, from the project directory.
  const packageJson = JSON.parse(await fs.readFile('package.json', 'utf8'));
  assert.match(await fs.readFile(packageJson.bin['cc-startup'], 'utf8'), /^#!\/usr\/bin\/env node\n/u);
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  const run = await runCcStartup(copy, {
    args: ['--no-run'],
    useDefaultCwd: true,
    useEnvConfig: true,
    useDefaultOut: true,
  });
  assert.equal(run.code, 0, run.stderr);
  const defaultJson = path.join(copy, 'project', 'cc-startup-report', 'cc-startup.json');
  const defaultHtml = path.join(copy, 'project', 'cc-startup-report', 'cc-startup.html');
  assert.ok(await fs.readFile(defaultJson, 'utf8'));
  assert.ok((await fs.readFile(defaultHtml, 'utf8')).includes('<!doctype html>'));
  assert.ok(run.stdout.includes(`HTML: ${defaultHtml}`));
});

test('C9 C11 C50 S1 --json prints the report instead of the cut list', async () => {
  const run = await runCcStartup(basicFixture, { args: ['--no-run', '--json'] });
  assert.equal(run.code, 0, run.stderr);
  const printed = JSON.parse(run.stdout);
  assert.equal(printed.version, '0.1.0');
  assert.equal(printed.totals.tokens, run.report.totals.tokens);
  assert.equal(printed.totals.wallMs, 'not run');
  assert.ok(!run.stdout.includes('Time cuts'));
});

test('C12 S1 malformed command line options exit 2 without a report', async () => {
  const run = await runCcStartup(basicFixture, { args: ['--not-an-option'] });
  assert.equal(run.code, 2);
  assert.match(run.stderr, /command line: unknown option --not-an-option/u);
  assert.equal(run.report, null);
  assert.equal(run.html, null);
});

test('C14 C17 C18 S2 discovery merges SessionStart hooks and filters matchers', () => {
  const names = itemNames(basicRun.report, 'hook');
  for (const name of ['fast hook', 'mid hook', 'slow hook', 'missing command', 'unsupported prompt hook']) {
    assert.ok(names.includes(name), `missing hook ${name}`);
  }
  assert.ok(!names.includes('filtered hook'));
  assert.equal(findItem(basicRun.report, 'hook', 'fast hook').source, 'managed');
  assert.equal(findItem(basicRun.report, 'hook', 'mid hook').source, 'user');
  assert.equal(findItem(basicRun.report, 'hook', 'slow hook').source, 'project');
  assert.equal(findItem(basicRun.report, 'hook', 'unsupported prompt hook').skipped, 'unsupported type');
});

test('C23 C24 C26 C27 S2 discovery gates shadows and classifies MCP scopes', () => {
  const items = basicRun.report.items.filter((item) => item.kind === 'mcp');
  const fixtureTools = items.filter((item) => item.name === 'fixture-tools');
  assert.equal(fixtureTools.length, 1);
  assert.equal(fixtureTools[0].source, 'project');
  assert.equal(fixtureTools[0].ran, true);

  const shadowed = items.filter((item) => item.name === 'shadowed-remote');
  assert.equal(shadowed.length, 2);
  assert.ok(shadowed.some((item) => item.source === 'user' && item.skipped === 'shadowed'));
  assert.ok(shadowed.some((item) => item.source === 'project' && item.skipped === 'not measured: remote'));
  assert.equal(findItem(basicRun.report, 'mcp', 'user-remote').skipped, 'not measured: remote');
  const names = items.map((item) => item.name);
  assert.ok(!names.includes('disabled-server'));
  assert.ok(!names.includes('dropped-server'));
});

test('C23 C25 S2 user project MCP scope participates in precedence', async () => {
  const copy = await copyFixture('basic');
  const userFile = path.join(copy, 'config', '.claude.json');
  const data = JSON.parse(await fs.readFile(userFile, 'utf8'));
  data.projects = {
    [path.join(copy, 'project')]: {
      mcpServers: {
        'fixture-tools': { type: 'http', url: 'http://127.0.0.1:9/shadowed' },
        'project-user-remote': { type: 'sse', url: 'http://127.0.0.1:9/remote' },
      },
    },
  };
  await fs.writeFile(userFile, `${JSON.stringify(data, null, 2)}\n`);
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const fixtureTools = run.report.items.filter((item) => item.kind === 'mcp' && item.name === 'fixture-tools');
  assert.equal(fixtureTools.length, 2);
  assert.ok(fixtureTools.some((item) => item.source === 'local' && item.skipped === 'not measured: remote'));
  assert.ok(fixtureTools.some((item) => item.source === 'project' && item.skipped === 'shadowed'));
  assert.equal(findItem(run.report, 'mcp', 'project-user-remote').source, 'local');
  assert.equal(findItem(run.report, 'mcp', 'project-user-remote').skipped, 'not measured: remote');
});

test('C29 S2 project memory discovery walks to HOME but not past its parent', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  await fs.writeFile(path.join(copy, 'CLAUDE.md'), 'home ancestor memory\n');
  await fs.writeFile(path.join(path.dirname(copy), 'CLAUDE.md'), 'outside home parent memory\n');
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const memoryPaths = run.report.items.filter((item) => item.kind === 'memory').map((item) => item.path || '');
  assert.ok(memoryPaths.includes(path.join(copy, 'CLAUDE.md')));
  assert.ok(!memoryPaths.includes(path.join(path.dirname(copy), 'CLAUDE.md')));
});

test('C30 S2 discovery counts memory imports once and ignores code spans', () => {
  const memory = basicRun.report.items.filter((item) => item.kind === 'memory');
  const byPath = (suffix) => memory.filter((item) => item.path && item.path.endsWith(suffix));
  assert.equal(byPath('managed/CLAUDE.md').length, 1);
  assert.equal(byPath('config/CLAUDE.md').length, 1);
  assert.equal(byPath('project/CLAUDE.md').length, 1);
  assert.equal(byPath('project/.claude/CLAUDE.md').length, 1);
  assert.equal(byPath('project/CLAUDE.local.md').length, 1);
  assert.equal(byPath('project/imports/shared.md').length, 1);
  assert.equal(byPath('project/imports/nested.md').length, 1);
  assert.equal(byPath('project/imports/ignored-inline.md').length, 0);
  assert.equal(byPath('project/imports/ignored-fenced.md').length, 0);
  const shared = byPath('project/imports/shared.md')[0];
  assert.equal(shared.importedBy, path.join(projectDir, 'CLAUDE.md'));
  const nested = byPath('project/imports/nested.md')[0];
  assert.equal(nested.importedBy, path.join(projectDir, 'imports', 'shared.md'));
});

test('C30 S2 memory imports stop at depth five', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  const chain = ['one', 'two', 'three', 'four', 'five', 'six'];
  await fs.writeFile(path.join(copy, 'project', 'CLAUDE.md'), 'root\n\n@one.md\n');
  for (let index = 0; index < chain.length; index += 1) {
    const name = chain[index];
    const next = chain[index + 1];
    await fs.writeFile(
      path.join(copy, 'project', `${name}.md`),
      next ? `${name}\n\n@${next}.md\n` : `${name}\n`,
    );
  }
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const paths = run.report.items.filter((item) => item.kind === 'memory').map((item) => item.path || '');
  assert.ok(paths.some((file) => file.endsWith('five.md')));
  assert.ok(!paths.some((file) => file.endsWith('six.md')));
});

test('C31 C32 C33 S2 discovery counts only skill and agent frontmatter descriptions', () => {
  const userSkill = findItem(basicRun.report, 'skill', 'user-skill');
  const projectSkill = findItem(basicRun.report, 'skill', 'project-skill');
  const userAgent = findItem(basicRun.report, 'agent', 'user-agent');
  const projectAgent = findItem(basicRun.report, 'agent', 'project-agent');
  assert.equal(userSkill.tokens, 8);
  assert.equal(projectSkill.tokens, 8);
  assert.equal(userAgent.tokens, 8);
  assert.equal(projectAgent.tokens, 8);
  assert.equal(findItem(basicRun.report, 'skill', 'no-description-skill').note, 'no description');
  assert.equal(findItem(basicRun.report, 'skill', 'no-description-skill').tokens, 0);
  assert.equal(findItem(basicRun.report, 'agent', 'no-description').note, 'no description');
});

test('C20 C21 C22 C85 S2 enabled plugins contribute hooks MCP servers skills and agents', async () => {
  const run = await runCcStartup(fixturePath('plugin'));
  assert.equal(run.code, 0, run.stderr);
  const hook = findItem(run.report, 'hook', 'plugin hook');
  assert.equal(hook.source, 'plugin:fixture-plugin');
  assert.equal(hook.ran, true);
  assert.equal(hook.tokens, countTokens('plugin hook context\n'));
  assert.equal(findItem(run.report, 'skill', 'plugin-skill').source, 'plugin:fixture-plugin');
  assert.equal(findItem(run.report, 'agent', 'plugin-agent').source, 'plugin:fixture-plugin');
  assert.equal(findItem(run.report, 'mcp', 'plugin-remote').skipped, 'not measured: remote');
  assert.ok(run.report.sources.some((source) => (
    source.kind === 'plugin' && source.name === 'missing-plugin' && source.skipped === 'not installed'
  )));
  const pluginItems = run.report.items.filter((item) => item.source === 'plugin:fixture-plugin' && !item.skipped);
  const rollup = run.report.cuts.plugin.find((entry) => entry.source === 'plugin:fixture-plugin');
  assert.ok(pluginItems.length >= 3, 'vacuous-truth guard: the plugin contributed items');
  assert.equal(rollup.items, pluginItems.length);
  assert.equal(rollup.tokens, pluginItems.reduce((sum, item) => sum + item.tokens, 0));
  assert.equal(rollup.ms, Math.round((hook.endMs - hook.startMs) * 10) / 10);
  assert.match(run.stdout, /Plugin cuts/u);
});

test('C34 C35 C36 C37 S3 hooks receive startup stdin project cwd and parallel starts', async () => {
  for (const name of ['fast', 'mid', 'slow']) {
    const sentinel = await readSentinel(basicRun.sentinelDir, name);
    const input = JSON.parse(await fs.readFile(path.join(basicRun.sentinelDir, `${name}.input`), 'utf8'));
    assert.equal(input.hook_event_name, 'SessionStart');
    assert.equal(input.source, 'startup');
    assert.equal(input.cwd, projectDir);
    assert.equal(input.transcript_path, '');
    assert.match(input.session_id, /^cc-startup-\d+$/u);
    const sentinelProjectDir = await fs.readFile(path.join(basicRun.sentinelDir, `${name}.projectdir`), 'utf8');
    assert.equal(sentinelProjectDir, projectDir);
    const item = findItem(basicRun.report, 'hook', `${name} hook`);
    assert.equal(typeof item.startMs, 'number');
    assert.equal(typeof item.endMs, 'number');
    assert.equal(typeof item.exitCode, 'number');
    assert.equal(typeof item.stdoutBytes, 'number');
    assert.equal(typeof item.stderrBytes, 'number');
    assert.equal(item.timedOut, false);
  }
  const runnable = basicRun.report.items.filter((item) => item.kind === 'hook' && item.ran === true);
  const starts = runnable.map((item) => item.startMs);
  assert.ok(Math.max(...starts) - Math.min(...starts) < 150 + TIMING_SLACK_MS, `hook starts were not parallel: ${starts} (slack ${TIMING_SLACK_MS})`);
});

test('C38 C39 C47 C48 S3 hook and server runtime failures stay visible and unranked', async () => {
  const missing = findItem(basicRun.report, 'hook', 'missing command');
  assert.equal(missing.ran, false);
  assert.equal(missing.reason, 'exit 127: command not found');
  assert.equal(typeof missing.startMs, 'number');
  assert.equal(typeof missing.endMs, 'number');
  assert.ok(!(await sentinelNames(basicRun.sentinelDir)).includes('missing.json'));

  const failingServer = findItem(basicRun.report, 'mcp', 'failing-server');
  assert.equal(failingServer.ran, false);
  assert.equal(failingServer.reason, 'exit before initialize result');
  assert.match(failingServer.stderrTail, /fixture server failure/u);
  assert.ok(failingServer.stderrTail.length <= 500);
  const ranked = new Set(basicRun.report.cuts.time.map((cut) => cut.name));
  assert.ok(!ranked.has('missing command'));
  assert.ok(!ranked.has('failing-server'));
});

test('C40 S3 nonzero hook exit still counts as a measured run', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), `${JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{ type: 'command', name: 'exit one hook', command: "printf 'nonzero stdout context\\n'; exit 1" }],
      }],
    },
  }, null, 2)}\n`);
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hook = findItem(run.report, 'hook', 'exit one hook');
  assert.equal(hook.ran, true);
  assert.equal(hook.exitCode, 1);
  assert.ok(hook.stdoutBytes > 0, 'the fixture printed stdout before exiting nonzero');
  assert.equal(hook.tokens, 0);
});

test('C10 S3 hook timeout is reported without dropping the item', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), `${JSON.stringify({
    hooks: {
      SessionStart: [{
        hooks: [{ type: 'command', name: 'timeout hook', command: 'sleep 2', timeout: 0.1 }],
      }],
    },
  }, null, 2)}\n`);
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hook = findItem(run.report, 'hook', 'timeout hook');
  assert.equal(hook.ran, false);
  assert.equal(hook.reason, 'timeout');
  assert.equal(hook.timedOut, true);
  assert.ok(hook.endMs - hook.startMs < 1000);
});

test('C10 S3 server timeout uses the per-server timeout', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), `${JSON.stringify({
    enableAllProjectMcpServers: true,
  }, null, 2)}\n`);
  await fs.writeFile(path.join(copy, 'project', '.mcp.json'), `${JSON.stringify({
    mcpServers: {
      silent: { command: 'node', args: ['-e', 'setTimeout(() => {}, 2000)'] },
    },
  }, null, 2)}\n`);
  const run = await runCcStartup(copy, { args: ['--timeout-ms', '150'] });
  assert.equal(run.code, 0, run.stderr);
  const server = findItem(run.report, 'mcp', 'silent');
  assert.equal(server.ran, false);
  assert.equal(server.reason, 'timeout');
  assert.ok(server.endMs - server.startMs < 1000);
});

test('C42 C43 C44 C45 C49 S3 stdio MCP initialize pagination and schema collection are measured', () => {
  const server = findItem(basicRun.report, 'mcp', 'fixture-tools');
  assert.equal(server.ran, true);
  assert.equal(server.tools, 3);
  assert.deepEqual(server.toolNames, ['fixture_lookup', 'fixture_write', 'fixture_status']);
  assert.ok(server.initMs >= server.startMs);
  assert.ok(server.endMs > server.initMs);
  assert.ok(server.endMs - server.startMs >= 400);
  assert.equal(server.tokens, 110);
  assert.equal(server.bytes, 456);
});

test('C51 C52 C77 S4 token counts use countTokens and UTF-8 bytes of exact context strings', async () => {
  const checks = [
    ['managed/CLAUDE.md', 'memory:managed:managed CLAUDE.md'],
    ['config/CLAUDE.md', 'memory:user:user CLAUDE.md'],
    ['project/CLAUDE.md', 'memory:project:CLAUDE.md'],
    ['project/.claude/CLAUDE.md', 'memory:project:.claude/CLAUDE.md'],
    ['project/CLAUDE.local.md', 'memory:local:CLAUDE.local.md'],
    ['project/imports/shared.md', 'memory:project:@imports/shared.md'],
    ['project/imports/nested.md', 'memory:project:@nested.md'],
  ];
  for (const [relative, id] of checks) {
    const text = await fs.readFile(path.join(basicFixture, relative), 'utf8');
    const item = basicRun.report.items.find((entry) => entry.id === id);
    assert.equal(item.tokens, countTokens(text), id);
    assert.equal(item.bytes, Buffer.byteLength(text), id);
  }
  for (const [id, text] of [
    ['skill:user:user-skill', 'user-skill: User skill description.'],
    ['skill:project:project-skill', 'project-skill: Project skill description.'],
    ['agent:user:user-agent', 'user-agent: User agent description.'],
    ['agent:project:project-agent', 'project-agent: Project agent description.'],
    ['hook:managed:fast hook', 'fast hook context\n'],
    ['hook:user:mid hook', 'mid hook context'],
    ['hook:project:slow hook', 'slow hook context\n'],
  ]) {
    const item = basicRun.report.items.find((entry) => entry.id === id);
    assert.equal(item.tokens, countTokens(text), id);
    assert.equal(item.bytes, Buffer.byteLength(text), id);
  }
});

test('C13 C15 C53 C54 C55 C56 C57 C58 S5 report shape totals and tie-broken cut rankings are consistent', () => {
  const report = basicRun.report;
  assert.equal(report.version, '0.1.0');
  assert.equal(report.tokenizer, '@anthropic-ai/tokenizer@0.0.4');
  assert.equal(report.approximateTokens, true);
  assert.equal(report.cwd, projectDir);
  assert.equal(report.configDir, path.join(basicFixture, 'config'));
  for (const key of ['sources', 'items', 'totals', 'cuts']) assert.ok(Object.hasOwn(report, key), key);
  for (const source of report.sources.filter((entry) => entry.kind === 'settings')) {
    assert.equal(source.present, true, source.path);
  }
  for (const item of report.items) {
    assert.ok(item.id.startsWith(`${item.kind}:${item.source}:`), item.id);
    assert.equal(typeof item.name, 'string');
    assert.equal(typeof item.bytes, 'number');
    assert.equal(typeof item.tokens, 'number');
    assert.equal(Object.hasOwn(item, 'env'), false, item.id);
    assert.equal(Object.hasOwn(item, 'args'), false, item.id);
  }
  const expectedTokens = report.items.reduce((sum, item) => sum + item.tokens, 0);
  const expectedBytes = report.items.reduce((sum, item) => sum + item.bytes, 0);
  assert.equal(report.totals.tokens, expectedTokens);
  assert.equal(report.totals.bytes, expectedBytes);
  for (const kind of ['hook', 'mcp', 'memory', 'skill', 'agent']) {
    assert.equal(
      report.totals.tokensByKind[kind],
      report.items.filter((item) => item.kind === kind).reduce((sum, item) => sum + item.tokens, 0),
    );
  }
  assert.equal(report.totals.wallMs, maxEnd(report.items, ['hook', 'mcp']));
  assert.equal(report.totals.hookMs, maxEnd(report.items, ['hook']));
  assert.equal(report.totals.mcpMs, maxEnd(report.items, ['mcp']));
  assertDescendingWithIdTies(report.cuts.time, 'ms');
  assertDescendingWithIdTies(report.cuts.token, 'tokens');
});

test('C60 C61 S6 malformed settings JSON exits 2 names the file and writes no report', async () => {
  await assertFixtureFails('malformed/bad-json', 'settings.json', 'invalid JSON');
});

test('C62 S6 malformed hooks shape exits 2 names the file and writes no report', async () => {
  await assertFixtureFails('malformed/bad-hooks', 'settings.json', 'hooks is not an object');
});

test('C63 S6 malformed MCP configuration exits 2 names the file and writes no report', async () => {
  await assertFixtureFails('malformed/bad-mcp', '.mcp.json', 'mcpServers is not an object');
});

test('C63 S6 unset server environment variable exits 2 names the server and writes no report', async () => {
  await assertFixtureFails('malformed/missing-env', '.mcp.json', 'needs-env');
});

test('C62 S6 invalid SessionStart matcher exits 2 names the file and writes no report', async () => {
  await assertFixtureFails('malformed/bad-regex', 'settings.json', 'matcher is not a valid regex');
});

test('C61 S6 malformed input variants fail closed across JSON file kinds', async () => {
  const cases = [
    [
      'malformed/bad-hooks',
      'settings.json',
      'top level is not an object',
      async (root) => fs.writeFile(path.join(root, 'config', 'settings.json'), '[]\n'),
    ],
    [
      'malformed/bad-hooks',
      '.claude.json',
      'invalid JSON',
      async (root) => fs.writeFile(path.join(root, 'config', '.claude.json'), '{\n'),
    ],
    [
      'malformed/bad-hooks',
      '.claude.json',
      'top level is not an object',
      async (root) => fs.writeFile(path.join(root, 'config', '.claude.json'), '[]\n'),
    ],
    [
      'malformed/bad-mcp',
      '.mcp.json',
      'invalid JSON',
      async (root) => fs.writeFile(path.join(root, 'project', '.mcp.json'), '{\n'),
    ],
    [
      'malformed/bad-hooks',
      'installed_plugins.json',
      'invalid JSON',
      async (root) => {
        await fs.mkdir(path.join(root, 'config', 'plugins'), { recursive: true });
        await fs.writeFile(path.join(root, 'config', 'plugins', 'installed_plugins.json'), '{\n');
      },
    ],
    [
      'plugin',
      'hooks.json',
      'invalid JSON',
      async (root) => fs.writeFile(
        path.join(root, 'config', 'plugins', 'fixture-plugin', 'hooks', 'hooks.json'),
        '{\n',
      ),
    ],
  ];
  for (const [fixture, fileNeedle, problemNeedle, mutate] of cases) {
    const copy = await copyFixture(fixture);
    if (fixture.startsWith('malformed/')) {
      await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
    }
    await mutate(copy);
    await assertRunFails(copy, fileNeedle, problemNeedle);
  }
});

test('C62 S6 malformed hook entry shapes fail closed', async () => {
  const cases = [
    [{ hooks: { SessionStart: {} } }, 'hooks.SessionStart is not an array'],
    [{ hooks: { SessionStart: [{ hooks: {} }] } }, 'hooks is not an array'],
    [{ hooks: { SessionStart: [{ hooks: [{ type: 'command' }] }] } }, 'no string command'],
  ];
  for (const [settings, problem] of cases) {
    const copy = await copyFixture('malformed/bad-hooks');
    await fs.writeFile(path.join(copy, 'config', 'settings.json'), `${JSON.stringify(settings)}\n`);
    await assertRunFails(copy, 'settings.json', problem);
  }
});

test('C63 S6 stdio server without a string command fails closed', async () => {
  const copy = await copyFixture('malformed/bad-mcp');
  await fs.writeFile(path.join(copy, 'project', '.mcp.json'), `${JSON.stringify({
    mcpServers: { bad: {} },
  })}\n`);
  await assertRunFails(copy, '.mcp.json', 'stdio server "bad" has no string command');
});

test('C64 S6 unreadable settings file exits 2', async (t) => {
  if (process.geteuid && process.geteuid() === 0) {
    t.skip('root can read chmod zero files');
    return;
  }
  const copy = await copyFixture('malformed/bad-hooks');
  const settings = path.join(copy, 'config', 'settings.json');
  await fs.writeFile(settings, '{}\n');
  await fs.chmod(settings, 0);
  await assertRunFails(copy, 'settings.json', 'unreadable');
});

test('C65 C68 C69 S7 flame chart has labels colors hatching escaping and light dark CSS', () => {
  const html = basicRun.html;
  for (const color of ['#E69F00', '#56B4E9', '#009E73', '#CC79A7', '#0072B2', '#D55E00']) {
    assert.ok(html.includes(color), color);
  }
  for (const text of [
    'fast hook',
    'slow hook',
    'fixture-tools',
    'exit 127: command not found',
    'mcp schema',
    'hook output',
    'prefers-color-scheme',
    'Token counts are approximate',
    '@anthropic-ai/tokenizer@0.0.4',
    'Before',
    'After top 2 cuts',
  ]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!/https?:\/\//u.test(html), 'HTML must not reference the network');
  assert.match(html, /class="bar hatch"[^>]*><\/span><\/span><span class="value">[^<]*<span class="why">exit 127: command not found/u, 'a failed hook is hatched and its reason is text');

  const escaped = renderHtml({
    version: '0.1.0',
    tokenizer: '@anthropic-ai/tokenizer@0.0.4',
    cwd: '/tmp/<cwd>',
    items: [{
      id: 'hook:user:<script>alert(1)</script>',
      kind: 'hook',
      source: 'user',
      name: '<script>alert(1)</script>',
      ran: true,
      startMs: 0,
      endMs: 1,
      bytes: 0,
      tokens: 1,
    }],
    totals: { wallMs: 1, tokens: 1 },
  });
  assert.ok(!escaped.includes('<script>alert(1)</script>'));
  assert.ok(escaped.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(escaped.includes('/tmp/&lt;cwd&gt;'));
});

test('C3 C80 C90 S8 profiler leaves every fixture file unchanged', () => {
  assert.deepEqual(hashesAfter, hashesBefore);
});

test('C70 C71 C72 C73 C108 C113 S9 package metadata matches the distribution contract', async () => {
  assert.match(await fs.readFile('LICENSE', 'utf8'), /^MIT License\n/u);
  assert.match(await fs.readFile('README.md', 'utf8'), /MIT\.?\s*$/u);
  const packageJson = JSON.parse(await fs.readFile('package.json', 'utf8'));
  const lock = JSON.parse(await fs.readFile('package-lock.json', 'utf8'));
  assert.equal(packageJson.name, 'cc-startup');
  assert.equal(packageJson.version, '0.1.0');
  assert.equal(packageJson.type, 'module');
  assert.equal(packageJson.bin['cc-startup'], 'bin/cc-startup.js');
  assert.equal(packageJson.engines.node, '>=18');
  assert.equal(packageJson.license, 'MIT');
  assert.equal(packageJson.scripts.test, 'node --test test/*.test.js');
  assert.deepEqual(packageJson.files, ['bin', 'src']);
  assert.deepEqual(Object.keys(packageJson.dependencies), ['@anthropic-ai/tokenizer']);
  assert.equal(packageJson.dependencies['@anthropic-ai/tokenizer'], '0.0.4');
  assert.equal(lock.packages['node_modules/@anthropic-ai/tokenizer'].version, '0.0.4');
  const workflow = await fs.readFile('.github/workflows/ci.yml', 'utf8');
  assert.match(workflow, /ubuntu-latest/u);
  assert.match(workflow, /macos-latest/u);
  assert.match(workflow, /node: \[18, 22\]/u);
  assert.match(workflow, /npm ci && npm test/u);
  assert.match(workflow, /permissions:\n  contents: read/u);
});

test('C75 S10 timing order ranks measured durations within stated windows', () => {
  const expected = [
    ['slow hook', 2000],
    ['fixture-tools', 1200],
    ['mid hook', 600],
    ['fast hook', 100],
  ];
  const window = 400 + TIMING_SLACK_MS;
  const times = basicRun.report.cuts.time.map((cut) => cut.ms);
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'time cuts are not ranked by their own measured ms');
  const byName = new Map(basicRun.report.cuts.time.map((cut) => [cut.name, cut]));
  for (const [name, sleep] of expected) {
    const cut = byName.get(name);
    assert.ok(cut, `${name} missing from the time cuts`);
    assert.ok(cut.ms >= sleep, `${name} was faster than its sleep`);
    assert.ok(cut.ms <= sleep + window, `${name} exceeded the stated timing window: ${cut.ms} (slack ${TIMING_SLACK_MS})`);
  }
  // Order is asserted for every pair whose windows cannot overlap. Gaps are 500 ms or more, so on
  // an idle machine (slack under 100 ms) that is all six pairs and the ranking is exact.
  let pairs = 0;
  for (let i = 0; i < expected.length; i += 1) {
    for (let j = i + 1; j < expected.length; j += 1) {
      if (expected[i][1] - expected[j][1] <= window) continue;
      pairs += 1;
      assert.ok(byName.get(expected[i][0]).ms > byName.get(expected[j][0]).ms, `${expected[i][0]} ranked below ${expected[j][0]}`);
    }
  }
  if (TIMING_SLACK_MS < 100) {
    assert.equal(pairs, 6, 'vacuous-truth guard: every pair is order-checked on an idle machine');
    assert.deepEqual(basicRun.report.cuts.time.slice(0, 4).map((cut) => cut.name), expected.map(([name]) => name));
  }
});

test('C76 S10 vacuous-truth guard cross-checks sentinels and missing command', async () => {
  const expected = new Map([
    ['fast hook', 'fast'],
    ['mid hook', 'mid'],
    ['slow hook', 'slow'],
  ]);
  const ranHooks = basicRun.report.items.filter((item) => item.kind === 'hook' && item.ran === true);
  assert.ok(ranHooks.length >= 3, 'vacuous-truth floor: fewer than 3 hooks ran');
  const sentinels = await sentinelNames(basicRun.sentinelDir);
  assert.deepEqual(sentinels, ['fast.json', 'mid.json', 'slow.json']);
  for (const hook of ranHooks) {
    const sentinelName = expected.get(hook.name);
    assert.ok(sentinelName, `unexpected ran hook ${hook.name}`);
    assert.ok(sentinels.includes(`${sentinelName}.json`), `missing sentinel for ${hook.name}`);
  }
  for (const sentinel of sentinels) {
    const hookName = [...expected.entries()].find(([, file]) => `${file}.json` === sentinel)?.[0];
    assert.ok(hookName, `sentinel ${sentinel} does not belong to a ran hook`);
    assert.ok(ranHooks.some((hook) => hook.name === hookName));
  }
  assert.equal(findItem(basicRun.report, 'hook', 'missing command').ran, false);
  assert.ok(!sentinels.includes('missing.json'));
});

test('C77 S10 differential testing matches sentinel timestamps token counts and tool list', async () => {
  const expected = new Map([
    ['fast hook', 'fast'],
    ['mid hook', 'mid'],
    ['slow hook', 'slow'],
  ]);
  for (const [hookName, sentinelName] of expected) {
    const item = findItem(basicRun.report, 'hook', hookName);
    const sentinel = await readSentinel(basicRun.sentinelDir, sentinelName);
    const reported = item.endMs - item.startMs;
    const owned = sentinel.end - sentinel.start;
    assert.ok(reported >= owned, `${hookName}: reported ${reported} is shorter than its own sentinel span ${owned}`);
    assert.ok(reported - owned <= 150 + SENTINEL_OVERHEAD_MS, `${hookName}: reported ${reported}, sentinel ${owned} (overhead ${SENTINEL_OVERHEAD_MS})`);
  }

  const projectMemory = await fs.readFile(path.join(basicFixture, 'project', 'CLAUDE.md'), 'utf8');
  assert.equal(findItem(basicRun.report, 'memory', 'CLAUDE.md').tokens, countTokens(projectMemory));
  assert.equal(findItem(basicRun.report, 'skill', 'user-skill').tokens, countTokens('user-skill: User skill description.'));
  assert.equal(findItem(basicRun.report, 'hook', 'fast hook').tokens, countTokens('fast hook context\n'));

  const declaredTools = independentTools();
  const server = findItem(basicRun.report, 'mcp', 'fixture-tools');
  assert.deepEqual(server.toolNames, declaredTools.map((tool) => tool.name));
  const schemaTokens = declaredTools.reduce((sum, tool) => sum + countTokens(independentSchemaText(tool)), 0);
  assert.equal(server.tokens, schemaTokens);
});

test('C78 S10 exact token counts match checked-in golden numbers', () => {
  const expected = new Map([
    ['memory:managed:managed CLAUDE.md', 5],
    ['memory:user:user CLAUDE.md', 5],
    ['memory:project:CLAUDE.md', 40],
    ['memory:project:.claude/CLAUDE.md', 6],
    ['memory:local:CLAUDE.local.md', 5],
    ['memory:project:@imports/shared.md', 13],
    ['memory:project:@nested.md', 6],
    ['skill:user:user-skill', 8],
    ['skill:project:project-skill', 8],
    ['agent:user:user-agent', 8],
    ['agent:project:project-agent', 8],
    ['hook:managed:fast hook', 4],
    ['hook:user:mid hook', 3],
    ['hook:project:slow hook', 4],
    ['mcp:project:fixture-tools', 110],
  ]);
  let sum = 0;
  for (const [id, tokens] of expected) {
    const item = basicRun.report.items.find((entry) => entry.id === id);
    assert.ok(item, `missing item ${id}`);
    assert.equal(item.tokens, tokens, id);
    sum += tokens;
  }
  assert.equal(sum, 233);
  assert.equal(basicRun.report.totals.tokens, 233);
});

test('C79 S10 fail closed fixtures exit 2 name files and write no reports', async () => {
  const fixtures = [
    ['malformed/bad-json', 'settings.json'],
    ['malformed/bad-hooks', 'settings.json'],
    ['malformed/bad-mcp', '.mcp.json'],
    ['malformed/missing-env', '.mcp.json'],
    ['malformed/bad-regex', 'settings.json'],
  ];
  for (const [fixture, fileNeedle] of fixtures) {
    await assertFixtureFails(fixture, fileNeedle, '');
  }
});

test('C9 C50 C74 S10 no-run emits not run time fields and no sentinels', async () => {
  const run = await runCcStartup(basicFixture, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(await sentinelNames(run.sentinelDir), []);
  assert.equal(run.report.totals.wallMs, 'not run');
  assert.equal(run.report.totals.hookMs, 'not run');
  assert.equal(run.report.totals.mcpMs, 'not run');
  for (const item of run.report.items.filter((entry) => (
    (entry.kind === 'hook' || entry.kind === 'mcp') && !entry.skipped
  ))) {
    assert.equal(item.startMs, 'not run', item.id);
    assert.equal(item.endMs, 'not run', item.id);
    assert.equal(item.ran, undefined, item.id);
    if (item.kind === 'mcp') assert.equal(item.initMs, 'not run', item.id);
  }
  assert.equal(run.report.totals.tokens, 112);
});

test('C8 C93 S10 what-if removes top cuts and recomputes exact totals', () => {
  const report = basicRun.report;
  assert.ok(report.whatIf);
  assert.equal(report.whatIf.n, 2);
  assert.deepEqual(report.whatIf.removed.time, ['hook:project:slow hook', 'mcp:project:fixture-tools']);
  assert.deepEqual(report.whatIf.removed.token, ['mcp:project:fixture-tools', 'memory:project:CLAUDE.md']);
  assert.deepEqual(report.whatIf.removed.union, [
    'hook:project:slow hook',
    'mcp:project:fixture-tools',
    'memory:project:CLAUDE.md',
  ]);
  const removed = new Set(report.whatIf.removed.union);
  const remaining = report.items.filter((item) => !removed.has(item.id));
  assert.equal(report.whatIf.totals.tokens, remaining.reduce((sum, item) => sum + item.tokens, 0));
  assert.equal(report.whatIf.totals.bytes, remaining.reduce((sum, item) => sum + item.bytes, 0));
  assert.equal(report.whatIf.totals.wallMs, maxEnd(remaining, ['hook', 'mcp']));
  assert.equal(report.whatIf.totals.hookMs, maxEnd(remaining, ['hook']));
  assert.equal(report.whatIf.totals.mcpMs, maxEnd(remaining, ['mcp']));
  for (const kind of ['hook', 'mcp', 'memory', 'skill', 'agent']) {
    assert.equal(
      report.whatIf.totals.tokensByKind[kind],
      remaining.filter((item) => item.kind === kind).reduce((sum, item) => sum + item.tokens, 0),
    );
  }
});

test('C80 S10 read-only preserves fixture SHA-256 values and mtimes', () => {
  assert.deepEqual(hashesAfter, hashesBefore);
});

async function assertFixtureFails(fixture, fileNeedle, problemNeedle) {
  await assertRunFails(fixturePath(fixture), fileNeedle, problemNeedle);
}

async function assertRunFails(fixtureRoot, fileNeedle, problemNeedle) {
  const run = await runCcStartup(fixtureRoot);
  assert.equal(run.code, 2, `expected exit 2, stdout: ${run.stdout}, stderr: ${run.stderr}`);
  assert.equal(run.stdout, '');
  assert.equal(run.report, null);
  assert.equal(run.html, null);
  const lines = run.stderr.trim().split('\n');
  assert.equal(lines.length, 1, run.stderr);
  assert.ok(lines[0].includes(fileNeedle), `${lines[0]} does not name ${fileNeedle}`);
  if (problemNeedle) assert.ok(lines[0].includes(problemNeedle), `${lines[0]} does not name ${problemNeedle}`);
}

function maxEnd(items, kinds) {
  const value = items
    .filter((item) => kinds.includes(item.kind) && item.ran === true && typeof item.endMs === 'number')
    .reduce((max, item) => Math.max(max, item.endMs), 0);
  return Math.round(value * 10) / 10;
}

function assertDescendingWithIdTies(cuts, key) {
  for (let index = 1; index < cuts.length; index += 1) {
    const previous = cuts[index - 1];
    const current = cuts[index];
    assert.ok(previous[key] > current[key] || (
      previous[key] === current[key] && previous.id.localeCompare(current.id) < 0
    ), `cut ranking is not descending with id ties at ${index}`);
  }
}

function independentTools() {
  return [
    {
      name: 'fixture_lookup',
      description: 'Look up a fixture value.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
        },
        required: ['key'],
      },
    },
    {
      name: 'fixture_write',
      description: 'Write a fixture value.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['key', 'value'],
      },
    },
    {
      name: 'fixture_status',
      description: 'Read fixture status.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ];
}

function independentSchemaText(tool) {
  return JSON.stringify({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  });
}

test('C84 C94 S4 differential testing: the reused tokenizer equals the package countTokens', () => {
  const samples = ['', 'plain text', 'Ünïcödé ﬁ ligature and emoji \u{1F600}', '<|endoftext|> special', '{"name":"x","input_schema":{}}', 'a'.repeat(5000)];
  for (const text of samples) assert.equal(reusedCountTokens(text), countTokens(text), JSON.stringify(text.slice(0, 30)));
});

test('C81 S2 hook names are the script or program a command runs, never the whole command', () => {
  const cases = [
    ['/x/hooks/check-lane 2>/dev/null && exit 0; /usr/bin/python3 -I -X pycache_prefix=/x/c /x/hooks/check.py session', 'check.py'],
    ["/x/bin/notify-hub 2>/dev/null | /usr/bin/python3 -c 'import json'", 'notify-hub'],
    ["/bin/sh -c 'tool __internal session-start --agent claude 2>/dev/null || true'", 'tool'],
    ['"${CLAUDE_PLUGIN_ROOT}/hooks/session-start.sh" claude', 'session-start.sh'],
    ['sleep 0.3; echo hi', 'sleep'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
});

test('C82 C83 S2 an identical hook command runs once and a file reached twice counts once', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  const sentinel = path.join(copy, 'dup-runs.txt');
  const command = `echo run >> '${sentinel}'; echo dup context`;
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), `${JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }, { hooks: [{ type: 'command', command }] }] },
  }, null, 2)}\n`);
  await fs.mkdir(path.join(copy, 'project', '.claude'), { recursive: true });
  await fs.writeFile(path.join(copy, 'config', 'CLAUDE.md'), 'shared memory text\n');
  await fs.symlink(path.join(copy, 'config', 'CLAUDE.md'), path.join(copy, 'project', 'CLAUDE.md'));
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hooks = run.report.items.filter((item) => item.kind === 'hook');
  assert.equal(hooks.filter((item) => item.ran === true).length, 1);
  assert.equal(hooks.filter((item) => item.skipped === 'duplicate').length, 1);
  assert.equal((await fs.readFile(sentinel, 'utf8')).trim().split('\n').length, 1, 'vacuous-truth guard: the hook ran exactly once');
  const memories = run.report.items.filter((item) => item.kind === 'memory');
  assert.equal(memories.filter((item) => item.tokens > 0).length, 1);
  assert.equal(memories.filter((item) => item.skipped === 'duplicate').length, 1);
  assert.equal(run.report.totals.tokensByKind.memory, countTokens('shared memory text\n'));
});

test('C41 S3 MCP servers start with hooks using independent sentinel epochs', async () => {
  const copy = await copyFixture('mutants');
  const recordPath = path.join(copy, 'mcp-record.ndjson');
  await writeJson(path.join(copy, 'config', 'settings.json'), {
    enableAllProjectMcpServers: true,
    hooks: {
      SessionStart: [{
        hooks: [{ type: 'command', name: 'parallel hook', command: './hook-sentinel.sh parallel 0.4', timeout: 5 }],
      }],
    },
  });
  await writeJson(path.join(copy, 'project', '.mcp.json'), {
    mcpServers: {
      recording: {
        command: process.execPath,
        args: ['./recording-server.mjs'],
        env: { CC_STARTUP_MCP_RECORD: recordPath },
      },
    },
  });
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hookSentinel = await readSentinel(run.sentinelDir, 'parallel');
  const events = await readJsonLines(recordPath);
  const serverSpawn = events.find((event) => event.event === 'spawn');
  assert.ok(serverSpawn, 'the fixture server did not record its spawn epoch');
  const delta = serverSpawn.epoch - hookSentinel.start;
  assert.ok(Math.abs(delta) <= 150 + TIMING_SLACK_MS, `server spawn was ${delta} ms from the first hook start (slack ${TIMING_SLACK_MS})`);
});

test('C43 C42 S3 MCP client sends exact initialize ordering and server runtime contract', async () => {
  const copy = await copyFixture('basic');
  const recordPath = path.join(copy, 'mcp-record.ndjson');
  const run = await runCcStartup(copy, { extraEnv: { CC_STARTUP_MCP_RECORD: recordPath } });
  assert.equal(run.code, 0, run.stderr);
  const events = await readJsonLines(recordPath);
  const spawn = events.find((event) => event.event === 'spawn');
  assert.ok(spawn, 'the fixture server did not record its spawn');
  assert.equal(spawn.cwd, path.join(copy, 'project'));
  const messages = events.filter((event) => event.event === 'message').map((event) => event.message);
  const initializeIndex = messages.findIndex((message) => message.method === 'initialize');
  const initializedIndex = messages.findIndex((message) => message.method === 'notifications/initialized');
  const toolsIndex = messages.findIndex((message) => message.method === 'tools/list');
  assert.ok(initializeIndex !== -1, 'initialize was not received');
  assert.ok(initializedIndex !== -1, 'notifications/initialized was not received');
  assert.ok(toolsIndex !== -1, 'tools/list was not received');
  assert.ok(initializeIndex < initializedIndex && initializedIndex < toolsIndex, 'MCP message ordering differed');
  const initialize = messages[initializeIndex];
  assert.equal(initialize.jsonrpc, '2.0');
  assert.equal(initialize.params.protocolVersion, '2025-06-18');
  assert.deepEqual(initialize.params.capabilities, {});
  assert.deepEqual(initialize.params.clientInfo, { name: 'cc-startup', version: '0.1.0' });
});

test('C48 S3 failing server stderr tail is exactly the last 500 bytes', async () => {
  const copy = await copyFixture('mutants');
  await writeJson(path.join(copy, 'config', 'settings.json'), { enableAllProjectMcpServers: true });
  await writeJson(path.join(copy, 'project', '.mcp.json'), {
    mcpServers: {
      stderr: {
        command: process.execPath,
        args: ['./recording-server.mjs'],
        env: { CC_STARTUP_WRITE_STDERR: '1' },
      },
    },
  });
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const server = findItem(run.report, 'mcp', 'stderr');
  assert.equal(server.ran, false);
  assert.equal(server.reason, 'exit before initialize result');
  const expectedStderr = `${'prefix-'.repeat(120)}${'0123456789'.repeat(160)}\n`;
  assert.ok(expectedStderr.length > 2000, 'vacuous-truth guard: the fixture stderr exceeds 2000 bytes');
  assert.equal(server.stderrBytes, expectedStderr.length);
  assert.equal(server.stderrTail.length, 500);
  assert.equal(server.stderrTail, expectedStderr.slice(-500));
});

test('C35 S3 plugin hooks receive plugin root and project cwd when shell cwd differs', async () => {
  const copy = await copyFixture('plugin');
  const recordPath = path.join(copy, 'plugin-hook-record.json');
  const run = await runCcStartup(copy, {
    extraEnv: { CC_STARTUP_PLUGIN_RECORD: recordPath },
    processCwd: copy,
  });
  assert.equal(run.code, 0, run.stderr);
  const hook = findItem(run.report, 'hook', 'plugin hook');
  assert.equal(hook.ran, true);
  const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
  assert.equal(record.cwd, path.join(copy, 'project'));
  assert.equal(record.projectDir, path.join(copy, 'project'));
  assert.equal(record.pluginRoot, path.join(copy, 'config', 'plugins', 'fixture-plugin'));
});

test('C19 S2 enabledPlugins later settings file wins per key', async () => {
  const localDisables = await pluginEnablementRun(true, false);
  assert.equal(localDisables.code, 0, localDisables.stderr);
  assert.equal(localDisables.report.items.some((item) => item.source === 'plugin:fixture-plugin'), false);

  const localEnables = await pluginEnablementRun(false, true);
  assert.equal(localEnables.code, 0, localEnables.stderr);
  assert.ok(localEnables.report.items.some((item) => item.source === 'plugin:fixture-plugin' && item.kind === 'hook'));
});

test('C30 S2 memory imports expand tilde against the fixture HOME', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  await fs.writeFile(path.join(copy, 'project', 'CLAUDE.md'), 'root memory\n\n@~/tilde-import.md\n');
  await fs.writeFile(path.join(copy, 'tilde-import.md'), 'tilde imported memory\n');
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const imported = run.report.items.find((item) => item.kind === 'memory' && item.path === path.join(copy, 'tilde-import.md'));
  assert.ok(imported, 'the tilde import was not resolved against HOME');
  assert.equal(imported.importedBy, path.join(copy, 'project', 'CLAUDE.md'));
  assert.equal(imported.tokens, countTokens('tilde imported memory\n'));
});

test('C24 S2 disabled project MCP servers win over enabled lists and enable all', async () => {
  const copy = await copyFixture('mutants');
  await writeJson(path.join(copy, 'config', 'settings.json'), {
    enableAllProjectMcpServers: true,
    enabledMcpjsonServers: ['conflict'],
    disabledMcpjsonServers: ['conflict'],
  });
  await writeJson(path.join(copy, 'project', '.mcp.json'), {
    mcpServers: {
      conflict: { command: process.execPath, args: ['./recording-server.mjs'] },
      'all-only': { command: process.execPath, args: ['./recording-server.mjs'] },
    },
  });
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const names = run.report.items.filter((item) => item.kind === 'mcp').map((item) => item.name);
  assert.ok(!names.includes('conflict'), 'disabledMcpjsonServers did not win');
  assert.ok(names.includes('all-only'), 'enableAllProjectMcpServers did not keep an unrelated server');
});

test('C28 C42 S2 MCP variable expansion applies to command args and env', async () => {
  const copy = await copyFixture('mutants');
  const recordPath = path.join(copy, 'expansion-record.ndjson');
  await writeJson(path.join(copy, 'config', 'settings.json'), { enableAllProjectMcpServers: true });
  await writeJson(path.join(copy, 'project', '.mcp.json'), {
    mcpServers: {
      expansion: {
        command: '${CC_STARTUP_TEST_NODE}',
        args: ['./recording-server.mjs', '${CC_STARTUP_TEST_ARG}', '${CC_STARTUP_TEST_ARG_MISSING:-arg-default}'],
        env: {
          CC_STARTUP_MCP_RECORD: recordPath,
          CC_STARTUP_ENV_VALUE: '${CC_STARTUP_TEST_ENV}',
          CC_STARTUP_ENV_DEFAULT: '${CC_STARTUP_TEST_ENV_MISSING:-env-default}',
        },
      },
    },
  });
  const run = await runCcStartup(copy, {
    extraEnv: {
      CC_STARTUP_TEST_NODE: process.execPath,
      CC_STARTUP_TEST_ARG: 'arg-value',
      CC_STARTUP_TEST_ENV: 'env-value',
    },
  });
  assert.equal(run.code, 0, run.stderr);
  const events = await readJsonLines(recordPath);
  const spawn = events.find((event) => event.event === 'spawn');
  assert.ok(spawn, 'the expanded server did not start');
  assert.deepEqual(spawn.argv, ['arg-value', 'arg-default']);
  assert.equal(spawn.env.CC_STARTUP_ENV_VALUE, 'env-value');
  assert.equal(spawn.env.CC_STARTUP_ENV_DEFAULT, 'env-default');
  assert.equal(spawn.cwd, path.join(copy, 'project'));
  assert.equal(findItem(run.report, 'mcp', 'expansion').ran, true);
});

test('C38 S3 exit 126 hook is a failed run', async () => {
  const copy = await copyFixture('mutants');
  const script = path.join(copy, 'project', 'not-executable.sh');
  await fs.writeFile(script, '#!/bin/sh\necho should not run\n');
  await fs.chmod(script, 0o644);
  await writeJson(path.join(copy, 'config', 'settings.json'), {
    hooks: {
      SessionStart: [{
        hooks: [{ type: 'command', name: 'not executable', command: './not-executable.sh' }],
      }],
    },
  });
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hook = findItem(run.report, 'hook', 'not executable');
  assert.equal(hook.ran, false);
  assert.equal(hook.reason, 'exit 126');
  assert.equal(hook.exitCode, 126);
});

test('C66 C67 S7 HTML splits MCP phases and stacks token segments widest first', () => {
  const before = htmlSection(basicRun.html, 'before');
  const serverRow = timelineRow(before, 'fixture-tools');
  assert.ok(serverRow, 'fixture-tools timeline row is missing');
  assert.equal((serverRow.match(/<span class="bar/gu) || []).length, 2, 'MCP timeline bar is not split into two spans');
  assert.match(serverRow, /<span class="bar init/u);

  const tokenRowPattern = /<span class="name">(?:skill listing|CLAUDE\.md|mcp schema|hook output|agent listing)<\/span><span class="track">((?:<span class="seg"[^>]*><\/span>)*)<\/span><span class="value"/gu;
  const rows = [...before.matchAll(tokenRowPattern)];
  assert.equal(rows.length, 5, 'expected one token row for each of the five kinds');
  for (const row of rows) {
    const widths = [...row[1].matchAll(/width:([\d.]+)%/gu)].map((match) => Number(match[1]));
    assert.ok(widths.length > 0, 'vacuous-truth guard: token row has no item segments');
    for (let index = 1; index < widths.length; index += 1) {
      assert.ok(widths[index - 1] >= widths[index], `token segments are not widest first: ${widths}`);
    }
  }
});

test('C59 S5 stdout prints exactly ten lines for every ranking', async () => {
  const copy = await copyFixture('mutants');
  const hooks = Array.from({ length: 12 }, (_, index) => ({
    type: 'command',
    name: `ranked hook ${index}`,
    command: `printf 'ranked hook ${index} context'`,
  }));
  await writeJson(path.join(copy, 'config', 'settings.json'), {
    hooks: { SessionStart: [{ hooks }] },
  });
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const timeLines = numberedCutLines(run.stdout, 'Time cuts (ms):', 'Token cuts (approximate tokens):');
  const tokenLines = numberedCutLines(run.stdout, 'Token cuts (approximate tokens):', 'Plugin cuts (approximate tokens, longest hook or server ms):');
  assert.equal(timeLines.length, 10, `time ranking lines: ${timeLines.length}`);
  assert.equal(tokenLines.length, 10, `token ranking lines: ${tokenLines.length}`);
  assert.deepEqual(timeLines.map((line) => Number(line.match(/^(\d+)\./u)[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(tokenLines.map((line) => Number(line.match(/^(\d+)\./u)[1])), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const manyCuts = Array.from({ length: 12 }, (_, index) => ({
    id: `hook:user:stdout cut ${index}`,
    kind: 'hook',
    name: `stdout cut ${index}`,
    source: 'user',
    ms: 12 - index,
    tokens: 12 - index,
  }));
  const pluginCuts = Array.from({ length: 12 }, (_, index) => ({
    source: `plugin:stdout-${index}`,
    tokens: 12 - index,
    items: 1,
    ms: 12 - index,
  }));
  const syntheticStdout = formatCutList({
    totals: { wallMs: 1, tokens: 1 },
    cuts: { time: manyCuts, token: manyCuts, plugin: pluginCuts },
  }, '/tmp/cc-startup.html');
  const pluginLines = numberedCutLines(syntheticStdout, 'Plugin cuts (approximate tokens, longest hook or server ms):', 'HTML:');
  assert.equal(numberedCutLines(syntheticStdout, 'Time cuts (ms):', 'Token cuts (approximate tokens):').length, 10);
  assert.equal(numberedCutLines(syntheticStdout, 'Token cuts (approximate tokens):', 'Plugin cuts (approximate tokens, longest hook or server ms):').length, 10);
  assert.equal(pluginLines.length, 10);
});

test('C23 C6 C16 S1 config and managed paths honor explicit platform home and fallback', async () => {
  const home = path.join(path.sep, 'fixture-home');
  assert.equal(claudeJsonPath(path.join(home, '.claude'), home), path.join(home, '.claude.json'));
  assert.equal(claudeJsonPath(path.join(home, 'custom-config'), home), path.join(home, 'custom-config', '.claude.json'));
  assert.equal(defaultManagedDir({}, 'linux'), '/etc/claude-code');
  assert.equal(defaultManagedDir({}, 'darwin'), '/Library/Application Support/ClaudeCode');
  assert.equal(defaultManagedDir({ CC_STARTUP_MANAGED_DIR: path.join(path.sep, 'managed-override') }, 'linux'), path.join(path.sep, 'managed-override'));

  const copy = await copyFixture('malformed/bad-hooks');
  await fs.mkdir(path.join(copy, '.claude'), { recursive: true });
  await fs.writeFile(path.join(copy, '.claude', 'settings.json'), '{}\n');
  const run = await runCcStartup(copy, {
    args: ['--no-run'],
    useEnvConfig: true,
    clearConfigEnv: true,
  });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.report.configDir, path.join(copy, '.claude'));
});

test('C25 S2 MCP precedence is local then project then user then plugin', async () => {
  const copy = await copyFixture('plugin');
  const projectDir = path.join(copy, 'project');
  await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true });
  await writeJson(path.join(projectDir, '.claude', 'settings.json'), { enableAllProjectMcpServers: true });
  await writeJson(path.join(copy, 'config', '.claude.json'), {
    mcpServers: {
      contested: { command: 'user-command' },
    },
    projects: {
      [projectDir]: {
        mcpServers: {
          contested: { command: 'local-command' },
        },
      },
    },
  });
  await writeJson(path.join(projectDir, '.mcp.json'), {
    mcpServers: {
      contested: { command: 'project-command' },
    },
  });
  const pluginMcpPath = path.join(copy, 'config', 'plugins', 'fixture-plugin', '.mcp.json');
  const pluginMcp = JSON.parse(await fs.readFile(pluginMcpPath, 'utf8'));
  pluginMcp.mcpServers.contested = { command: 'plugin-command' };
  await writeJson(pluginMcpPath, pluginMcp);

  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const contested = run.report.items.filter((item) => item.kind === 'mcp' && item.name === 'contested');
  assert.equal(contested.length, 4);
  const winner = contested.find((item) => !item.skipped);
  assert.ok(winner, 'no winning contested server was kept');
  assert.equal(winner.source, 'local');
  assert.equal(winner.command, 'local-command');
  for (const source of ['project', 'user', 'plugin:fixture-plugin']) {
    assert.ok(contested.some((item) => item.source === source && item.skipped === 'shadowed'), `${source} loser was not shadowed`);
  }
});

test('C10 S3 hook and server default timeouts resolve to 60000 and 30000 ms', async () => {
  const hookDelays = await captureTimerDelays(() => runHooks([{
    kind: 'hook',
    source: 'user',
    name: 'default timeout hook',
    command: 'exit 0',
    timeoutMs: null,
  }], { cwd: projectDir, profileStart: performance.now() }));
  assert.ok(hookDelays.includes(60000), `hook timer delays: ${hookDelays}`);

  const serverDelays = await captureTimerDelays(() => runMcpServers([{
    kind: 'mcp',
    source: 'user',
    name: 'default timeout server',
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    env: {},
  }], { cwd: projectDir, profileStart: performance.now(), version: '0.1.0' }));
  assert.ok(serverDelays.includes(30000), `server timer delays: ${serverDelays}`);
});

test('C46 S3 SIGKILL escalates after SIGTERM for a server that ignores termination', async () => {
  const copy = await copyFixture('mutants');
  const recordPath = path.join(copy, 'trap-record.ndjson');
  await writeJson(path.join(copy, 'config', 'settings.json'), { enableAllProjectMcpServers: true });
  await writeJson(path.join(copy, 'project', '.mcp.json'), {
    mcpServers: {
      trap: {
        command: process.execPath,
        args: ['./recording-server.mjs'],
        env: {
          CC_STARTUP_MCP_RECORD: recordPath,
          CC_STARTUP_TRAP_TERM: '1',
        },
      },
    },
  });
  const started = Date.now();
  const run = await runCcStartup(copy, { timeoutMs: 10000 });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(Date.now() - started < 5000 + TIMING_SLACK_MS, 'SIGTERM-only termination or an overly long escalation delayed the run');
  const server = findItem(run.report, 'mcp', 'trap');
  assert.equal(server.ran, true);
  const events = await readJsonLines(recordPath);
  const spawn = events.find((event) => event.event === 'spawn');
  assert.ok(spawn, 'the trapping server did not record its pid');
  assert.ok(events.some((event) => event.event === 'sigterm'), 'the server did not receive SIGTERM first');
  await assertProcessGone(spawn.pid, 3000);
});

test('C80 C3 C90 S8 every fixture tree keeps hashes and mtimes across runs', async () => {
  const fixtures = [
    'basic',
    'plugin',
    'malformed/bad-hooks',
    'malformed/bad-json',
    'malformed/bad-mcp',
    'malformed/bad-regex',
    'malformed/missing-env',
    'mutants',
  ];
  for (const fixture of fixtures) {
    const copy = await copyFixture(fixture);
    const beforeHashes = await hashTree(copy);
    assert.ok(Object.keys(beforeHashes).length > 0, `vacuous-truth guard: ${fixture} fixture tree is empty`);
    await runCcStartup(copy, { args: ['--no-run'] });
    const afterHashes = await hashTree(copy);
    assert.deepEqual(afterHashes, beforeHashes, `${fixture} changed during the run`);
  }
});

test('C12 C60 S1 internal errors exit 1 without a report', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  const outFile = path.join(copy, 'out-file');
  await fs.writeFile(outFile, 'not a directory\n');
  const run = await runCcStartup(copy, { args: ['--no-run', '--out', outFile] });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^cc-startup: /u);
  assert.equal(run.report, null);
  assert.equal(run.html, null);
});

test('C88 C86 C87 C89 S7 HTML fixed layout cut list what-if and hash contract', () => {
  const html = basicRun.html;
  assert.match(html, /\.row \{ display: grid; grid-template-columns:/u);
  for (const text of ['hooks and MCP servers before the first prompt', 'context tokens before the first prompt', 'hooks ran / stdio servers started']) {
    assert.ok(html.includes(text), text);
  }

  const before = htmlSection(html, 'before');
  const after = htmlSection(html, 'after');
  assert.ok(after.includes('class="row ghost"'), 'cut rows are not retained as ghost rows');
  assert.ok(after.includes('cut hook') || after.includes('cut mcp'), 'cut rows are not labelled cut');
  assert.match(after, /<s>\d+(?: ms)?<\/s>/u, 'after tiles do not show struck before values');
  assert.equal(timelineRow(after, 'mid hook'), timelineRow(before, 'mid hook'), 'before and after views do not share the same time scale');
  assert.match(html, /\.row\.ghost \.bar \{[^}]*dashed/u);

  assert.ok(html.includes('~/project'), 'cwd does not use the HOME tilde form');
  for (const scriptNeedle of ["parts.indexOf('dark')", "parts.indexOf('light')", "document.getElementById('view-' + parts[0])"]) {
    assert.ok(html.includes(scriptNeedle), scriptNeedle);
  }

  const many = Array.from({ length: 12 }, (_, index) => ({
    id: `hook:user:cut ${index}`,
    kind: 'hook',
    name: `cut ${index}`,
    source: 'user',
    ms: 12 - index,
    tokens: 12 - index,
  }));
  const synthetic = renderHtml({
    version: '0.1.0',
    tokenizer: '@anthropic-ai/tokenizer@0.0.4',
    cwd: '/tmp/cuts',
    items: [],
    totals: { wallMs: 0, tokens: 0 },
    cuts: {
      time: many.map((cut) => ({ ...cut })),
      token: many.map((cut) => ({ ...cut })),
      plugin: many.map((cut, index) => ({ source: `plugin:cut-${index}`, tokens: 12 - index, items: 1, ms: 12 - index })),
    },
  });
  assert.equal(countCutListItems(synthetic, 'Time'), 10);
  assert.equal(countCutListItems(synthetic, 'Tokens'), 10);
  assert.equal(countCutListItems(synthetic, 'Plugins'), 10);
});

async function pluginEnablementRun(userEnabled, localEnabled) {
  const copy = await copyFixture('plugin');
  const settingsPath = path.join(copy, 'config', 'settings.json');
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
  settings.enabledPlugins['fixture-plugin'] = userEnabled;
  await writeJson(settingsPath, settings);
  await fs.mkdir(path.join(copy, 'project', '.claude'), { recursive: true });
  await writeJson(path.join(copy, 'project', '.claude', 'settings.local.json'), {
    enabledPlugins: { 'fixture-plugin': localEnabled },
  });
  return runCcStartup(copy, { args: ['--no-run'] });
}

async function writeJson(file, value) {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJsonLines(file) {
  const text = await fs.readFile(file, 'utf8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function numberedCutLines(stdout, startHeading, endHeading) {
  const start = stdout.indexOf(startHeading);
  assert.notEqual(start, -1, `missing ${startHeading}`);
  const end = stdout.indexOf(endHeading, start + startHeading.length);
  assert.notEqual(end, -1, `missing ${endHeading}`);
  return stdout.slice(start + startHeading.length, end)
    .split('\n')
    .filter((line) => /^\d+\. /u.test(line));
}

function htmlSection(html, id) {
  const marker = `<section class="view" id="view-${id}">`;
  const start = html.indexOf(marker);
  assert.notEqual(start, -1, `missing HTML view ${id}`);
  const end = html.indexOf('</section>', start);
  assert.notEqual(end, -1, `unterminated HTML view ${id}`);
  return html.slice(start, end);
}

function timelineRow(html, name) {
  const needle = `<span class="name">${name}</span>`;
  const index = html.indexOf(needle);
  if (index === -1) return null;
  const start = html.lastIndexOf('<div class="row', index);
  const end = html.indexOf('</div>', index);
  return html.slice(start, end + '</div>'.length);
}

function countCutListItems(html, heading) {
  const headingIndex = html.indexOf(`<h3>${heading}</h3>`);
  assert.notEqual(headingIndex, -1, `missing ${heading} cut list`);
  const listStart = html.indexOf('<ol>', headingIndex);
  const listEnd = html.indexOf('</ol>', listStart);
  assert.notEqual(listStart, -1, `missing ${heading} ordered list`);
  assert.notEqual(listEnd, -1, `unterminated ${heading} ordered list`);
  return (html.slice(listStart, listEnd).match(/<li>/gu) || []).length;
}

async function captureTimerDelays(callback) {
  const originalSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, milliseconds, ...args) => {
    delays.push(milliseconds);
    return originalSetTimeout(fn, milliseconds, ...args);
  };
  try {
    await callback();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  return delays;
}

async function assertProcessGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) assert.fail(`process ${pid} was still alive after ${timeoutMs} ms`);
    await delay(50);
  }
}

test('C109 S10 --no-run still counts memory, skill and agent tokens without starting anything', async () => {
  const run = await runCcStartup(basicFixture, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(await sentinelNames(run.sentinelDir), []);
  for (const kind of ['memory', 'skill', 'agent']) {
    const counted = run.report.items.filter((item) => item.kind === kind && !item.skipped && item.tokens > 0);
    assert.ok(counted.length > 0, `${kind} items counted under --no-run`);
    assert.equal(run.report.totals.tokensByKind[kind], counted.reduce((sum, item) => sum + item.tokens, 0), kind);
  }
  for (const item of run.report.items.filter((entry) => entry.kind === 'hook' || entry.kind === 'mcp')) {
    assert.notEqual(item.ran, true, item.id);
  }
});

test('C110 S4 only memory, skill, agent, hook and MCP items carry tokens, never built-in tools or slash commands', () => {
  const allowed = new Set(['memory', 'skill', 'agent', 'hook', 'mcp']);
  for (const item of basicRun.report.items) assert.ok(allowed.has(item.kind), `unexpected item kind ${item.kind}`);
  for (const kind of Object.keys(basicRun.report.totals.tokensByKind)) assert.ok(allowed.has(kind), `unexpected token kind ${kind}`);
  const itemSum = basicRun.report.items.reduce((sum, item) => sum + (item.skipped ? 0 : item.tokens || 0), 0);
  assert.equal(basicRun.report.totals.tokens, itemSum);
});

test('C59 S5 plugin lines print ms without brackets and leave ms off at 0', () => {
  const stdout = formatCutList({
    totals: { wallMs: 1, tokens: 1 },
    cuts: {
      time: [],
      token: [],
      plugin: [
        { source: 'plugin:timed', tokens: 30, items: 3, ms: 59.3 },
        { source: 'plugin:static', tokens: 20, items: 2, ms: 0 },
      ],
    },
  }, '/tmp/cc-startup.html');
  const lines = numberedCutLines(stdout, 'Plugin cuts (approximate tokens, longest hook or server ms):', 'HTML:');
  assert.deepEqual(lines, ['1. 30  timed  3 items  59.3 ms', '2. 20  static  2 items']);
});

test('C61 C116 S6 a malformed plugin.json exits 2 naming the file', async () => {
  const cases = [
    ['{\n', 'invalid JSON'],
    ['[]\n', 'top level is not an object'],
    ['{"hooks": 3}\n', 'hooks is neither an object nor a path'],
    ['{"mcpServers": [1]}\n', 'mcpServers is neither an object nor a path'],
  ];
  for (const [text, problem] of cases) {
    const copy = await copyFixture('plugin');
    const manifestDir = path.join(copy, 'config', 'plugins', 'fixture-plugin', '.claude-plugin');
    await fs.mkdir(manifestDir, { recursive: true });
    await fs.writeFile(path.join(manifestDir, 'plugin.json'), text);
    await assertRunFails(copy, 'plugin.json', problem);
  }
});

test('C82 S2 deduplication is per plugin root, with settings as its own scope', async () => {
  const copy = await copyFixture('plugin');
  const sentinel = path.join(copy, 'scope-runs.txt');
  const command = `echo run >> '${sentinel}'; echo scope context`;
  const entry = { hooks: [{ type: 'command', command }] };
  const settingsPath = path.join(copy, 'config', 'settings.json');
  const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
  await writeJson(settingsPath, { ...settings, hooks: { SessionStart: [entry, entry] } });
  const hooksPath = path.join(copy, 'config', 'plugins', 'fixture-plugin', 'hooks', 'hooks.json');
  await writeJson(hooksPath, { hooks: { SessionStart: [entry, entry] } });
  const run = await runCcStartup(copy);
  assert.equal(run.code, 0, run.stderr);
  const hooks = run.report.items.filter((item) => item.kind === 'hook' && item.command === command);
  const ran = hooks.filter((item) => item.ran === true);
  assert.deepEqual(ran.map((item) => item.source).sort(), ['plugin:fixture-plugin', 'user']);
  assert.equal(hooks.filter((item) => item.skipped === 'duplicate').length, 2);
  assert.equal((await fs.readFile(sentinel, 'utf8')).trim().split('\n').length, 2, 'vacuous-truth guard: once per scope');
});

test('C31 S2 a stray SKILL.md at the user or project skills root never hides the skills below it', async () => {
  for (const rootOf of [(copy) => path.join(copy, 'config', 'skills'), (copy) => path.join(copy, 'project', '.claude', 'skills')]) {
    const copy = await copyFixture('malformed/bad-hooks');
    await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
    const root = rootOf(copy);
    for (const name of ['alpha', 'beta']) {
      await fs.mkdir(path.join(root, name), { recursive: true });
      await fs.writeFile(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\nbody\n`);
    }
    await fs.writeFile(path.join(root, 'SKILL.md'), '---\nname: stray\ndescription: stray\n---\n');
    const run = await runCcStartup(copy, { args: ['--no-run'] });
    assert.equal(run.code, 0, run.stderr);
    const skills = run.report.items.filter((item) => item.kind === 'skill').map((item) => item.name).sort();
    assert.deepEqual(skills, ['alpha', 'beta']);
    assert.equal(run.report.totals.tokensByKind.skill, countTokens('alpha: alpha skill') + countTokens('beta: beta skill'));
  }
});

test('C10 S3 a hook with no timeout of its own gets the 60 s default, never its entry timeout', () => {
  const { hooks } = extractSessionHooks({
    SessionStart: [{ timeout: 1, hooks: [{ type: 'command', command: 'true' }, { type: 'command', command: 'false', timeout: 5 }] }],
  }, { file: 'settings.json', source: 'user' });
  assert.equal(hooks[0].timeoutMs, null);
  assert.equal(hooks[1].timeoutMs, 5000);
});

test('C21 C117 S2 a plugin.json hooks, mcpServers, skills or agents path outside the plugin exits 2', async () => {
  for (const key of ['hooks', 'mcpServers', 'skills', 'agents']) {
    const copy = await copyFixture('plugin');
    const manifestDir = path.join(copy, 'config', 'plugins', 'fixture-plugin', '.claude-plugin');
    await fs.mkdir(manifestDir, { recursive: true });
    await writeJson(path.join(manifestDir, 'plugin.json'), { [key]: '../outside' });
    await assertRunFails(copy, 'plugin.json', `${key} path is outside the plugin`);
  }
});

test('C21 C31 S2 a SKILL.md directly in the plugin default skills dir never hides skills/*/SKILL.md', async () => {
  const copy = await copyFixture('plugin');
  const skillsDir = path.join(copy, 'config', 'plugins', 'fixture-plugin', 'skills');
  await fs.writeFile(path.join(skillsDir, 'SKILL.md'), '---\nname: stray\ndescription: stray\n---\n');
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const skills = run.report.items.filter((item) => item.kind === 'skill' && item.source === 'plugin:fixture-plugin').map((item) => item.name);
  assert.deepEqual(skills, ['plugin-skill']);
});

test('C21 S2 a plugin.json skills path may still name a single skill directory', async () => {
  const copy = await copyFixture('plugin');
  const pluginDir = path.join(copy, 'config', 'plugins', 'fixture-plugin');
  await fs.mkdir(path.join(pluginDir, '.claude-plugin'), { recursive: true });
  await fs.mkdir(path.join(pluginDir, 'solo'), { recursive: true });
  await fs.writeFile(path.join(pluginDir, 'solo', 'SKILL.md'), '---\nname: solo\ndescription: one skill\n---\n');
  await writeJson(path.join(pluginDir, '.claude-plugin', 'plugin.json'), { skills: './solo' });
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const skills = run.report.items.filter((item) => item.kind === 'skill' && item.source === 'plugin:fixture-plugin').map((item) => item.name).sort();
  assert.deepEqual(skills, ['plugin-skill', 'solo']);
});

test('C30 C118 S2 code spans close only on an equal backtick run and fences only on an equal or longer run', () => {
  assert.deepEqual(extractImports('``a`b @inside.md`` then @outside.md'), ['outside.md']);
  assert.deepEqual(extractImports('`` @open.md ` still open'), ['open.md']);
  assert.deepEqual(extractImports('````\n```\n@fenced.md\n````\n@after.md'), ['after.md']);
  assert.deepEqual(extractImports('```\n@fenced.md\n``` not a close\n@still.md\n```\n@after.md'), ['after.md']);
});

test('C42 S3 MCP stdout split inside a UTF-8 character still decodes the tool schema exactly', async () => {
  const script = `
    const description = 'caf\\u00e9 \\u{1F600} \\u00fc';
    process.stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\\n').filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } } }) + '\\n');
        } else if (message.method === 'tools/list') {
          const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 't', description, inputSchema: { type: 'object' } }] } }) + '\\n');
          const cut = bytes.indexOf(0xa9);
          process.stdout.write(bytes.subarray(0, cut));
          setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50);
        }
      }
    });`;
  const [server] = await runMcpServers([{
    kind: 'mcp', source: 'user', name: 'split', command: process.execPath, args: ['-e', script], env: {},
  }], { cwd: projectDir, profileStart: performance.now(), version: '0.1.0', timeoutMs: 5000 });
  assert.equal(server.ran, true, server.reason);
  assert.equal(server._tools[0].description, 'café \u{1F600} ü');
});

test('C3 S8 a symlink planted at a report path is replaced, never written through', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  const outDir = path.join(copy, 'planted-out');
  const victim = path.join(copy, 'victim.txt');
  await fs.mkdir(outDir);
  await fs.writeFile(victim, 'keep me\n');
  await fs.symlink(victim, path.join(outDir, 'cc-startup.json'));
  await fs.symlink(victim, path.join(outDir, 'cc-startup.html'));
  const run = await runCcStartup(copy, { args: ['--no-run', '--out', outDir] });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(await fs.readFile(victim, 'utf8'), 'keep me\n');
  assert.ok(!(await fs.lstat(path.join(outDir, 'cc-startup.json'))).isSymbolicLink());
  assert.ok(JSON.parse(await fs.readFile(path.join(outDir, 'cc-startup.json'), 'utf8')).totals);
});

test('C30 C118 S2 a code span may cross line endings within a paragraph, never a blank line', () => {
  assert.deepEqual(extractImports('see `a\n@inside.md b` then\n@outside.md'), ['outside.md']);
  assert.deepEqual(extractImports('see `a\n\n@para.md b` x'), ['para.md']);
});

test('C31 C32 C119 C120 S2 a nameless skill is named by its directory; a nameless agent is not loaded', async () => {
  const copy = await copyFixture('malformed/bad-hooks');
  await fs.writeFile(path.join(copy, 'config', 'settings.json'), '{}\n');
  await fs.mkdir(path.join(copy, 'config', 'skills', 'dir-named'), { recursive: true });
  await fs.writeFile(path.join(copy, 'config', 'skills', 'dir-named', 'SKILL.md'), '---\ndescription: a skill\n---\n');
  await fs.mkdir(path.join(copy, 'config', 'agents'), { recursive: true });
  await fs.writeFile(path.join(copy, 'config', 'agents', 'nameless.md'), '---\ndescription: an agent\n---\n');
  const run = await runCcStartup(copy, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(findItem(run.report, 'skill', 'dir-named').tokens, countTokens('dir-named: a skill'));
  const agent = findItem(run.report, 'agent', 'nameless');
  assert.equal(agent.tokens, 0);
  assert.equal(agent.note, 'no name');
  assert.equal(run.report.totals.tokensByKind.agent || 0, 0);
});
