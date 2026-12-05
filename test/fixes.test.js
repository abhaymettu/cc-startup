// Review round 1 findings, each a test that failed before its fix.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { countTokens } from '@anthropic-ai/tokenizer';
import { BIN, runCcStartup, TIMING_SLACK_MS } from './helpers.js';

async function makeFixture(files) {
  const root = path.join(await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ccs-fix-'))), 'fixture');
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

test('C98 F2 S3 a hook that backgrounds a process is timed to its own exit and the process is left alone', async () => {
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

test('C12 F1 S3 Ctrl-C kills every hook and server it started', async () => {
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

test('C30 F3 S2 an @import that names a directory is skipped, not a fatal error', async () => {
  const root = await makeFixture({ 'project/CLAUDE.md': 'See @docs for more.\n', 'project/docs/a.md': 'x\n' });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const imported = run.report.items.find((item) => item.kind === 'memory' && item.name === '@docs');
  assert.equal(imported.skipped, 'not a file');
  assert.equal(imported.tokens, 0);
});

test('C96 F4 S2 skill descriptions in YAML block and multi-line forms count their whole text', async () => {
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

test('C21 F5 S2 plugin servers and hooks in the flat .mcp.json form and in plugin.json are found', async () => {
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

test('C21 C60 F5 S6 a plugin .mcp.json of an unknown shape fails closed', async () => {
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

test('C20 F14 S2 a plugin installed at user scope and for another project resolves to the user install', async () => {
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
  test(`C99 C47 F6 S3 a server whose initialize succeeded counts as started (${mode})`, async () => {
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

test('C59 F7 S5 stdout names every hook or server that failed', async () => {
  const root = await makeFixture({});
  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings('no-such-command-ccs')));
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { broken: { command: 'no-such-server-ccs' } },
  }));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Failed \(not in the rankings\):/u);
  assert.match(run.stdout, /hook\s+SessionStart hook 1.1\s+user\s+exit 127: command not found/u);
  assert.match(run.stdout, /mcp\s+broken\s+user\s+\S/u);
});

test('C60 F18 S6 a malformed run removes a stale report from --out', async () => {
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

test('C95 F18 S1 --timeout-ms 0 and a missing --cwd exit 2', async () => {
  const root = await makeFixture({});
  const zero = await runCcStartup(root, { args: ['--timeout-ms', '0'] });
  assert.equal(zero.code, 2);
  const missing = path.join(root, 'no-such-project');
  const gone = await runCcStartup(root, { args: ['--cwd', missing] });
  assert.equal(gone.code, 2);
  assert.match(gone.stderr, /no-such-project/u);
  await assert.rejects(fs.access(missing), 'a missing --cwd must not be created');
});

test('C101 F20 S7 the shareable HTML carries hook names, never full commands', async () => {
  const root = await makeFixture({});
  await fs.writeFile(path.join(root, 'config', 'settings.json'),
    JSON.stringify(hooksSettings('API_TOKEN=s3cret-value /bin/echo hi')));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.html.includes('echo'), 'vacuous-truth guard: the hook is on the chart');
  assert.ok(!run.html.includes('s3cret-value'));
  assert.match(run.html, /approximate/u);
});

test('C62 D3 S6 a SessionStart matcher that is null or not a string fails closed', async () => {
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

test('C48 D4 S3 a reply without the jsonrpc 2.0 envelope is non-JSON-RPC output', async () => {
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

test('C14 C15 D6 S2 all four settings files are read and a hook only in local settings runs', async () => {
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

// Review round 2.
// A synchronous spawn loop stamps every exit after the last spawn, so the fast hook's end would
// come after every later start. Ordering, not a fixed bound, so a loaded machine cannot flake it.
for (const where of ['hooks', 'servers']) {
  test(`C97 R1 V10 S3 a fast hook ends before the last of 40 later ${where} starts`, async () => {
    const root = await makeFixture({ 'project/idle.js': 'setTimeout(() => {}, 5000);\n' });
    const commands = ['true'];
    const mcpServers = {};
    for (let i = 0; i < 40; i += 1) {
      if (where === 'hooks') commands.push(`sleep 2 # ${i}`);
      else mcpServers[`idle${i}`] = { command: process.execPath, args: [path.join(root, 'project', 'idle.js')] };
    }
    await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings(...commands)));
    await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({ mcpServers }));
    const run = await runCcStartup(root, { args: ['--timeout-ms', '4000'], timeoutMs: 60000 });
    assert.equal(run.code, 0, run.stderr);
    const fast = run.report.items.find((item) => item.kind === 'hook' && item.command === 'true');
    assert.equal(fast.ran, true);
    const others = run.report.items.filter((item) => item !== fast && (item.kind === 'hook' || item.kind === 'mcp') && typeof item.startMs === 'number');
    assert.equal(others.length, 40, 'vacuous-truth guard: all 40 later spawns were measured');
    const lastStart = Math.max(...others.map((item) => item.startMs));
    assert.ok(fast.endMs < lastStart, `fast hook ended at ${fast.endMs}, last later start at ${lastStart}`);
  });
}

test('C21 R2 S2 plugin.json skills and agents paths are scanned', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { deep: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { deep: [{ installPath: 'plugins/deep' }] } },
    'config/plugins/deep/.claude-plugin/plugin.json': { name: 'deep', skills: ['./skills/group', './one-skill'], agents: './more-agents' },
    'config/plugins/deep/skills/group/a/SKILL.md': '---\nname: grouped-a\ndescription: in a group dir\n---\n',
    'config/plugins/deep/one-skill/SKILL.md': '---\nname: single\ndescription: a single skill dir\n---\n',
    'config/plugins/deep/more-agents/helper.md': '---\nname: helper\ndescription: an agent\n---\n',
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  const names = run.report.items.filter((item) => item.source === 'plugin:deep').map((item) => `${item.kind}:${item.name}`).sort();
  assert.deepEqual(names, ['agent:helper', 'skill:grouped-a', 'skill:single']);
});

const TOOLS_FAIL_SERVER = (mode) => `
let b = '';
process.stdin.on('data', (c) => { b += c; let i;
  while ((i = b.indexOf('\\n')) >= 0) { const m = JSON.parse(b.slice(0, i)); b = b.slice(i + 1);
    const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
    if (m.method === 'initialize') {
      send({ method: 'ping', id: 2 });
      send({ id: m.id, result: { capabilities: { tools: {} } } });
    } else if (m.method === 'tools/list') {
      if (${JSON.stringify(mode)} === 'error') send({ id: m.id, error: { code: -1, message: 'boom' } });
      else process.exit(3);
    } } });
`;

for (const mode of ['error', 'exit']) {
  test(`C100 C59 C66 R3 S3 a tools/list ${mode} after initialize keeps ran true with a visible note`, async () => {
    const root = await makeFixture({ 'project/server.js': TOOLS_FAIL_SERVER(mode) });
    await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
      mcpServers: { half: { command: process.execPath, args: [path.join(root, 'project', 'server.js')] } },
    }));
    const run = await runCcStartup(root);
    assert.equal(run.code, 0, run.stderr);
    const server = run.report.items.find((item) => item.kind === 'mcp');
    assert.equal(server.ran, true, server.reason);
    assert.match(server.note, /^tools\/list: /u);
    assert.match(run.stdout, /half.*tools\/list: /u, 'the note is on stdout');
    assert.match(run.html, /tools\/list: /u, 'the note is in the chart');
  });
}

test('C12 C46 R3 S3 Ctrl-C and a timeout kill the whole process group, grandchildren included', async () => {
  const root = await makeFixture({});
  const pidA = path.join(root, 'a.pid');
  const pidB = path.join(root, 'b.pid');
  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings(
    `sh -c 'echo $$ > "${pidA}"; exec sleep 40'; true`,
  )));
  const child = spawn(process.execPath, [BIN, '--cwd', path.join(root, 'project'), '--config-dir', path.join(root, 'config'),
    '--out', path.join(root, 'out')], { env: { PATH: process.env.PATH, HOME: root, CC_STARTUP_MANAGED_DIR: path.join(root, 'managed') }, stdio: 'ignore' });
  let pid = null;
  for (let i = 0; i < 50 && !pid; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    pid = Number((await fs.readFile(pidA, 'utf8').catch(() => '')).trim()) || null;
  }
  assert.ok(pid && alive(pid), 'vacuous-truth guard: the grandchild started');
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGINT');
  await exited;
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!alive(pid), 'grandchild survived Ctrl-C');

  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings(
    `sh -c 'echo $$ > "${pidB}"; exec sleep 40'; true`,
  )));
  const run = await runCcStartup(root, { args: ['--timeout-ms', '500'] });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.report.items.find((item) => item.kind === 'hook').reason, 'timeout');
  const pid2 = Number((await fs.readFile(pidB, 'utf8')).trim());
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!alive(pid2), 'grandchild survived the timeout');
});

test('C57 R3 S5 equal time cuts break ties by id ascending', async () => {
  const { computeCuts } = await import('../src/report.js');
  const items = ['hook:user:b', 'hook:user:a', 'hook:user:c'].map((id) => ({ id, kind: 'hook', ran: true, startMs: 0, endMs: 5, name: id, source: 'user' }));
  assert.deepEqual(computeCuts(items).time.map((cut) => cut.id), ['hook:user:a', 'hook:user:b', 'hook:user:c']);
});

test('C42 C35 R3 V6 S3 servers and hooks run with the project directory as cwd', async () => {
  const root = await makeFixture({
    'project/server.js': `require('fs').writeFileSync(require('path').join(__dirname, '..', 'server-cwd.txt'), process.cwd()); setTimeout(() => {}, 5000);\n`,
  });
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { where: { command: process.execPath, args: [path.join(root, 'project', 'server.js')] } },
  }));
  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings(`pwd > "${path.join(root, 'hook-cwd.txt')}"`)));
  // Launch from a directory other than the project, so only the spawn cwd can make this pass.
  const run = await runCcStartup(root, { args: ['--timeout-ms', '800'], processCwd: root });
  assert.equal(run.code, 0, run.stderr);
  const project = await fs.realpath(path.join(root, 'project'));
  assert.equal(await fs.realpath(await fs.readFile(path.join(root, 'server-cwd.txt'), 'utf8')), project);
  assert.equal(await fs.realpath((await fs.readFile(path.join(root, 'hook-cwd.txt'), 'utf8')).trim()), project);
});

