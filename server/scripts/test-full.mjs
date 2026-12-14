#!/usr/bin/env node
/**
 * `npm test` (and `npm run test:full`): the whole core suite, vitest and then the helper tests (`npm run test:helper`,
 * every `*.test.mjs` under `deploy/`). The helper tests run whatever vitest's result is, so a failure there is never hidden
 * behind a known vitest failure. Both results are printed again at the end, one line each. The exit code is non-zero when
 * either run failed. Arguments go to vitest (for example a test file), and the helper tests still run in full.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const server = join(fileURLToPath(import.meta.url), '..', '..');

/**
 * Runs one step with its output shown as it comes, and keeps the lines that match `summary`. Vitest prints its summary
 * well before the end of its output (failure details and logs follow), so the whole stream is read, line by line.
 */
function step(args, summary) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: server, env: process.env, stdio: ['inherit', 'pipe', 'pipe'] });
    const partial = { out: '', err: '' };
    let tail = '';
    const scan = (key, text) => {
      const lines = (partial[key] + text).split('\n');
      partial[key] = lines.pop() ?? '';
      for (const l of lines) if (summary.test(plain(l))) tail += plain(l).trim() + '\n';
    };
    const keep = (out, key) => (chunk) => {
      out.write(chunk);
      scan(key, chunk.toString());
    };
    child.stdout.on('data', keep(process.stdout, 'out'));
    child.stderr.on('data', keep(process.stderr, 'err'));
    const forward = (sig) => () => { try { child.kill(sig); } catch { /* already gone */ } };
    process.on('SIGINT', forward('SIGINT'));
    process.on('SIGTERM', forward('SIGTERM'));
    child.on('error', (e) => resolve({ code: 1, tail: tail + '\n' + e.message }));
    child.on('exit', (code, signal) => {
      for (const key of ['out', 'err']) scan(key, '\n');
      resolve({ code: code ?? (signal ? 1 : 0), tail });
    });
  });
}

// Colour codes would break the summary lines below, and the line a run's own summary ends with is what they show.
const plain = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
const VITEST_SUMMARY = /^\s*Tests\s+\d/, HELPER_SUMMARY = /^ℹ (pass|fail) \d/;
const vitestLine = (tail) => tail.split('\n').filter((l) => VITEST_SUMMARY.test(l)).pop() ?? 'no test summary';
const helperLine = (tail) => {
  const count = (name) => tail.match(new RegExp(`^ℹ ${name} (\\d+)`, 'm'))?.[1];
  const pass = count('pass'), fail = count('fail');
  return pass === undefined && fail === undefined ? 'no test summary' : `${fail ?? 0} failed | ${pass ?? 0} passed`;
};

const vitest = await step([join(server, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...process.argv.slice(2)], VITEST_SUMMARY);
const helper = await step([join(server, 'scripts', 'test-helper.mjs'), '--all'], HELPER_SUMMARY);
const verdict = (code) => (code === 0 ? 'passed' : `FAILED (exit ${code})`);
process.stdout.write(
  '\n----- full run -----\n' +
    `vitest:       ${verdict(vitest.code)}; ${vitestLine(vitest.tail)}\n` +
    `helper tests: ${verdict(helper.code)}; ${helperLine(helper.tail)}\n`
);
process.exit(vitest.code !== 0 ? vitest.code : helper.code);
