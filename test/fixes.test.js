// Review round 1 findings, each a test that failed before its fix.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { countTokens } from '@anthropic-ai/tokenizer';
import { BIN, runCcStartup } from './helpers.js';

async function makeFixture(files) {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'ccs-fix-')), 'fixture');
  for (const dir of ['config', 'project', 'managed']) await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  return root;
}

const hooksSettings = (...commands) => ({
  hooks: { SessionStart: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] },
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SERVER = `
let buf = '';
const mode = process.env.MODE || 'tools';
if (mode === 'blank') process.stdout.write('\\n');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      const capabilities = mode === 'resources' ? { resources: {} } : { tools: {} };
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities, serverInfo: { name: 's', version: '1' } } });
    } else if (m.method === 'tools/list') {
      if (mode === 'resources') send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
      else send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 't1', description: 'd', inputSchema: { type: 'object' } }] } });
    }
  }
});
function send(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
`;

test('F2 S3 a hook that backgrounds a process is timed to its own exit and the process is left alone', async () => {
  const root = await makeFixture({});
  const pidFile = path.join(root, 'bg.pid');
  await fs.writeFile(path.join(root, 'config', 'settings.json'),
    JSON.stringify(hooksSettings(`sleep 30 & echo $! > '${pidFile}'; echo started`)));
  const run = await runCcStartup(root, { args: ['--timeout-ms', '5000'] });
  assert.equal(run.code, 0, run.stderr);
  const hook = run.report.items.find((item) => item.kind === 'hook');
  assert.equal(hook.ran, true, hook.reason);
  assert.ok(hook.endMs - hook.startMs < 1500, `took ${hook.endMs - hook.startMs} ms`);
  assert.equal(hook.tokens, countTokens('started\n'));
  const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
  assert.ok(alive(pid), 'the backgrounded process must survive, as in a real session start');
  process.kill(pid, 'SIGKILL');
});

test('F1 S3 Ctrl-C kills every hook and server it started', async () => {
  const root = await makeFixture({ 'project/server.js': 'setInterval(() => {}, 1000);\n' });
  const hookPid = path.join(root, 'hook.pid');
  await fs.writeFile(path.join(root, 'config', 'settings.json'),
    JSON.stringify(hooksSettings(`echo $$ > '${hookPid}'; exec sleep 40`)));
  await fs.writeFile(path.join(root, 'config', '.claude.json'),
    JSON.stringify({ mcpServers: { idle: { command: process.execPath, args: [path.join(root, 'project', 'server.js')] } } }));
  const child = spawn(process.execPath, [BIN, '--cwd', path.join(root, 'project'), '--config-dir', path.join(root, 'config'),
    '--out', path.join(root, 'out')], {
    env: { PATH: process.env.PATH, HOME: root, CC_STARTUP_MANAGED_DIR: path.join(root, 'managed') },
    stdio: 'ignore',
  });
  let pid = null;
  for (let i = 0; i < 50 && pid === null; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    pid = Number((await fs.readFile(hookPid, 'utf8').catch(() => '')).trim()) || null;
  }
  assert.ok(pid, 'vacuous-truth guard: the hook started');
  const serverPids = () => new Promise((resolve) => {
    const ps = spawn('pgrep', ['-f', path.join(root, 'project', 'server.js')]);
    let out = '';
    ps.stdout.on('data', (c) => { out += c; });
    ps.on('close', () => resolve(out.split('\n').filter(Boolean).map(Number)));
  });
  assert.ok((await serverPids()).length > 0, 'vacuous-truth guard: the server started');
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGINT');
  const result = await exited;
  assert.equal(result.code, 130);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!alive(pid), 'hook process still alive after Ctrl-C');
  assert.deepEqual(await serverPids(), [], 'server still alive after Ctrl-C');
});

test('F3 S2 an @import that names a directory is skipped, not a fatal error', async () => {
  const root = await makeFixture({ 'project/CLAUDE.md': 'See @docs for more.\n', 'project/docs/a.md': 'x\n' });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const imported = run.report.items.find((item) => item.kind === 'memory' && item.name === '@docs');
  assert.equal(imported.skipped, 'not a file');
  assert.equal(imported.tokens, 0);
});