test('C81 C101 R4 S7 a hook name never falls back to raw command text', async () => {
  const { hookLabel } = await import('../src/settings.js');
  assert.equal(hookLabel('API_KEY=sk-secret-123'), 'hook');
  assert.equal(hookLabel(''), 'hook');
});

test('C82 C83 R4 S2 hooks dedupe per plugin root and files dedupe per kind', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { p1: true, p2: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { p1: [{ installPath: 'plugins/p1' }], p2: [{ installPath: 'plugins/p2' }] } },
    'config/plugins/p1/hooks/hooks.json': hooksSettings('echo "$CLAUDE_PLUGIN_ROOT"'),
    'config/plugins/p2/hooks/hooks.json': hooksSettings('echo "$CLAUDE_PLUGIN_ROOT"'),
    'config/agents/shared.md': '---\nname: shared\ndescription: an agent also imported\n---\n',
    'config/CLAUDE.md': 'See @agents/shared.md\n',
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.report.items.filter((item) => item.kind === 'hook' && item.ran === true).length, 2);
  assert.ok(run.report.items.some((item) => item.kind === 'agent' && item.name === 'shared' && item.tokens > 0));
  assert.ok(run.report.items.some((item) => item.kind === 'memory' && item.name === '@agents/shared.md' && item.tokens > 0));
});

