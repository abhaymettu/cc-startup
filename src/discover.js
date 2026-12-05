import fs from 'node:fs';
import path from 'node:path';
import { discoverListings } from './listings.js';
import { discoverMemory } from './memory.js';
import { loadPlugins } from './plugins.js';
import { loadSettings, relabelHooks } from './settings.js';
import {
  assignStableIds,
  claudeJsonPath,
  isPlainObject,
  malformed,
  readJsonFile,
} from './util.js';

export async function discoverAll({ cwd, configDir, managedDir, home }) {
  const settings = await loadSettings({ configDir, cwd, managedDir });
  const pluginResult = await loadPlugins({
    configDir,
    enabledPlugins: settings.enabledPlugins,
    cwd,
  });
  const memory = await discoverMemory({ configDir, cwd, managedDir, home });
  const listings = await discoverListings({
    configDir,
    cwd,
    plugins: pluginResult.plugins,
  });
  const mcp = await discoverMcp({
    cwd,
    configDir,
    home,
    settings,
    plugins: pluginResult.plugins,
  });

  // Claude Code runs an identical hook command once, and loads a file reached by two paths
  // (symlinks, or HOME's .claude seen as both user and project) once.
  relabelHooks([...settings.hooks, ...pluginResult.hooks], { cwd });
  const [runnableHooks, duplicateHooks] = dedupe([...settings.hooks, ...pluginResult.hooks], (hook) => `${hook.pluginRoot || ''}\0${hook.command}`);
  const skippedHooks = [...settings.skippedHooks, ...pluginResult.skippedHooks, ...duplicateHooks];
  const [files, duplicateFiles] = dedupe([...memory.items, ...listings.items], (item) => (item.path ? `${item.kind}\0${realPath(item.path)}` : undefined));
  const items = [
    ...files,
    ...duplicateFiles,
    ...skippedHooks,
    ...mcp.skippedItems,
    ...runnableHooks,
    ...mcp.servers,
  ];
  assignStableIds(items);

  return {
    items,
    hooks: runnableHooks,
    servers: mcp.servers,
    sources: [
      ...settings.sources,
      ...pluginResult.sources,
      ...mcp.sources,
    ],
  };
}

function dedupe(list, keyOf) {
  const seen = new Map();
  const kept = [];
  const dropped = [];
  for (const item of list) {
    const key = keyOf(item);
    if (key === undefined || !seen.has(key)) {
      if (key !== undefined) seen.set(key, item);
      kept.push(item);
      continue;
    }
    const first = seen.get(key);
    dropped.push({
      kind: item.kind,
      source: item.source,
      name: item.name,
      ...(item.path ? { path: item.path } : {}),
      ...(item.command ? { command: item.command } : {}),
      skipped: 'duplicate',
      note: `same as ${first.source} ${first.name}`,
      bytes: 0,
      tokens: 0,
    });
  }
  return [kept, dropped];
}