test('F4 S2 skill descriptions in YAML block and multi-line forms count their whole text', async () => {
  const root = await makeFixture({
    'config/skills/folded/SKILL.md': '---\nname: folded\ndescription: >-\n  first line\n  second line\n---\nbody\n',
    'config/skills/literal/SKILL.md': '---\nname: literal\ndescription: |\n  one\n  two\n---\nbody\n',
    'config/skills/plain/SKILL.md': '---\nname: plain\ndescription: starts here\n  and continues\n---\nbody\n',
    'config/skills/quoted/SKILL.md': '---\nname: quoted\ndescription: "a: quoted value"\n---\nbody\n',
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const expected = {
    folded: 'folded: first line second line',
    literal: 'literal: one\ntwo\n',
    plain: 'plain: starts here and continues',
    quoted: 'quoted: a: quoted value',
  };
  for (const [name, text] of Object.entries(expected)) {
    const item = run.report.items.find((entry) => entry.kind === 'skill' && entry.name === name);
    assert.ok(item, name);
    assert.equal(item.tokens, countTokens(text), name);
  }
});

test('F5 S2 plugin servers and hooks in the flat .mcp.json form and in plugin.json are found', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { flat: true, manifest: true } },
    'config/plugins/installed_plugins.json': {
      version: 2,
      plugins: { flat: [{ scope: 'user', installPath: 'plugins/flat' }], manifest: [{ scope: 'user', installPath: 'plugins/manifest' }] },
    },
    'config/plugins/flat/.mcp.json': { 'flat-remote': { type: 'http', url: 'https://example.invalid/mcp' } },
    'config/plugins/manifest/.claude-plugin/plugin.json': {
      name: 'manifest',
      mcpServers: { 'manifest-remote': { type: 'sse', url: 'https://example.invalid/sse' } },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo manifest hook' }] }] },
    },
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const names = run.report.items.map((item) => `${item.kind}:${item.name}`);
  assert.ok(names.includes('mcp:flat-remote'), names.join(' '));
  assert.ok(names.includes('mcp:manifest-remote'), names.join(' '));
  const hook = run.report.items.find((item) => item.kind === 'hook' && item.source === 'plugin:manifest');
  assert.equal(hook.ran, true);
});

test('F5 S6 a plugin .mcp.json of an unknown shape fails closed', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { odd: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { odd: [{ installPath: 'plugins/odd' }] } },
    'config/plugins/odd/.mcp.json': { servers: 3 },
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 2);
  assert.match(run.stderr, /\.mcp\.json/u);
  assert.equal(run.report, null);
});

test('F14 S2 a plugin installed at user scope and for another project resolves to the user install', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { two: true } },
    'config/plugins/installed_plugins.json': {
      version: 2,
      plugins: { two: [
        { scope: 'project', projectPath: '/elsewhere', installPath: 'plugins/other' },
        { scope: 'user', installPath: 'plugins/user' },
      ] },
    },
    'config/plugins/user/skills/s/SKILL.md': '---\nname: user-install\ndescription: from the user install\n---\n',
    'config/plugins/other/skills/s/SKILL.md': '---\nname: other-install\ndescription: from another project\n---\n',
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const skills = run.report.items.filter((item) => item.kind === 'skill').map((item) => item.name);
  assert.deepEqual(skills, ['user-install']);
});

for (const mode of ['resources', 'blank']) {
  test(`F6 S3 a server whose initialize succeeded counts as started (${mode})`, async () => {
    const root = await makeFixture({ 'project/server.js': SERVER });
    await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
      mcpServers: { srv: { command: process.execPath, args: [path.join(root, 'project', 'server.js')], env: { MODE: mode } } },
    }));
    const run = await runCcStartup(root);
    assert.equal(run.code, 0, run.stderr);
    const server = run.report.items.find((item) => item.kind === 'mcp');
    assert.equal(server.ran, true, server.reason);
    assert.equal(server.tools, mode === 'resources' ? 0 : 1);
    assert.ok(run.report.cuts.time.some((cut) => cut.name === 'srv'));
  });
}

test('F7 S5 stdout names every hook or server that failed', async () => {
  const root = await makeFixture({});
  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings('no-such-command-ccs')));
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { broken: { command: 'no-such-server-ccs' } },
  }));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Failed \(not in the rankings\):/u);
  assert.match(run.stdout, /hook\s+no-such-command-ccs\s+user\s+exit 127: command not found/u);
  assert.match(run.stdout, /mcp\s+broken\s+user\s+\S/u);
});