test('C47 R4 S3 a server-initiated request does not break the handshake', async () => {
  const root = await makeFixture({ 'project/server.js': TOOLS_FAIL_SERVER('error').replace("send({ id: m.id, error: { code: -1, message: 'boom' } })", "send({ id: m.id, result: { tools: [{ name: 'x', inputSchema: {} }] } })") });
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { pinger: { command: process.execPath, args: [path.join(root, 'project', 'server.js')] } },
  }));
  const run = await runCcStartup(root);
  const server = run.report.items.find((item) => item.kind === 'mcp');
  assert.equal(server.ran, true, server.reason);
  assert.equal(server.tools, 1, server.note);
});

test('C96 V1 YAML scalars parse to the exact strings YAML defines', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\nbody\n`).description;
  assert.equal(desc('|+\n  a\n\n\n'), 'a\n\n\n');
  assert.equal(desc('|\n  a\n\n\n'), 'a\n');
  assert.equal(desc('|-\n  a\n  b\n\n'), 'a\nb');
  assert.equal(desc(">\n  a\n  b\n\n  c\n    more\n  d\n"), 'a b\nc\n  more\nd\n');
  assert.equal(desc(">+\n  a\n\n"), 'a\n\n');
  assert.equal(desc("'it''s here'\n"), "it's here");
  assert.equal(desc('"a\\nb \\"q\\" \\\\ \\tz"\n'), 'a\nb "q" \\ \tz');
  assert.equal(desc('"quoted" # trailing\n'), 'quoted');
  assert.equal(desc('plain words # a comment\n'), 'plain words');
  assert.equal(desc('plain#hash stays\n'), 'plain#hash stays');
  assert.equal(desc('first line\n  second line # c\n'), 'first line second line');
});

test('C86 C87 C104 C105 V2 token rows label their top items and show token-only cuts as ghosts', async () => {
  const root = await makeFixture({
    'config/CLAUDE.md': `${'big user memory words '.repeat(400)}\n`,
    'project/CLAUDE.md': 'small project memory\n',
    'config/skills/tiny/SKILL.md': '---\nname: tiny\ndescription: a tiny skill\n---\n',
  });
  const run = await runCcStartup(root, { args: ['--what-if', '1'] });
  assert.equal(run.code, 0, run.stderr);
  const cut = run.report.whatIf.removed.union;
  const cutItem = run.report.items.find((item) => item.id === cut[0]);
  assert.equal(cutItem.kind, 'memory');
  const before = run.html.slice(run.html.indexOf('id="view-before"'), run.html.indexOf('id="view-after"'));
  const after = run.html.slice(run.html.indexOf('id="view-after"'));
  // Visible text, not only a title attribute.
  assert.match(before, new RegExp(`<span class="items">[^<]*${cutItem.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(before, /<span class="items">[^<]*tiny/);
  assert.match(after, new RegExp(`<s class="ghost">cut: ${cutItem.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [0-9,]+</s>`));
  assert.match(after, /class="seg ghost"/);
});

