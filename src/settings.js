import fs from 'node:fs';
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
        const item = {
          kind: 'hook',
          source,
          name: nonEmptyString(hookObject.name) || hookLabel(command),
          command,
          timeoutMs: timeoutSeconds === null ? null : timeoutSeconds * 1000,
          configFile: file,
          pluginRoot,
          entryIndex,
          hookIndex,
        };
        if (!nonEmptyString(hookObject.name)) AUTO_LABELLED.add(item);
        hooks.push(item);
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

// Hooks whose name came from their command, relabelled with `relabelHooks` once the cwd is known.
const AUTO_LABELLED = new WeakSet();

const SCRIPT_EXT = /\.(?:py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|php|lua)$/u;
const WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'env', 'exec', 'command', 'nohup', 'time', 'timeout',
  'python', 'python3', 'node', 'bun', 'deno', 'ruby', 'perl', 'npx', 'uvx', 'uv']);
// Subcommands that keep a wrapper's next word in command position (`uv run tool`).
const WRAPPER_SUBCOMMANDS = { uv: new Set(['run', 'tool']) };

const INTERPRETERS = /^(?:node|deno|bun|python[0-9.]*|ruby|perl|php)$/u;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const SAFE_LABEL = /^[\w.@+-]{1,80}$/u;
// Numbers and `timeout` durations (`5`, `5s`, `0.5m`) are arguments, never names.
const DURATION = /^(?:\d+(?:\.\d+)?|\.\d+)[smhd]?$|^infinity$/u;
// Flags a wrapper takes before its command. A value flag's next word is its value; a flag in
// neither list may take a value, so the next word is unknown and naming stops at the wrapper.
const SHELL_FLAGS = { value: ['--rcfile', '--init-file'], bool: ['--norc', '--noprofile', '--login', '--posix', '--noediting', '--restricted'] };
const WRAPPER_FLAGS = {
  sh: SHELL_FLAGS,
  bash: SHELL_FLAGS,
  zsh: SHELL_FLAGS,
  dash: SHELL_FLAGS,
  env: { value: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], bool: ['-i', '--ignore-environment', '-0', '--null', '-v', '--debug'] },
  exec: { value: ['-a'], bool: ['-c', '-l'] },
  // `command -v NAME` only looks NAME up, so `-v` and `-V` are left out: they stop naming.
  command: { value: [], bool: ['-p'] },
  nohup: { value: [], bool: [] },
  time: { value: [], bool: ['-p', '-v'] },
  timeout: { value: ['-k', '--kill-after', '-s', '--signal'], bool: ['--foreground', '--preserve-status', '-v', '--verbose'] },
  npx: { value: ['-p', '--package'], bool: ['-y', '--yes', '-q', '--quiet'] },
  uvx: { value: ['--with', '--python', '-p', '--from'], bool: ['-q', '--quiet', '--isolated', '--offline'] },
  uv: { value: ['--with', '--python', '-p', '--from', '--directory', '--project'], bool: ['-q', '--quiet', '--no-project', '--isolated', '--frozen', '--locked', '--offline'] },
};

