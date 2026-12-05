import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { roundMs, trackChild } from './util.js';

export async function runMcpServers(servers, { cwd, timeoutMs = null, profileStart, version }) {
  const runs = [];
  for (const server of servers) {
    runs.push(startServer(server, { cwd, timeoutMs, profileStart, version }));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return Promise.all(runs);
}

function startServer(server, { cwd, timeoutMs, profileStart, version }) {
  const offset = () => roundMs(performance.now() - profileStart);
  server.startMs = offset();

  let child;
  try {
    child = spawn(server.command, server.args || [], {
      cwd,
      env: { ...process.env, ...(server.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch {
    server.endMs = offset();
    server.ran = false;
    server.reason = 'spawn error';
    server.stderrTail = '';
    return Promise.resolve(server);
  }
  trackChild(child);

  return new Promise((resolve) => {
    const pending = new Map();
    const tools = [];
    const stderrChunks = [];
    let nextId = 1;
    let stdoutBuffer = '';
    // Pipe chunks can end inside a multi-byte character; the decoder holds the partial bytes for the next chunk.
    const stdoutDecoder = new StringDecoder('utf8');
    let initializeDone = false;
    let settled = false;
    let childClosed = false;

    const limit = timeoutMs ?? 30000;
    const timeout = setTimeout(() => {
      fail('timeout');
    }, Math.min(Math.max(0, limit), 2 ** 31 - 1)); // setTimeout ceiling
    timeout.unref();

    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => handleStdout(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', () => fail('spawn error'));
    child.on('close', () => {
      childClosed = true;
      if (settled) return;
      fail(initializeDone ? 'exit before tools/list complete' : 'exit before initialize result');
    });

    sendInitialize();

    function sendInitialize() {
      const id = nextId;
      nextId += 1;
      pending.set(id, 'initialize');
      send({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'cc-startup', version },
        },
      });
    }

    function sendToolsList(cursor) {
      const id = nextId;
      nextId += 1;
      pending.set(id, 'tools/list');
      const params = cursor === undefined ? {} : { cursor };
      send({ jsonrpc: '2.0', id, method: 'tools/list', params });
    }

    function send(message) {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {
      }
    }

    function handleStdout(chunk) {
      if (settled) return;
      stdoutBuffer += stdoutDecoder.write(chunk);
      for (;;) {
        const newline = stdoutBuffer.indexOf('\n');
        if (newline === -1) return;
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/u, '');
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        handleLine(line);
        if (settled) return;
      }
    }

    function handleLine(line) {
      if (line.trim() === '') return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail('non-JSON-RPC output');
        return;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
        fail('non-JSON-RPC output');
        return;
      }
      if (!Object.hasOwn(message, 'id') || !pending.has(message.id)) return;
      const method = pending.get(message.id);
      pending.delete(message.id);

      if (Object.hasOwn(message, 'error')) {
        // Only the numeric code is kept: the message is server text and may echo a key or token.
        const code = message.error && typeof message.error === 'object' && Number.isInteger(message.error.code)
          ? ` ${message.error.code}`
          : '';
        fail(`error response${code}`);
        return;
      }
      if (!Object.hasOwn(message, 'result')) {
        fail('non-JSON-RPC output');
        return;
      }

      if (method === 'initialize') {
        initializeDone = true;
        server.initMs = offset();
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        const capabilities = message.result && typeof message.result === 'object' ? message.result.capabilities : null;
        if (!capabilities || typeof capabilities !== 'object' || !Object.hasOwn(capabilities, 'tools')) {
          succeed();
          return;
        }
        sendToolsList();
        return;
      }

      const result = message.result;
      if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.tools)) {
        fail('invalid tools/list result');
        return;
      }
      tools.push(...result.tools);
      if (result.nextCursor !== undefined && result.nextCursor !== null) {
        sendToolsList(result.nextCursor);
      } else {
        succeed();
      }
    }

    function succeed() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      server.endMs = offset();
      server.ran = true;
      server.tools = tools.length;
      server._tools = tools;
      finish();
    }

    function fail(reason) {
      if (settled) return;
      if (initializeDone) {
        // initialize answered, so the server started; what went wrong after is a note, not a failed run.
        server.note = `tools/list: ${reason}`;
        succeed();
        return;
      }
      settled = true;
      clearTimeout(timeout);
      server.endMs = offset();
      server.ran = false;
      server.reason = reason;
      finish();
    }

    function finish() {
      terminate(child).then(() => {
        if (server.ran === false) {
          server.stderrTail = stderrTail();
          server.stderrBytes = stderrChunks.reduce((sum, chunk) => sum + chunk.length, 0);
        }
        resolve(server);
      });
    }

    function stderrTail() {
      const stderr = Buffer.concat(stderrChunks);
      return stderr.subarray(Math.max(0, stderr.length - 500)).toString('utf8');
    }

    async function terminate(target) {
      if (!target || childClosed || target.exitCode !== null || target.signalCode) return;
      signalProcessGroup(target, 'SIGTERM');
      const closed = await waitForClose(target, 2000);
      if (!closed) {
        signalProcessGroup(target, 'SIGKILL');
        await waitForClose(target, 500);
      }
    }

    function waitForClose(target, milliseconds) {
      return new Promise((done) => {
        if (childClosed || target.exitCode !== null || target.signalCode) {
          done(true);
          return;
        }
        const timer = setTimeout(() => {
          target.off('close', onClose);
          done(false);
        }, milliseconds);
        timer.unref();
        function onClose() {
          clearTimeout(timer);
          done(true);
        }
        target.once('close', onClose);
      });
    }
  });
}

function signalProcessGroup(child, signal) {
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // No process group (already reaped, or not a group leader): signal the child alone.
    try {
      child.kill(signal);
    } catch {
      // Best effort during shutdown: the child already exited, so there is nothing left to signal.
      return false;
    }
  }
}