test('C81 V3 a hook name skips redirect targets', async () => {
  const { hookLabel } = await import('../src/settings.js');
  assert.equal(hookLabel('echo hi > out.sh'), 'echo');
  assert.equal(hookLabel('node run.js >> log.sh 2> err.py'), 'run.js');
  assert.equal(hookLabel('cat < in.sh'), 'cat');
});

test('C22 C103 V4 a plugin whose installPath does not exist is skipped as not installed', async () => {
  const root = await makeFixture({
    'config/settings.json': { enabledPlugins: { gone: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { gone: [{ installPath: 'plugins/gone' }] } },
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const source = run.report.sources.find((item) => item.source === 'plugin:gone' && item.kind === 'plugin');
  assert.equal(source?.skipped, 'not installed');
});

test('C66 V5 all remote servers share one timeline row naming them', async () => {
  const root = await makeFixture({});
  await fs.writeFile(path.join(root, 'config', '.claude.json'), JSON.stringify({
    mcpServers: { alpha: { type: 'http', url: 'https://a.invalid' }, beta: { type: 'sse', url: 'https://b.invalid' } },
  }));
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const before = run.html.slice(run.html.indexOf('id="view-before"'));
  assert.equal((before.match(/<span class="name">2 remote<\/span>/g) || []).length, 1);
  assert.match(before, /not measured: alpha, beta/);
});

test('C94 V7 the tokenizer is built once however many items are counted', async () => {
  const tokens = await import('../src/tokens.js');
  for (let i = 0; i < 50; i += 1) tokens.countTokens(`sample ${i}`);
  assert.equal(tokens.tokenizerBuilds(), 1);
});

test('C96 V8 multi-line quoted scalars fold as YAML does', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  assert.equal(desc('"escaped\\\n  cont"\n'), 'escapedcont');
  assert.equal(desc('"one\n  two\n\n  three"\n'), 'one two\nthree');
  assert.equal(desc("'one\n  two\n\n  three'\n"), 'one two\nthree');
});

test('C60 V9 a failed cleanup never turns malformed input into exit 1', async (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip('root ignores directory modes');
  const root = await makeFixture({ 'config/settings.json': '{not json' });
  const out = path.join(root, 'out');
  await fs.mkdir(out);
  await fs.writeFile(path.join(out, 'cc-startup.json'), '{}');
  await fs.chmod(out, 0o500);
  try {
    const run = await runCcStartup(root, { args: ['--out', out] });
    assert.equal(run.code, 2, run.stderr);
    assert.match(run.stderr, /stale report/);
  } finally {
    await fs.chmod(out, 0o700);
  }
});

test('C96 V11 more YAML forms match PyYAML', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  assert.equal(desc('>\n  a\n\n    more\n  b\n'), 'a\n\n  more\nb\n');
  assert.equal(desc('"x\\x41\\u00e9y"\n'), 'xAéy');
  assert.equal(desc('plain one\n  two\n\n  three\n'), 'plain one two\nthree');
});

test('C21 V12 plugin.json agents may name a single file, and a non-path value exits 2', async () => {
  const base = {
    'config/settings.json': { enabledPlugins: { p: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { p: [{ installPath: 'plugins/p' }] } },
    'config/plugins/p/extra/solo.md': '---\nname: solo\ndescription: one agent file\n---\n',
  };
  const ok = await makeFixture({ ...base, 'config/plugins/p/.claude-plugin/plugin.json': { name: 'p', agents: './extra/solo.md' } });
  const run = await runCcStartup(ok);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.report.items.some((item) => item.kind === 'agent' && item.name === 'solo' && item.tokens > 0));
  for (const bad of [{ skills: 5 }, { agents: ['./a', 7] }]) {
    const root = await makeFixture({ ...base, 'config/plugins/p/.claude-plugin/plugin.json': { name: 'p', ...bad } });
    const failed = await runCcStartup(root);
    assert.equal(failed.code, 2, JSON.stringify(bad));
    assert.match(failed.stderr, /plugin\.json/);
  }
});

test('C86 C87 C104 C105 V13 token rows show 3 names then +N more, cut counts, and after-view ran counts', async () => {
  const files = { 'config/CLAUDE.md': `${'big memory '.repeat(500)}\n` };
  // Distinct sizes: s5 largest, s1 smallest, so the top 3 are s5, s4, s3 in that order.
  ['s1', 's2', 's3', 's4', 's5'].forEach((n, i) => { files[`config/skills/${n}/SKILL.md`] = `---\nname: ${n}\ndescription: ${'word '.repeat((i + 1) * 10)}\n---\n`; });
  const root = await makeFixture(files);
  await fs.writeFile(path.join(root, 'config', 'settings.json'), JSON.stringify(hooksSettings('sleep 0.3', 'true')));
  const run = await runCcStartup(root, { args: ['--what-if', '1'] });
  assert.equal(run.code, 0, run.stderr);
  const before = run.html.slice(run.html.indexOf('id="view-before"'), run.html.indexOf('id="view-after"'));
  const after = run.html.slice(run.html.indexOf('id="view-after"'));
  const skillLine = before.match(/<span class="items">([^<]*s[1-5] [^<]*)<\/span>/u)[1];
  assert.deepEqual(skillLine.match(/\bs[1-5](?= \d)/gu), ['s5', 's4', 's3'], skillLine);
  assert.match(skillLine, /\+2 more$/u);
  assert.match(after, />0 items, 1 cut<\/span>/u);
  // The sleep hook is the top time cut, so the after view counts one hook ran, the before view two.
  assert.match(before, /<b>2 \/ 0<\/b>/u);
  assert.match(after, /<b>1 \/ 0<\/b>/u);
});

test('C69 V14 a dollar sign in a cut item name does not corrupt the markup', async () => {
  const { renderHtml } = await import('../src/html.js');
  const item = { id: 'memory:user:$&$`x', kind: 'memory', name: "$&$`$'x", source: 'user', tokens: 50, bytes: 100 };
  const report = {
    cwd: '/p', items: [item], totals: { wallMs: 0, tokens: 50 }, cuts: { time: [], token: [], plugin: [] },
    whatIf: { n: 1, removed: { union: [item.id] }, totals: { wallMs: 0, tokens: 0 } },
    tokenizer: '@anthropic-ai/tokenizer@0.0.4',
  };
  const html = renderHtml(report);
  const after = html.slice(html.indexOf('id="view-after"'));
  assert.ok(after.includes('<s class="ghost">cut: $&amp;$`$&#39;x 50</s></span><span></span></div>') || after.includes("<s class=\"ghost\">cut: $&amp;$`$'x 50</s></span><span></span></div>"), after.slice(0, 2000));
});

test('C81 V15 hook labels: clobber redirects, digits glued to a word, inline interpreter code', async () => {
  const { hookLabel } = await import('../src/settings.js');
  assert.equal(hookLabel('cmd >| f.sh'), 'cmd');
  assert.equal(hookLabel('foo2>err.sh'), 'foo2');
  assert.equal(hookLabel("node -e 'TOKEN=abc123 run()'"), 'node');
  assert.equal(hookLabel('python3 -c "print(1)"'), 'python3');
});

test('C81 C101 V16 hook labels lex shell quoting, so quoted code and values never become a name', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ["node -e 'console.log('\\''skliveABCXY'\\'')'", 'node'],
    ["KEY='secret words here' ./run-me.sh", 'run-me.sh'],
    ["API_TOKEN=\"a b c\" tool --flag", 'tool'],
    ["bash -c 'tool __internal start'", 'tool'],
    ["python3 -c \"import os; print('SECRETX')\" && notify", 'notify'],
    ['echo "quoted words" 2>&1 | cat', 'echo'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
  for (const [command] of cases) assert.ok(!/skliveABCXY|secret|SECRETX/u.test(hookLabel(command)), command);
});

test('C96 V17 YAML block indentation indicators keep the extra indent', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  assert.equal(desc('|2\n    foo\n'), '  foo\n');
  assert.equal(desc('|1+\n  foo\n\n'), ' foo\n\n');
  assert.equal(desc('>-2\n    a\n   b\n'), '  a\n b');
});

