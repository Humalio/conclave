import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { killTree } from './processes.mjs';

const BUFFER_LIMIT = 24 * 1024 * 1024;
const EXIT_GRACE_MS = 5_000;
const SUBMIT_GRACE_MS = 25_000;
const CLIENT_EVENTS = new Set(['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'item.started', 'item.completed', 'system', 'assistant', 'user', 'result', 'error']);

export function clientTurnEndedEarly(stdout, client, exit) {
  if (!Number.isInteger(exit.code) || exit.signal || exit.termination || exit.killed || exit.truncated) return false;
  if (/HTTP\s+(?:401|403|429)|invalid credentials|authentication failed|rate limit|usage limit/i.test(exit.stderr ?? '')) return false;
  const rows = stdout.split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  return client === 'codex'
    ? rows.some(row => row?.type === 'thread.started') && !rows.some(row => ['turn.completed', 'turn.failed', 'error'].includes(row?.type))
    : client === 'claude' && rows.some(row => row?.type === 'system' && row.subtype === 'init') && !rows.some(row => row?.type === 'result');
}

/** Keep the native CLI transcript even when a command or inherited pipe holds the turn open. */
export function runNativeJobProcess(program, args, { cwd, env, prompt, signal, timeout, completionFile, onChild, client, exitGrace = EXIT_GRACE_MS }) {
  return new Promise(resolve => {
    const child = spawn(program, args, { cwd, env, detached: process.platform !== 'win32', windowsHide: true });
    const stdout = { chunks: [], bytes: 0 }, stderr = { chunks: [], bytes: 0 };
    let pending = '', terminal = false, lastEvent, termination, exitTimer, drainTimer, submitTimer, settled = false, truncated = false;
    const deadline = Number.isFinite(timeout) ? setTimeout(() => stop('timeout'), timeout) : undefined;
    const submission = completionFile && setInterval(() => {
      if (!existsSync(completionFile)) return;
      clearInterval(submission);
      submitTimer = setTimeout(() => stop('submitted'), SUBMIT_GRACE_MS);
    }, 250);
    const cancel = () => stop('aborted');
    function settle(code, exitSignal) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(exitTimer);
      clearTimeout(drainTimer);
      clearInterval(submission);
      clearTimeout(submitTimer);
      signal?.removeEventListener('abort', cancel);
      resolve({ stdout: Buffer.concat(stdout.chunks).toString('utf8'), stderr: Buffer.concat(stderr.chunks).toString('utf8'),
        code, signal: exitSignal, ...(lastEvent ? { lastEvent } : {}), ...(truncated ? { truncated } : {}),
        ...(termination ? { termination, killed: termination !== 'launch_error' } : {}) });
    }
    function stop(reason) {
      if (termination || settled) return;
      termination = reason;
      if (child.pid && child.exitCode === null && child.signalCode === null) killTree(child.pid);
      else if (child.pid && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* The group already exited. */ }
      }
      child.stdin.destroy();
      // Some platforms cannot walk a tree once its launcher exits. Do not wait forever on a descendant's pipe.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        if (child.exitCode === null && child.signalCode === null) termination = 'drain_failed';
        settle(child.exitCode, child.signalCode);
      }, EXIT_GRACE_MS);
    }
    function collect(buffer, chunk) {
      buffer.chunks.push(chunk);
      buffer.bytes += chunk.length;
      while (buffer.bytes > BUFFER_LIMIT) {
        buffer.bytes -= buffer.chunks.shift().length;
        truncated = true;
      }
    }
    child.stdout.on('data', chunk => {
      collect(stdout, chunk);
      if (terminal) return;
      const lines = (pending + chunk.toString('utf8')).split('\n');
      pending = lines.pop();
      if (pending.length > BUFFER_LIMIT) pending = '';
      for (const line of lines) {
        let type;
        try { type = JSON.parse(line)?.type; } catch { continue; }
        if (CLIENT_EVENTS.has(type)) lastEvent = type;
        if (client === 'claude' ? type !== 'result' : type !== 'turn.completed' && type !== 'turn.failed') continue;
        terminal = true;
        exitTimer = setTimeout(() => stop('exit_grace'), exitGrace);
        break;
      }
    });
    child.stderr.on('data', chunk => collect(stderr, chunk));
    child.once('error', () => { termination ??= 'launch_error'; settle(null, null); });
    child.once('close', (code, exitSignal) => {
      if (!settled) {
        try { onChild?.(null); } catch { /* The next connector rechecks the recorded PID. */ }
      }
      settle(code, exitSignal);
    });
    child.stdin.on('error', () => {}); // The client may reject startup flags before reading.
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('spawn', () => {
      if (signal?.aborted) return cancel();
      try { onChild?.(child.pid); }
      catch { stop('checkpoint_failed'); return; }
      child.stdin.end(prompt);
    });
    if (signal?.aborted) cancel();
  });
}