function realPath(file) {
  if (typeof file !== 'string') return undefined;
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

async function discoverMcp({ cwd, configDir, home, settings, plugins }) {
  const sources = [];
  const candidates = [];

  for (const plugin of plugins) {
    for (const { file, data } of plugin.mcpFiles) {
      candidates.push(...serverCandidates(data, {
        file,
        source: `plugin:${plugin.name}`,
        scope: 'plugin',
        scopeRank: 0,
        pluginRoot: plugin.installPath,
      }));
    }
  }

  const userPath = claudeJsonPath(configDir, home);
  const userFile = await readJsonFile(userPath);
  sources.push({
    kind: 'mcp-user',
    source: 'user',
    path: userPath,
    present: userFile.present,
  });
  if (userFile.present) {
    candidates.push(...serverCandidates(userFile.data, {
      file: userPath,
      source: 'user',
      scope: 'user',
      scopeRank: 1,
    }));
    const projectEntry = isPlainObject(userFile.data.projects) ? userFile.data.projects[cwd] : null;
    if (isPlainObject(projectEntry)) {
      candidates.push(...serverCandidates(projectEntry, {
        file: userPath,
        source: 'local',
        scope: 'local',
        scopeRank: 3,
      }));
    }
  }

  const projectPath = path.join(cwd, '.mcp.json');
  const projectFile = await readJsonFile(projectPath);
  sources.push({
    kind: 'mcp-project',
    source: 'project',
    path: projectPath,
    present: projectFile.present,
  });
  if (projectFile.present) {
    const projectCandidates = serverCandidates(projectFile.data, {
      file: projectPath,
      source: 'project',
      scope: 'project',
      scopeRank: 2,
    });
    const enabled = new Set(settings.enabledMcpjsonServers);
    const disabled = new Set(settings.disabledMcpjsonServers);
    for (const candidate of projectCandidates) {
      if (disabled.has(candidate.name)) continue;
      if (!settings.enableAllProjectMcpServers && !enabled.has(candidate.name)) continue;
      candidates.push(candidate);
    }
  }

  const byName = new Map();
  const losers = [];
  for (const candidate of candidates) {
    const existing = byName.get(candidate.name);
    if (!existing) {
      byName.set(candidate.name, candidate);
      continue;
    }
    if (candidate.scopeRank >= existing.scopeRank) {
      losers.push({ loser: existing, winner: candidate });
      byName.set(candidate.name, candidate);
    } else {
      losers.push({ loser: candidate, winner: existing });
    }
  }

  const skippedItems = losers.map(({ loser, winner }) => skippedServerItem(loser, 'shadowed', {
    shadowedBy: `${winner.source}:${winner.name}`,
  }));
  const servers = [];
  for (const server of byName.values()) {
    if (server.type === 'http' || server.type === 'sse') {
      skippedItems.push(skippedServerItem(server, 'not measured: remote'));
    } else if (server.type !== 'stdio') {
      skippedItems.push(skippedServerItem(server, 'unsupported type'));
    } else {
      servers.push(serverToItem(server));
    }
  }

  return { sources, servers, skippedItems };
}

function serverCandidates(data, { file, source, scope, scopeRank, pluginRoot = null }) {
  if (data.mcpServers === undefined) return [];
  if (!isPlainObject(data.mcpServers)) malformed(file, 'mcpServers is not an object');
  return Object.entries(data.mcpServers).map(([name, value]) => makeServerCandidate(name, value, {
    file,
    source,
    scope,
    scopeRank,
    pluginRoot,
  }));
}

function makeServerCandidate(name, value, { file, source, scope, scopeRank, pluginRoot }) {
  const server = isPlainObject(value) ? value : {};
  const type = server.type === undefined ? 'stdio' : server.type;
  if (type === 'stdio' && typeof server.command !== 'string') {
    malformed(file, `stdio server "${name}" has no string command`);
  }
  if (server.args !== undefined && !Array.isArray(server.args)) {
    malformed(file, `server "${name}" args is not an array`);
  }
  if (server.env !== undefined && !isPlainObject(server.env)) {
    malformed(file, `server "${name}" env is not an object`);
  }

  const expansionEnv = { ...process.env };
  if (pluginRoot) expansionEnv.CLAUDE_PLUGIN_ROOT = pluginRoot;
  const expand = (input) => expandVariables(input, expansionEnv, file, name);
  const command = typeof server.command === 'string' ? expand(server.command) : undefined;
  const args = Array.isArray(server.args)
    ? server.args.map((arg) => expand(String(arg)))
    : [];
  const env = {};
  if (isPlainObject(server.env)) {
    for (const [key, envValue] of Object.entries(server.env)) {
      if (typeof envValue !== 'string') {
        malformed(file, `server "${name}" env "${key}" is not a string`);
      }
      env[key] = expand(envValue);
    }
  }

  return {
    kind: 'mcp',
    source,
    scope,
    scopeRank,
    name,
    type,
    command,
    args,
    env,
    configFile: file,
    pluginRoot,
  };
}

function expandVariables(value, env, file, serverName) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu, (full, name, fallback) => {
    if (env[name] !== undefined) return env[name];
    if (fallback !== undefined) return fallback;
    malformed(file, `server "${serverName}" references unset environment variable ${name}`);
    return full;
  });
}

function skippedServerItem(server, skipped, extra = {}) {
  return {
    kind: 'mcp',
    source: server.source,
    name: server.name,
    command: server.command,
    skipped,
    bytes: 0,
    tokens: 0,
    configFile: server.configFile,
    ...extra,
  };
}

function serverToItem(server) {
  return {
    kind: 'mcp',
    source: server.source,
    name: server.name,
    command: server.command,
    args: server.args,
    env: server.env,
    bytes: 0,
    tokens: 0,
    configFile: server.configFile,
    pluginRoot: server.pluginRoot,
  };
}