test('C81 C101 V18 interpreter arguments, combined flags, heredocs and fd redirects never become a name', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ['node -e sekrit', 'node'],
    ["node -pe 'sekrit'", 'node'],
    ['perl -pe "s/a/b/" f.txt', 'perl'],
    ["python3 -W ignore -c 'x'", 'python3'],
    ['python3 -m sekritmod', 'python3'],
    ['python3 /x/hooks/check.py', 'check.py'],
    ['cmd >& file.sh', 'cmd'],
    ['bash <<EOF\nsekritword\nEOF', 'bash'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
});

test('C81 C101 V19 sh -c positional parameters are data, never a name', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    [`sh -c 'printf %s "$1"' sh 'skliveABCXY'`, 'printf'],
    [`bash -c 'run.sh "$@"' bash skliveABCXY other`, 'run.sh'],
    [`sh -c 'printf x' sh skliveABCXY; tail -n1 log`, 'tail'],
    [`sh -c 'true' sh skliveABCXY && check.py`, 'check.py'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
  for (const [command] of cases) assert.ok(!hookLabel(command).includes('skliveABCXY'), command);
});

test('C96 V20 YAML whitespace-only lines deeper than the block indent are content', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  // Expected strings are PyYAML 6 output for the same documents.
  assert.equal(desc('|-1\n alpha beta\n     \n'), 'alpha beta\n    ');
  assert.equal(desc('|\n  a\n     \n'), 'a\n   \n');
  assert.equal(desc('|+1\n a\n   \n'), 'a\n  \n');
  assert.equal(desc('>1\n a\n   \n b\n'), 'a\n  \nb\n');
});

