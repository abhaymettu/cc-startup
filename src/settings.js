import path from 'node:path';
import { isPlainObject, malformed, readJsonFile } from './util.js';

export async function loadSettings({ configDir, cwd, managedDir }) {
  const files = [
    { source: 'managed', path: path.join(managedDir, 'managed-settings.json') },
    { source: 'user', path: path.join(configDir, 'settings.json') },
    { source: 'project', path: path.join(cwd, '.claude', 'settings.json') },
    { source: 'local', path: path.join(cwd, '.claude', 'settings.local.json') },
  ];

  const sources = [];
  const hooks = [];
  const skippedHooks = [];
  const enabledPlugins = {};
  const enabledMcpjsonServers = [];
  const disabledMcpjsonServers = [];
  let enableAllProjectMcpServers = false;

  for (const file of files) {
    const result = await readJsonFile(file.path);
    sources.push({
      kind: 'settings',
      source: file.source,
      path: file.path,
      present: result.present,
    });
    if (!result.present) continue;

    const data = result.data;
    const extracted = extractSessionHooks(data.hooks, {
      file: file.path,
      source: file.source,
    });
    hooks.push(...extracted.hooks);
    skippedHooks.push(...extracted.skippedHooks);

    if (isPlainObject(data.enabledPlugins)) {
      for (const [name, enabled] of Object.entries(data.enabledPlugins)) {
        enabledPlugins[name] = enabled;
      }
    }
    if (typeof data.enableAllProjectMcpServers === 'boolean') {
      enableAllProjectMcpServers = data.enableAllProjectMcpServers;
    }
    mergeStringList(enabledMcpjsonServers, data.enabledMcpjsonServers);
    mergeStringList(disabledMcpjsonServers, data.disabledMcpjsonServers);
  }

  return {
    sources,
    hooks,
    skippedHooks,
    enabledPlugins,
    enableAllProjectMcpServers,
    enabledMcpjsonServers,
    disabledMcpjsonServers,
  };
}

function mergeStringList(target, value) {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry === 'string' && !target.includes(entry)) target.push(entry);
  }
}

export function extractSessionHooks(hooksValue, { file, source, pluginRoot = null }) {
  const hooks = [];
  const skippedHooks = [];
  if (hooksValue === undefined) return { hooks, skippedHooks };
  if (!isPlainObject(hooksValue)) malformed(file, 'hooks is not an object');
  if (hooksValue.SessionStart === undefined) return { hooks, skippedHooks };
  if (!Array.isArray(hooksValue.SessionStart)) {
    malformed(file, 'hooks.SessionStart is not an array');
  }

  hooksValue.SessionStart.forEach((entry, entryIndex) => {
    const entryObject = isPlainObject(entry) ? entry : {};
    if (!Array.isArray(entryObject.hooks)) {
      malformed(file, `hooks.SessionStart[${entryIndex}].hooks is not an array`);
    }

    entryObject.hooks.forEach((hook, hookIndex) => {
      if (isPlainObject(hook) && hook.type === 'command' && typeof hook.command !== 'string') {
        malformed(file, `hooks.SessionStart[${entryIndex}].hooks[${hookIndex}] has no string command`);
      }
    });

    if (!matcherMatchesStartup(entryObject.matcher, file)) return;

    entryObject.hooks.forEach((hook, hookIndex) => {
      const hookObject = isPlainObject(hook) ? hook : {};
      if (hookObject.type === 'command') {
        const command = expandPluginRoot(hookObject.command, pluginRoot);
        const timeoutSeconds = firstNumber(hookObject.timeout, entryObject.timeout);
        hooks.push({
          kind: 'hook',
          source,
          name: nonEmptyString(hookObject.name) || hookLabel(command),
          command,
          timeoutMs: timeoutSeconds === null ? null : timeoutSeconds * 1000,
          configFile: file,
          pluginRoot,
          entryIndex,
          hookIndex,
        });
      } else {
        const type = typeof hookObject.type === 'string' ? hookObject.type : 'missing type';
        skippedHooks.push({
          kind: 'hook',
          source,
          name: nonEmptyString(hookObject.name) || `SessionStart hook ${entryIndex + 1}.${hookIndex + 1}`,
          skipped: 'unsupported type',
          note: type,
          bytes: 0,
          tokens: 0,
          configFile: file,
        });
      }
    });
  });

  return { hooks, skippedHooks };
}

function matcherMatchesStartup(matcher, file) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') malformed(file, `SessionStart matcher is not a string: ${JSON.stringify(matcher)}`);
  let regex;
  try {
    regex = new RegExp(matcher);
  } catch {
    malformed(file, `SessionStart matcher is not a valid regex: ${matcher}`);
  }
  return regex.test('startup');
}

function expandPluginRoot(command, pluginRoot) {
  if (!pluginRoot) return command;
  return command.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot);
}

function firstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const SCRIPT_EXT = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|php|lua)$/u;
const WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'env', 'exec', 'command', 'nohup', 'time', 'timeout',
  'python', 'python3', 'node', 'bun', 'deno', 'ruby', 'perl', 'npx', 'uvx', 'uv', 'run']);

// A short display name for a command hook: the first script file it runs, else the first program
// that is not a shell, interpreter or wrapper. The full command stays in `command`.
export function hookLabel(command) {
  const words = String(command)
    // Drop redirect targets (`> out.sh`, `2>>log`, `< in.sh`) before picking a word.
    .replace(/(^|[\s;&|])\d*[<>]+[&|]?\s*\S+|[<>]+[&|]?\s*\S+/gu, '$1 ')
    // Inline code given to an interpreter (`node -e '...'`, `python3 -c "..."`) is never a name.
    .replace(/((?:^|\/|\s)(?:node|deno|bun|python[0-9.]*|ruby|perl|php)\s+(?:-e|-c|-p|-r|--eval|--print))\s+('[^']*'|"(?:[^"\\]|\\.)*"|\S+)/gu, '$1 ')
    .split(/[\s;&|()]+/u)
    .map((word) => word.replace(/^['"]+|['"]+$/gu, ''))
    .filter((word) => word && !word.startsWith('-') && !/[<>=]/u.test(word) && !/^\d+$/u.test(word));
  const base = (word) => word.split('/').filter(Boolean).pop() || word;
  const script = words.find((word) => SCRIPT_EXT.test(word));
  if (script) return base(script);
  const program = words.find((word) => !(word.startsWith('$') && !word.includes('/')) && !WRAPPERS.has(base(word)));
  if (program) return base(program);
  const wrapper = words.find((word) => WRAPPERS.has(base(word)));
  return wrapper ? base(wrapper) : 'hook';
}
