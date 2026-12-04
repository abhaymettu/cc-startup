import fs from 'node:fs';
import path from 'node:path';

const [name, delayText] = process.argv.slice(2);
const delay = Number(delayText || 0);
const start = Date.now();
let input = '';

process.stdin.on('data', (chunk) => {
  input += chunk.toString('utf8');
});
process.stdin.on('end', () => {
  setTimeout(finish, delay);
});

function finish() {
  const end = Date.now();
  const directory = process.env.CC_STARTUP_SENTINEL_DIR || '/tmp/cc-startup-fixture-sentinels';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify({
    name,
    start,
    end,
    projectDir: process.env.CLAUDE_PROJECT_DIR,
    input: input.trim(),
  }));
  if (name === 'mid') {
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: { additionalContext: 'mid hook context' },
    })}\n`);
  } else {
    process.stdout.write(`${name} hook context\n`);
  }
}