test('C81 C101 V21 line continuations, comments, wrapper flag values and durations never become a name', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ["FOO=1 \\\nnode -e 'process.exit(0)' skliveABCXY", 'node'],
    ['"a\\\nb" && check.py', 'check.py'],
    ["# warm cache\nnode -e 'x'", 'node'],
    ['run.sh # skliveABCXY', 'run.sh'],
    ['bash -e ./deploy.sh', 'deploy.sh'],
    ['env -u skliveCCCCC true', 'true'],
    ['exec -a skliveCCCCC worker', 'worker'],
    ['timeout -k 5s 10s warm', 'warm'],
    ['timeout 5s warm', 'warm'],
    ['uv run --with skliveCCCCC tool', 'tool'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
  for (const [command] of cases) assert.ok(!/sklive/u.test(hookLabel(command)), command);
});

test('C81 C101 C96 V22 clustered shell -c flags hide positional words; keep chomping on an all-blank block', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const { parseFrontmatter } = await import('../src/listings.js');
  for (const command of [`sh -ec 'printf %s "$1"' sh skliveABCXY`, `bash -lc 'true' x skliveABCXY`, `sh -xec 'true' sh skliveABCXY`]) {
    assert.ok(!hookLabel(command).includes('skliveABCXY'), command);
  }
  assert.equal(hookLabel(`bash -lc 'true' x skliveABCXY`), 'true');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  // PyYAML 6: '|+' then one blank line is "\n", two blank lines "\n\n"; clip and strip give "".
  assert.equal(desc('|+\n\n'), '\n');
  assert.equal(desc('|+\n\n\n'), '\n\n');
  assert.equal(desc('>+\n\n'), '\n');
  assert.equal(desc('|\n\n'), '');
  assert.equal(desc('|-\n\n'), '');
});

test('C81 C101 V23 only a command word or a script file names a hook, never an argument', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ['./scripts/run skliveABCXY', 'run'],
    [`$SHELL -c 'true "$1"' sh skliveDDDDD`, 'hook'],
    ['${TOOL} skliveDDDDD', 'hook'],
    ['"$HOME/bin/tool" skliveDDDDD', 'tool'],
    ['uv run tool skliveDDDDD', 'tool'],
    ['toString --check', 'toString'],
    ['constructor x', 'constructor'],
    ['"che\\\nck.py" arg', 'check.py'],
    [`sh -c 'true' sh skliveDDDDD\ncheck.py`, 'check.py'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
});