test('F18 S6 a malformed run removes a stale report from --out', async () => {
  const root = await makeFixture({ 'config/settings.json': '{}\n' });
  const first = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(first.code, 0, first.stderr);
  await fs.writeFile(path.join(root, 'config', 'settings.json'), '{ not json');
  const out = first.outDir;
  const second = await runCcStartup(root, { args: ['--no-run', '--out', out] });
  assert.equal(second.code, 2);
  await assert.rejects(fs.access(path.join(out, 'cc-startup.json')));
  await assert.rejects(fs.access(path.join(out, 'cc-startup.html')));
});

test('F18 S1 --timeout-ms 0 and a missing --cwd exit 2', async () => {
  const root = await makeFixture({});
  const zero = await runCcStartup(root, { args: ['--timeout-ms', '0'] });
  assert.equal(zero.code, 2);
  const missing = path.join(root, 'no-such-project');
  const gone = await runCcStartup(root, { args: ['--cwd', missing] });
  assert.equal(gone.code, 2);
  assert.match(gone.stderr, /no-such-project/u);
  await assert.rejects(fs.access(missing), 'a missing --cwd must not be created');
});

test('F20 S7 the shareable HTML carries hook names, never full commands', async () => {
  const root = await makeFixture({});
  await fs.writeFile(path.join(root, 'config', 'settings.json'),
    JSON.stringify(hooksSettings('API_TOKEN=s3cret-value /bin/echo hi')));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.html.includes('echo'), 'vacuous-truth guard: the hook is on the chart');
  assert.ok(!run.html.includes('s3cret-value'));
  assert.match(run.html, /approximate/u);
});

test('D3 S6 a SessionStart matcher that is null or not a string fails closed', async () => {
  for (const matcher of [null, 7, ['startup']]) {
    const root = await makeFixture({
      'config/settings.json': { hooks: { SessionStart: [{ matcher, hooks: [{ type: 'command', command: 'echo x' }] }] } },
    });
    const run = await runCcStartup(root);
    assert.equal(run.code, 2, JSON.stringify(matcher));
    assert.match(run.stderr, /settings\.json/u);
    assert.equal(run.report, null);
  }
});

test('D4 S3 a reply without the jsonrpc 2.0 envelope is non-JSON-RPC output', async () => {
  const root = await makeFixture({
    'project/server.js': `
let b = '';
process.stdin.on('data', (c) => { b += c; let i;
  while ((i = b.indexOf('\\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
    if (m.id !== undefined) process.stdout.write(JSON.stringify({ id: m.id, result: { capabilities: { tools: {} }, tools: [] } }) + '\\n'); } });
`,
  });
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { bare: { command: process.execPath, args: [path.join(root, 'project', 'server.js')] } },
  }));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const server = run.report.items.find((item) => item.kind === 'mcp');
  assert.equal(server.ran, false);
  assert.equal(server.reason, 'non-JSON-RPC output');
});

test('D6 S2 all four settings files are read and a hook only in local settings runs', async () => {
  const sentinel = (name) => `echo ${name} >> "$CLAUDE_PROJECT_DIR/../ran.txt"`;
  const root = await makeFixture({
    'managed/managed-settings.json': hooksSettings(sentinel('managed')),
    'config/settings.json': hooksSettings(sentinel('user')),
    'project/.claude/settings.json': hooksSettings(sentinel('project')),
    'project/.claude/settings.local.json': hooksSettings(sentinel('local')),
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const settingsSources = run.report.sources.filter((source) => source.kind === 'settings');
  assert.deepEqual(settingsSources.map((source) => [source.source, source.present]),
    [['managed', true], ['user', true], ['project', true], ['local', true]]);
  const ran = (await fs.readFile(path.join(root, 'ran.txt'), 'utf8')).trim().split('\n').sort();
  assert.deepEqual(ran, ['local', 'managed', 'project', 'user']);
  assert.deepEqual(run.report.items.filter((item) => item.kind === 'hook').map((item) => item.source),
    ['managed', 'user', 'project', 'local']);
});