// Split a command the way sh does for words: quotes and backslashes group, and `; & | ( ) < >`
// are operators. Expansions are left as text.
export function shellWords(command) {
  const tokens = [];
  let word = null;
  const text = String(command);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      const end = close === -1 ? text.length : close;
      // Quoted `$` and `~` are literal: marked with NUL so a later expansion skips them.
      word = (word ?? '') + text.slice(i + 1, end).replace(/[$~]/gu, '\0$&');
      i = end;
    } else if (ch === '"') {
      word = word ?? '';
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) {
        if (text[i] === '\\' && text[i + 1] === '\n') {
          i += 1;
          continue;
        }
        if ((text[i] === '$' && (text[i + 1] === '(' || text[i + 1] === '{')) || text[i] === '`') {
          // An expansion inside double quotes may hold quotes of its own.
          let end;
          if (text[i] === '`') {
            end = i + 1;
            while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
          } else {
            end = expansionEnd(text, i + 1);
          }
          word += text.slice(i, end + 1);
          i = end;
          continue;
        }
        if (text[i] === '\\' && text[i + 1] === '$') {
          word += '\0$';
          i += 1;
          continue;
        }
        if (text[i] === '\\' && i + 1 < text.length && '"\\`'.includes(text[i + 1])) i += 1;
        word += text[i] === '~' ? '\0~' : text[i];
      }
    } else if (ch === '\\') {
      // A backslash-newline is a line continuation: sh deletes both.
      if (text[i + 1] !== '\n') word = (word ?? '') + ('$~'.includes(text[i + 1] ?? '') ? '\0' : '') + (text[i + 1] ?? '');
      i += 1;
    } else if (ch === '#' && word === null) {
      // A comment runs to the end of the line.
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (ch === '\n') {
      if (word !== null) tokens.push(wordToken(word));
      word = null;
      tokens.push({ op: ';' });
    } else if (ch === '$' && (text[i + 1] === '(' || text[i + 1] === '{')) {
      // `$(...)`, `$((...))` and `${...}` are one piece of the word, however many spaces or
      // parentheses they hold.
      const end = expansionEnd(text, i + 1);
      word = (word ?? '') + text.slice(i, end + 1);
      i = end;
    } else if (ch === '`') {
      let end = i + 1;
      while (end < text.length && text[end] !== '`') end += text[end] === '\\' ? 2 : 1;
      word = (word ?? '') + text.slice(i, end + 1);
      i = end;
    } else if (ch === ' ' || ch === '\t') {
      if (word !== null) tokens.push(wordToken(word));
      word = null;
    } else if (';&|()<>'.includes(ch)) {
      if (word !== null) tokens.push(wordToken(word));
      word = null;
      let op = ch;
      while (i + 1 < text.length && (ch === '<' || ch === '>') && '<>&|'.includes(text[i + 1])) op += text[(i += 1)];
      tokens.push({ op });
    } else {
      word = (word ?? '') + ch;
    }
  }
  if (word !== null) tokens.push(wordToken(word));
  return tokens;
}

// `word` is the text sh would pass on; `literal` keeps NUL marks before quoted `$` and `~`.
function wordToken(text) {
  return { word: text.replace(/\0/gu, ''), literal: text };
}