test('C96 V24 an explicit-indent keep block of blank lines keeps its line breaks', async () => {
  const { parseFrontmatter } = await import('../src/listings.js');
  const desc = (yaml) => parseFrontmatter(`---\nname: x\ndescription: ${yaml}---\n`).description;
  // PyYAML 6 output for the same documents.
  assert.equal(desc('|+1\n\n'), '\n');
  assert.equal(desc('|+1\n\n\n'), '\n\n');
  assert.equal(desc('>+2\n\n'), '\n');
  assert.equal(desc('|-1\n\n'), '');
  assert.equal(desc('|1\n\n'), '');
  assert.equal(desc('|+1\n   \n'), '  \n');
});

test('C81 C101 V25 an unknown wrapper flag ends naming, so its value never becomes a name', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ['uv run --index-url https://skliveABCXY@pypi.example.com mytool', 'uv'],
    ['npx --registry https://skliveABCXY@host pkg', 'npx'],
    ['uv run --env-file skliveABCXY tool', 'uv'],
    ['npx -y cowsay hi', 'cowsay'],
    ['uvx --quiet ruff check', 'ruff'],
    [`sh -ec 'env FOO=1 real-tool x'`, 'real-tool'],
    [`bash -euo pipefail -c 'real-tool --check'`, 'real-tool'],
    [`bash -O extglob -c 'real-tool'`, 'real-tool'],
    [`bash +e -c 'real-tool'`, 'real-tool'],
    ['bash --rcfile skliveABCXY -c real-tool', 'real-tool'],
    ['${X} skliveABCXY; tool', 'tool'],
    ['uv --weird skliveABCXY; tool', 'tool'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
});

