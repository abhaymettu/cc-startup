import path from 'node:path';
import { extractSessionHooks } from './settings.js';
import { isPlainObject, readJsonFile } from './util.js';

export async function loadPlugins({ configDir, enabledPlugins }) {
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
    const installPath = findInstallPath(installed.data, name, configDir);
    if (!installPath) {
      sources.push({
        kind: 'plugin',
        source: `plugin:${name}`,
        name,
        present: false,
        skipped: 'not installed',
      });
      continue;
    }

    const plugin = { name, installPath };
    const hooksPath = path.join(installPath, 'hooks', 'hooks.json');
    const hooksFile = await readJsonFile(hooksPath);
    sources.push({
      kind: 'plugin-hooks',
      source: `plugin:${name}`,
      path: hooksPath,
      present: hooksFile.present,
    });
    if (hooksFile.present) {
      const hooksValue = Object.hasOwn(hooksFile.data, 'hooks') ? hooksFile.data.hooks : hooksFile.data;
      const extracted = extractSessionHooks(hooksValue, {
        file: hooksPath,
        source: `plugin:${name}`,
        pluginRoot: installPath,
      });
      hooks.push(...extracted.hooks);
      skippedHooks.push(...extracted.skippedHooks);
    }

    const mcpPath = path.join(installPath, '.mcp.json');
    const mcpFile = await readJsonFile(mcpPath);
    sources.push({
      kind: 'plugin-mcp',
      source: `plugin:${name}`,
      path: mcpPath,
      present: mcpFile.present,
    });
    plugin.mcpPath = mcpPath;
    plugin.mcp = mcpFile.present ? mcpFile.data : null;
    plugin.skillsDir = path.join(installPath, 'skills');
    plugin.agentsDir = path.join(installPath, 'agents');
    plugins.push(plugin);
  }

  return { sources, plugins, hooks, skippedHooks };
}

function findInstallPath(data, name, configDir) {
  if (!isPlainObject(data) || !isPlainObject(data.plugins)) return null;
  const entries = data.plugins[name];
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const first = entries[0];
  if (!isPlainObject(first) || typeof first.installPath !== 'string' || first.installPath.length === 0) {
    return null;
  }
  return path.isAbsolute(first.installPath) ? first.installPath : path.resolve(configDir, first.installPath);
}
