import fs from 'node:fs';

const recordPath = process.env.CC_STARTUP_MCP_RECORD;

record({
  event: 'spawn',
  epoch: Date.now(),
  pid: process.pid,
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  env: {
    CC_STARTUP_ENV_VALUE: process.env.CC_STARTUP_ENV_VALUE,
    CC_STARTUP_ENV_DEFAULT: process.env.CC_STARTUP_ENV_DEFAULT,
  },
});

if (process.env.CC_STARTUP_WRITE_STDERR === '1') {
  process.stderr.write(`${'prefix-'.repeat(120)}${'0123456789'.repeat(160)}\n`);
  process.exit(1);
}

if (process.env.CC_STARTUP_TRAP_TERM === '1') {
  process.on('SIGTERM', () => {
    record({ event: 'sigterm', epoch: Date.now(), pid: process.pid });
  });
}

const delay = Number(process.env.INITIALIZE_DELAY_MS || 0);
let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline === -1) break;
    const line = buffer.slice(0, newline).replace(/\r$/u, '');
    buffer = buffer.slice(newline + 1);
    handle(line);
  }
});

function handle(line) {
  const message = JSON.parse(line);
  record({ event: 'message', epoch: Date.now(), message });
  if (message.method === 'initialize') {
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'recording-server', version: '1.0.0' },
        },
      });
    }, delay);
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        tools: [{
          name: 'recording_tool',
          description: 'Record fixture messages.',
          inputSchema: { type: 'object', properties: {} },
        }],
      },
    });
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function record(value) {
  if (!recordPath) return;
  fs.appendFileSync(recordPath, `${JSON.stringify(value)}\n`, 'utf8');
}