test('C81 C101 V26 expansions stay inside one word and only space, tab and newline split words', async () => {
  const { hookLabel, shellWords } = await import('../src/settings.js');
  const cases = [
    ['uv run --with $((skliveABCXY + 1)) mytool', 'mytool'],
    ['env -u $(echo skliveABCXY) tool', 'tool'],
    ['env -u `echo skliveABCXY` tool', 'tool'],
    ['env -u ${A:-skliveABCXY x} tool', 'tool'],
    ['echo skliveABCXY', 'hook'],
    ['$(which python3) run.py', 'run.py'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
  assert.deepEqual(shellWords('a $((1 + (2))) "b c" `d e` x').map((t) => t.word), ['a', '$((1 + (2)))', 'b c', '`d e`', 'x']);
});

test('C81 C101 V27 a program label must be a real command, so no argument can reach the HTML', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const known = new Set(['tool', 'mytool', 'run.sh', 'bash', 'sh', 'env', 'timeout', 'uv']);
  const isCommand = (word) => known.has(word.split('/').pop());
  const cases = [
    ['bash -s skliveABCXY < install.sh', 'bash'],
    [`sh -s skliveABCXY <<'EOF'\necho\nEOF`, 'sh'],
    ['env -i bash -s skliveABCXY', 'env'],
    ['timeout 5 bash -es skliveABCXY', 'timeout'],
    ['env skliveNOTACOMMAND; tool', 'tool'],
    ['missing-tool-ccs --flag', 'hook'],
    ['timeout .5 tool', 'tool'],
    ['timeout infinity tool', 'tool'],
    ['env -- tool', 'tool'],
    ['bash --rcfile skliveABCXY run.sh', 'run.sh'],
    ['uv --python=3.12 mytool', 'mytool'],
    ['bash +o posix run.sh', 'run.sh'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command, 0, isCommand), label, command);
  // `-s` alone also hides the positional words, without the command check.
  assert.equal(hookLabel('bash -s skliveABCXY < install.sh'), 'bash');

  const root = await makeFixture({
    'project/.claude/settings.json': hooksSettings('bash -s skliveABCXY < install.sh', 'env -i skliveQQQQ --flag', 'node -e 1'),
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!/sklive/u.test(run.html), 'a hook argument reached the HTML');
  const names = run.report.items.filter((item) => item.kind === 'hook').map((item) => item.name).sort();
  assert.deepEqual(names, ['bash', 'env', 'node']);
});

test('C38 V28 a hook timeout above the timer ceiling does not fire at once', async () => {
  const root = await makeFixture({
    'project/.claude/settings.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'true', timeout: 3000000 }] }] } },
  });
  const run = await runCcStartup(root);
  assert.equal(run.code, 0, run.stderr);
  const hook = run.report.items.find((item) => item.kind === 'hook');
  assert.equal(hook.ran, true, JSON.stringify(hook));
});

test('C81 C101 V29 every label must resolve to a real file or command, else the hook is named by position', async () => {
  const root = await makeFixture({
    'project/.claude/settings.json': hooksSettings(
      'API_KEY="$(printf "svc skliveXA x")" ls',
      `bash -c 'ARGS=(--token skliveXB); ls "\${ARGS[@]}"'`,
      `$'it\\'s skliveXC b'`,
      '~/bin/tool.sh --x',
      './hooks/local.sh',
      '"$CLAUDE_PROJECT_DIR"/bin/check skliveXD',
      'no-such-command-ccs',
    ),
    'bin/tool.sh': '#!/bin/sh\n',
    'project/hooks/local.sh': '#!/bin/sh\n',
    'project/bin/check': '#!/bin/sh\n',
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!/sklive/u.test(run.html), 'a hook argument reached the HTML');
  const names = run.report.items.filter((item) => item.kind === 'hook').map((item) => item.name);
  assert.deepEqual(names, ['ls', 'ls', 'SessionStart hook 1.3', 'tool.sh', 'local.sh', 'check', 'SessionStart hook 1.7']);
});

test('C81 C101 V30 command -v and -V only query, and +o takes a value', async () => {
  const { hookLabel } = await import('../src/settings.js');
  const cases = [
    ['command -v skliveABCXY', 'command'],
    ['command -V skliveABCXY', 'command'],
    ['command -p tool', 'tool'],
    [`bash +o posix -c 'real-tool'`, 'real-tool'],
  ];
  for (const [command, label] of cases) assert.equal(hookLabel(command), label, command);
  const root = await makeFixture({
    'project/.claude/settings.json': hooksSettings('command -v ls skliveXE'),
  });
  const run = await runCcStartup(root, { args: ['--no-run'] });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.report.items.find((item) => item.kind === 'hook').name, 'command');
});

test('C81 C101 C59 C106 V31 no server error text, script-shaped argument, missing path or plugin hook argument reaches the HTML', async () => {
  const errorServer = `
process.stdin.on('data', (c) => {
  for (const line of String(c).split('\\n')) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'invalid api key skliveERR' } }) + '\\n');
  }
});
`;
  const root = await makeFixture({
    'project/.claude/settings.json': hooksSettings('mytool-ccs --token skliveTOKEN.js', '/opt/none-ccs/skliveSLASH --go'),
    'project/err-server.js': errorServer,
    'project/ok-server.js': SERVER,
    'config/.claude.json': {
      mcpServers: {
        echoer: { command: process.execPath, args: ['./err-server.js'] },
        ok: { command: process.execPath, args: ['./ok-server.js'] },
      },
    },
    'config/settings.json': { enabledPlugins: { leaky: true } },
    'config/plugins/installed_plugins.json': { version: 2, plugins: { leaky: [{ scope: 'user', installPath: 'plugins/leaky' }] } },
    'config/plugins/leaky/hooks/hooks.json': { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'skliveP1 --x' }] }] } },
  });
  // A timeout above the timer ceiling must not fire at once.
  const run = await runCcStartup(root, { args: ['--timeout-ms', '3000000000'] });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!/sklive/u.test(run.html), 'server error text or a hook argument reached the HTML');
  assert.ok(!/sklive/u.test(run.stdout), 'server error text or a hook argument reached stdout');
  const echoer = run.report.items.find((item) => item.kind === 'mcp' && item.name === 'echoer');
  assert.equal(echoer.reason, 'error response -32000');
  assert.equal(run.report.items.find((item) => item.kind === 'mcp' && item.name === 'ok').ran, true);
  const hooks = run.report.items.filter((item) => item.kind === 'hook').map((item) => `${item.source}:${item.name}`).sort();
  assert.deepEqual(hooks, ['plugin:leaky:SessionStart hook 1.1', 'project:SessionStart hook 1.1', 'project:SessionStart hook 1.2']);
});

test('C81 C101 V32 quoted $ and ~ stay literal and relative PATH entries resolve from the hook cwd', async () => {
  const root = await makeFixture({
    'project/.claude/settings.json': hooksSettings(
      `bash -c "ARGS=('\\$HOME/bin/skliveQA'); printf x"`,
      `'~/bin/skliveQB.sh'`,
      'skliveRELPATH --x',
    ),
    'bin/skliveQA': '#!/bin/sh\n',
    'bin/skliveQB.sh': '#!/bin/sh\n',
    'launcher/rel/skliveRELPATH': '#!/bin/sh\n',
  });
  await fs.chmod(path.join(root, 'launcher/rel/skliveRELPATH'), 0o755);
  const run = await runCcStartup(root, {
    args: ['--no-run'],
    processCwd: path.join(root, 'launcher'),
    extraEnv: { PATH: `rel${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!/sklive/u.test(run.html), 'a quoted path or a launcher-relative PATH entry named a hook');
});
