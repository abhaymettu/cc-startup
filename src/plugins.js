import fs from 'node:fs/promises';
import path from 'node:path';
import { extractSessionHooks } from './settings.js';
import { isPlainObject, malformed, readJsonFile } from './util.js';

export async function loadPlugins({ configDir, enabledPlugins, cwd }) {
  const installedPath = path.join(configDir, 'plugins', 'installed_plugins.json');
  const installed = await readJsonFile(installedPath);
  const sources = [{
    kind: 'installed-plugins',
    source: 'user',
    path: installedPath,
    present: installed.present,
  }];
  const plugins = [];
  const hooks = [];
  const skippedHooks = [];

  const names = Object.entries(enabledPlugins)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
    .sort();

  for (const name of names) {
    const installPath = findInstallPath(installed.data, name, configDir, cwd);
    if (!installPath || !(await isDirectory(installPath))) {
      sources.push({
        kind: 'plugin',
        source: `plugin:${name}`,
        name,
        present: false,
        skipped: 'not installed',
      });
      continue;
    }

    const plugin = { name, installPath, mcpFiles: [] };
    const source = `plugin:${name}`;
    const manifestPath = path.join(installPath, '.claude-plugin', 'plugin.json');
    const manifest = await readJsonFile(manifestPath);
    sources.push({ kind: 'plugin-manifest', source, path: manifestPath, present: manifest.present });

    // Hooks: hooks/hooks.json, plus plugin.json `hooks` given inline or as a path.
    const hookFiles = [path.join(installPath, 'hooks', 'hooks.json')];
    const inlineHooks = [];
    if (manifest.present && manifest.data.hooks !== undefined) {
      const value = manifest.data.hooks;
      if (typeof value === 'string') hookFiles.push(resolveInPlugin(value, installPath, manifestPath, 'hooks'));
      else if (isPlainObject(value)) inlineHooks.push(value);
      else malformed(manifestPath, 'hooks is neither an object nor a path');
    }
    for (const hooksPath of [...new Set(hookFiles)]) {
      const hooksFile = await readJsonFile(hooksPath);
      sources.push({ kind: 'plugin-hooks', source, path: hooksPath, present: hooksFile.present });
      if (hooksFile.present) addHooks(hooksFile.data, hooksPath);
    }
    for (const value of inlineHooks) addHooks(value, manifestPath);

    function addHooks(data, file) {
      const hooksValue = Object.hasOwn(data, 'hooks') ? data.hooks : data;
      const extracted = extractSessionHooks(hooksValue, { file, source, pluginRoot: installPath });
      hooks.push(...extracted.hooks);
      skippedHooks.push(...extracted.skippedHooks);
    }

    // Servers: .mcp.json in either the `mcpServers` or the flat form, plus plugin.json `mcpServers`.
    const mcpPaths = [path.join(installPath, '.mcp.json')];
    if (manifest.present && manifest.data.mcpServers !== undefined) {
      const value = manifest.data.mcpServers;
      if (typeof value === 'string') mcpPaths.push(resolveInPlugin(value, installPath, manifestPath, 'mcpServers'));
      else if (isPlainObject(value)) plugin.mcpFiles.push({ file: manifestPath, data: { mcpServers: value } });
      else malformed(manifestPath, 'mcpServers is neither an object nor a path');
    }
    for (const mcpPath of [...new Set(mcpPaths)]) {
      const mcpFile = await readJsonFile(mcpPath);
      sources.push({ kind: 'plugin-mcp', source, path: mcpPath, present: mcpFile.present });
      if (mcpFile.present) plugin.mcpFiles.push({ file: mcpPath, data: normalizeMcp(mcpFile.data, mcpPath) });
    }
    // plugin.json `skills` / `agents` (a path or a list of paths) add to the default directories.
    const manifestPaths = (key) => {
      if (!manifest.present || manifest.data[key] === undefined) return [];
      const value = manifest.data[key];
      const list = Array.isArray(value) ? value : [value];
      if (!list.every((entry) => typeof entry === 'string')) malformed(manifestPath, `${key} is neither a path nor a list of paths`);
      return list.map((entry) => resolveInPlugin(entry, installPath, manifestPath, key));
    };
    // Only a plugin.json skills path may be a single skill directory; the default skills/ holds skills/*/SKILL.md.
    const manifestSkills = manifestPaths('skills');
    plugin.skillsDirs = [...new Set([path.join(installPath, 'skills'), ...manifestSkills])];
    plugin.singleSkillDirs = new Set(manifestSkills);
    plugin.agentsDirs = [...new Set([path.join(installPath, 'agents'), ...manifestPaths('agents')])];
    plugins.push(plugin);
  }

  return { sources, plugins, hooks, skippedHooks };
}

function resolveInPlugin(value, installPath, manifestPath, key) {
  const expanded = value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/gu, installPath);
  const resolved = path.resolve(installPath, expanded);
  const relative = path.relative(installPath, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    malformed(manifestPath, `${key} path is outside the plugin`);
  }
  return resolved;
}

function normalizeMcp(data, file) {
  if (Object.hasOwn(data, 'mcpServers')) return data;
  const values = Object.values(data);
  const looksLikeServers = values.length > 0 && values.every((value) => isPlainObject(value)
    && (typeof value.command === 'string' || typeof value.url === 'string' || typeof value.type === 'string'));
  if (values.length === 0) return { mcpServers: {} };
  if (!looksLikeServers) malformed(file, 'neither an mcpServers object nor a map of servers');
  return { mcpServers: data };
}

// installed_plugins.json v2 can hold several installs of one plugin: one at user scope and
// others for specific projects. Use this project's install, else the user install.
function findInstallPath(data, name, configDir, cwd) {
  if (!isPlainObject(data) || !isPlainObject(data.plugins)) return null;
  const entries = (Array.isArray(data.plugins[name]) ? data.plugins[name] : []).filter(isPlainObject);
  if (entries.length === 0) return null;
  const forProject = entries.find((entry) => entry.projectPath && cwd && path.resolve(entry.projectPath) === path.resolve(cwd));
  const forUser = entries.find((entry) => !entry.projectPath && (entry.scope === undefined || entry.scope === 'user'));
  const first = forProject || forUser;
  if (!first) return null;
  if (!isPlainObject(first) || typeof first.installPath !== 'string' || first.installPath.length === 0) {
    return null;
  }
  return path.isAbsolute(first.installPath) ? first.installPath : path.resolve(configDir, first.installPath);
}

async function isDirectory(dir) {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}
