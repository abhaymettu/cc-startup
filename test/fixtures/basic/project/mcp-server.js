import fs from 'node:fs';

const tools = [
  {
    name: 'fixture_lookup',
    description: 'Look up a fixture value.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    name: 'fixture_write',
    description: 'Write a fixture value.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['key', 'value'],
    },
  },
  {
    name: 'fixture_status',
    description: 'Read fixture status.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

const recordPath = process.env.CC_STARTUP_MCP_RECORD;
record({ event: 'spawn', epoch: Date.now(), pid: process.pid, cwd: process.cwd() });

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
          serverInfo: { name: 'fixture-tools', version: '1.0.0' },
        },
      });
    }, delay);
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'tools/list') {
    const cursor = message.params && message.params.cursor;
    if (!cursor) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools: [tools[0]], nextCursor: 'page-2' },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { tools: tools.slice(1) },
      });
    }
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function record(value) {
  if (!recordPath) return;
  fs.appendFileSync(recordPath, `${JSON.stringify(value)}\n`, 'utf8');
}
