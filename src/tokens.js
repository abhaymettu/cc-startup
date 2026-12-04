import { getTokenizer } from '@anthropic-ai/tokenizer';
import { utf8Bytes } from './util.js';

// Same steps as the package's countTokens (NFKC, encode with all special tokens allowed), but one
// tokenizer for the whole run: countTokens builds and frees a fresh one on every call, which made a
// real setup of a few hundred items take seconds.
let tokenizer = null;
let builds = 0;

// Test seam: how many tokenizers this process built.
export function tokenizerBuilds() {
  return builds;
}

export function countTokens(text) {
  if (tokenizer === null) {
    tokenizer = getTokenizer();
    builds += 1;
    process.once('exit', () => tokenizer.free());
  }
  return tokenizer.encode(text.normalize('NFKC'), 'all').length;
}

export function applyTokenCounts(items) {
  for (const item of items) {
    if (item.kind === 'hook') {
      const context = hookContextText(item._stdout || '', item.exitCode);
      item.bytes = utf8Bytes(context);
      item.tokens = countTokens(context);
    } else if (item.kind === 'mcp') {
      const schemaTexts = Array.isArray(item._tools) ? item._tools.map(schemaText) : [];
      item.bytes = schemaTexts.reduce((sum, text) => sum + utf8Bytes(text), 0);
      item.tokens = schemaTexts.reduce((sum, text) => sum + countTokens(text), 0);
      if (Array.isArray(item._tools)) {
        item.toolNames = item._tools.map((tool) => tool && typeof tool === 'object' ? tool.name : undefined);
      }
    } else {
      const context = typeof item._content === 'string' ? item._content : '';
      item.bytes = utf8Bytes(context);
      item.tokens = context.length > 0 ? countTokens(context) : 0;
    }
    stripInternalFields(item);
  }
}

export function hookContextText(stdout, exitCode) {
  try {
    const parsed = JSON.parse(stdout);
    const additional = parsed && parsed.hookSpecificOutput && parsed.hookSpecificOutput.additionalContext;
    if (typeof additional === 'string') return additional;
  } catch {
  }
  return exitCode === 0 ? stdout : '';
}

export function schemaText(tool) {
  const value = tool && typeof tool === 'object' ? tool : {};
  return JSON.stringify({
    name: value.name,
    description: value.description,
    input_schema: value.inputSchema,
  });
}

function stripInternalFields(item) {
  delete item._content;
  delete item._stdout;
  delete item._tools;
  delete item.args;
  delete item.env;
  delete item.configFile;
  delete item.pluginRoot;
  delete item.entryIndex;
  delete item.hookIndex;
}
