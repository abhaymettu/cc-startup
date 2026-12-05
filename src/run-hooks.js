import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { roundMs, trackChild } from './util.js';

// Spawning is synchronous; yielding between spawns lets an exit that already happened be stamped
// now instead of after every later spawn (which inflated fast hooks beside many servers).
export async function runHooks(hooks, { cwd, timeoutMs = null, profileStart }) {
  const runs = [];
  for (const hook of hooks) {
    runs.push(startHook(hook, { cwd, timeoutMs, profileStart }));
    await new Promise((resolve) => setImmediate(resolve));
  }
  return Promise.all(runs);
}

function startHook(hook, { cwd, timeoutMs, profileStart }) {
  const offset = () => roundMs(performance.now() - profileStart);
  hook.startMs = offset();

  let child;
  try {
    child = spawn('/bin/sh', ['-c', hook.command], {
      cwd,
      env: hookEnvironment(hook, cwd),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch {
    hook.endMs = offset();
    hook.ran = false;
    hook.reason = 'spawn error';
    hook.stdoutBytes = 0;
    hook.stderrBytes = 0;
    hook.timedOut = false;
    hook._stdout = '';
    return Promise.resolve(hook);
  }
  trackChild(child);

  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let spawnFailed = false;
    let settled = false;
    let killTimer = null;

    const limit = timeoutMs ?? hook.timeoutMs ?? 60000;
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate(child, killTimerCallback => {
        killTimer = killTimerCallback;
      });
    }, Math.min(Math.max(0, limit), 2 ** 31 - 1)); // setTimeout's ceiling; larger values fire at once
    timeout.unref();

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', () => {
      spawnFailed = true;
      settle(null, null);
    });
    // The hook is done when its shell exits. A process it put in the background may keep stdout
    // open; give the pipe a short drain window instead of waiting for it, and leave that process alone.
    let exited = null;
    child.on('exit', (code, signal) => {
      exited = { code, signal, endMs: offset() };
      clearTimeout(timeout);
      setTimeout(() => settle(code, signal), 100);
    });
    child.on('close', (code, signal) => {
      settle(exited ? exited.code : code, exited ? exited.signal : signal);
    });

    const input = {
      session_id: `cc-startup-${process.pid}`,
      transcript_path: '',
      cwd,
      hook_event_name: 'SessionStart',
      source: 'startup',
    };
    try {
      child.stdin.write(`${JSON.stringify(input)}\n`);
      child.stdin.end();
    } catch {
      child.stdin.destroy();
    }

    function settle(code, signal) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);

      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks);
      child.stdout.destroy();
      child.stderr.destroy();
      hook.endMs = exited ? exited.endMs : offset();
      hook.exitCode = code === null ? undefined : code;
      hook.signal = signal || undefined;
      hook.stdoutBytes = stdout.length;
      hook.stderrBytes = stderr.length;
      hook.timedOut = timedOut;
      hook._stdout = stdout.toString('utf8');

      if (spawnFailed) {
        hook.ran = false;
        hook.reason = 'spawn error';
      } else if (timedOut) {
        hook.ran = false;
        hook.reason = 'timeout';
      } else if (code === 127) {
        hook.ran = false;
        hook.reason = 'exit 127: command not found';
      } else if (code === 126) {
        hook.ran = false;
        hook.reason = 'exit 126';
      } else if (code === null) {
        hook.ran = false;
        hook.reason = signal ? `signal ${signal}` : 'exit unknown';
      } else {
        hook.ran = true;
      }
      resolve(hook);
    }
  });
}

function hookEnvironment(hook, cwd) {
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: cwd,
  };
  if (hook.pluginRoot) env.CLAUDE_PLUGIN_ROOT = hook.pluginRoot;
  return env;
}

function terminate(child, setKillTimer) {
  signalProcessGroup(child, 'SIGTERM');
  const killTimer = setTimeout(() => signalProcessGroup(child, 'SIGKILL'), 2000);
  killTimer.unref();
  setKillTimer(killTimer);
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
