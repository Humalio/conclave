#!/usr/bin/env node
/**
 * `npm run test:helper`: runs `node --test <files>` inside one temp folder for the run (scripts/test-tmp.mjs), and deletes
 * that folder when the tests end, fail or are interrupted. The exit code is the tests' own. A test or file that runs over 120 s fails, so a hang shows as a failure.
 *
 * With `--all` (what `npm test` uses) it finds the files itself (scripts/test-files.mjs): every `*.test.mjs` under `deploy/`,
 * so there is no list to forget a file in. Before any test starts, a `*.test.mjs` outside `deploy/` and `bridge/` (which has
 * its own `npm test`) fails the run, so a test file never sits where no run picks it up. Files given by name run as before.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { connectorRun, repo } from './test-files.mjs';
import { startRun } from './test-tmp.mjs';

let files = process.argv.slice(2);
if (files[0] === '--all') {
  const { run: found, stray } = connectorRun();
  if (stray.length) {
    process.stderr.write(`test-helper: no test run picks up ${stray.join(', ')}. Move ${stray.length === 1 ? 'it' : 'them'} under deploy/ (npm run test:helper) or bridge/ (its own npm test).\n`);
    process.exit(1);
  }
  if (!found.length) { process.stderr.write('test-helper: found no *.test.mjs under deploy/.\n'); process.exit(1); }
  files = [...found.map((f) => join(repo, f)), ...files.slice(1)];
}
const run = startRun();
// Several connector suites start Git and PowerShell children. Unbounded Windows test workers starve those children.
const parallelism = process.platform === 'win32' ? ['--test-concurrency=2'] : [];
const child = spawn(process.execPath, ['--test', '--test-timeout=120000', ...parallelism, ...files], { stdio: 'inherit', env: process.env });
const forward = (sig) => () => { try { child.kill(sig); } catch { /* already gone */ } };
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
child.on('error', (e) => { process.stderr.write(`test-helper: ${e.message}\n`); run.end(); process.exit(1); });
child.on('exit', (code, signal) => { run.end(); process.exit(code ?? (signal ? 1 : 0)); });