// Index of the bracket that closes the one at `open`, skipping quoted text; the end of the text
// if it never closes.
function expansionEnd(text, open) {
  const pairs = { '(': ')', '{': '}' };
  const stack = [pairs[text[open]]];
  for (let i = open + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') i += 1;
    else if (ch === "'" || ch === '"') {
      const close = text.indexOf(ch, i + 1);
      i = close === -1 ? text.length : close;
    } else if (ch === '(' || ch === '{') stack.push(pairs[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return text.length - 1;
}

// A short display name for a command hook: the first script file it runs, else the first program
// that is not a shell, interpreter or wrapper, else that wrapper. Inline code (`node -e`,
// `python3 -c`), assignments, redirect targets and flags are never names; `sh -c '...'` is
// named by its inner command. The full command stays in `command`.
export function hookLabel(command, depth = 0, isCommand = () => true) {
  const tokens = shellWords(command);
  const words = [];
  const inner = [];
  let lastInterpreter = false;
  // After `sh -c CODE`, the words up to the next operator are `$0`, `$1`, ...: data, never names.
  let shellArgs = false;
  // Once a simple command's program word is read, its other words are arguments: only a script
  // file among them can name the hook.
  let programSeen = false;
  let subcommandAt = -1;
  // Set by a wrapper flag of unknown arity; reset at the next operator.
  let ambiguous = false;
  // Index in `words` where the current simple command starts: wrappers do not reach past `;`.
  let commandStart = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.op) {
      // A heredoc body is data, never a name: stop reading the command there.
      if (token.op.startsWith('<<')) break;
      if (/^[;&|()]/u.test(token.op)) {
        lastInterpreter = false;
        shellArgs = false;
        programSeen = false;
        ambiguous = false;
        commandStart = words.length;
      }
      if (/^[<>]/u.test(token.op) && tokens[i + 1] && tokens[i + 1].word !== undefined) i += 1;
      continue;
    }
    if (shellArgs) continue;
    const word = token.literal ?? token.word;
    const prev = words.length > commandStart ? words[words.length - 1] : undefined;
    const prevBase = prev && base(prev);
    // After an interpreter, only a script file can name the hook: inline code, module names and
    // flag arguments (`-W ignore`, `-pe '...'`) are skipped.
    if (lastInterpreter && !word.startsWith('-') && !SCRIPT_EXT.test(word)) continue;
    const flags = prevBase && !programSeen && Object.hasOwn(WRAPPER_FLAGS, prevBase) ? WRAPPER_FLAGS[prevBase] : null;
    const shell = prevBase && SHELLS.has(prevBase);
    if (flags && (word.startsWith('-') || (shell && word.startsWith('+'))) && word.length > 1) {
      if (word.includes('=')) continue;
      if (shell && /^[-+][A-Za-z]+$/u.test(word)) {
        // `-c` may be clustered with other shell options (`-ec`, `-lc`, `-xec`); `-o NAME`,
        // `-O NAME` and `+o NAME` take the next word as their value.
        if (word.startsWith('-') && word.includes('c')) {
          const code = tokens[i + 1];
          if (code && code.word !== undefined) {
            if (depth < 2) inner.push(hookLabel(code.word, depth + 1, isCommand));
            shellArgs = true;
            i += 1;
          }
        } else if (/[oO]/u.test(word)) {
          i += 1;
        } else if (word.startsWith('-') && word.includes('s')) {
          // `sh -s ARGS` reads its script from stdin: the words after it are `$1`, `$2`, ...
          shellArgs = true;
        }
        continue;
      }
      if (word === '--') continue;
      if (flags.value.includes(word)) {
        i += 1;
        continue;
      }
      if (flags.bool.includes(word)) continue;
      // An unknown flag may take the next word as its value: stop naming this command here.
      ambiguous = true;
      continue;
    }
    if (ambiguous) continue;
    if (word === '' || word.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) || DURATION.test(word)) continue;
    if (programSeen && !SCRIPT_EXT.test(word)) continue;
    if (prevBase && subcommandAt !== words.length && Object.hasOwn(WRAPPER_SUBCOMMANDS, prevBase) && WRAPPER_SUBCOMMANDS[prevBase].has(word)) {
      subcommandAt = words.length;
      continue;
    }
    words.push(word);
    // A program that is not a wrapper (a `$SHELL` variable included) ends the names.
    if (!WRAPPERS.has(base(word))) programSeen = true;
    if (INTERPRETERS.test(base(word))) lastInterpreter = true;
    else if (SCRIPT_EXT.test(word)) lastInterpreter = false;
  }
  // Every name must resolve to a file or command that exists here: a word the lexer misreads (an
  // argument, a flag value, a secret) never does, so it can never become a name.
  // Wrapper names come from the fixed WRAPPERS list, so they need no check (`command` is a builtin).
  const named = words.filter((word) => !(word.startsWith('$') && !word.includes('/')) && SAFE_LABEL.test(base(word)) && (WRAPPERS.has(base(word)) || isCommand(word)));
  const script = named.find((word) => SCRIPT_EXT.test(word));
  if (script) return base(script);
  const program = named.find((word) => !WRAPPERS.has(base(word)));
  if (program) return base(program);
  const fromInner = inner.find((label) => label !== 'hook');
  if (fromInner) return fromInner;
  const wrapper = named.find((word) => WRAPPERS.has(base(word)));
  return wrapper ? base(wrapper) : 'hook';
}

function base(word) {
  return word.split('/').filter(Boolean).pop() || word;
}

// Relabel hooks named from their command so that every name is a file or command that exists for
// the hook: a path from the hook's cwd (with `~`, `$HOME`, `$CLAUDE_PROJECT_DIR` and
// `$CLAUDE_PLUGIN_ROOT` expanded) or an executable on PATH. A hook with no such word is named by
// its position, `SessionStart hook <entry>.<hook>`.
export function relabelHooks(hooks, { cwd, env = process.env }) {
  // The hook's shell resolves relative PATH entries from the hook's cwd, not from ours.
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.resolve(cwd, dir));
  for (const hook of hooks) {
    if (!AUTO_LABELLED.has(hook)) continue;
    const vars = { ...env, CLAUDE_PROJECT_DIR: cwd, ...(hook.pluginRoot ? { CLAUDE_PLUGIN_ROOT: hook.pluginRoot } : {}) };
    const isCommand = (word) => {
      const expanded = word
        .replace(/^~(?=\/)/u, vars.HOME || '~')
        .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/gu, (match, name) => (Object.hasOwn(vars, name) ? vars[name] : match));
      if (expanded.includes('$') || expanded.includes('\0')) return false;
      if (expanded.includes('/')) return isFile(path.resolve(cwd, expanded));
      if (SCRIPT_EXT.test(expanded) && isFile(path.resolve(cwd, expanded))) return true;
      return dirs.some((dir) => isExecutable(path.join(dir, expanded)));
    };
    const label = hookLabel(hook.command, 0, isCommand);
    hook.name = label === 'hook' ? `SessionStart hook ${hook.entryIndex + 1}.${hook.hookIndex + 1}` : label;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
