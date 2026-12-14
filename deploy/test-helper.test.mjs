/**
 * `npm run test:helper` finds the connector's test files itself (server/scripts/test-files.mjs, docs/getting-started.md):
 * every `*.test.mjs` under deploy/ runs, and a test file outside deploy/ and bridge/ fails the run before any test starts.
 * `npm test` (server/scripts/test-full.mjs) runs vitest and then these tests, whatever vitest's result, and reports both.
 * Plain node:test, run with `npm run test:helper` in server/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorRun, testFiles } from '../server/scripts/test-files.mjs';

const client = fileURLToPath(new URL('./client/', import.meta.url));
const scripts = fileURLToPath(new URL('../server/scripts/', import.meta.url));

test('every connector test file runs, the four once left out among them, and none is left where no run picks it up', () => {
  const { run, stray } = connectorRun();
  const onDisk = readdirSync(client).filter((n) => n.endsWith('.test.mjs')).map((n) => `deploy/client/${n}`);
  assert.ok(onDisk.length > 60);
  for (const f of onDisk) assert.ok(run.includes(f), `${f} is not run`);
  for (const n of ['faults', 'pack', 'packorder', 'release']) assert.ok(run.includes(`deploy/client/connector-${n}.test.mjs`));
  assert.ok(run.includes('deploy/test-helper.test.mjs'));
  assert.deepEqual(stray, []);
});

test('a test file outside deploy/ and bridge/ is named as one no run picks up', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-helper-'));
  try {
    for (const d of ['deploy/client/connector', 'bridge/test', 'server/scripts', 'node_modules/x', '.claude/worktrees/w']) mkdirSync(join(root, d), { recursive: true });
    for (const f of ['deploy/client/a.test.mjs', 'deploy/client/connector/b.test.mjs', 'bridge/test/c.test.mjs', 'server/scripts/d.test.mjs', 'node_modules/x/e.test.mjs', '.claude/worktrees/w/f.test.mjs', 'deploy/client/g.mjs']) writeFileSync(join(root, f), '');
    const files = testFiles(root);
    assert.deepEqual(files, ['bridge/test/c.test.mjs', 'deploy/client/a.test.mjs', 'deploy/client/connector/b.test.mjs', 'server/scripts/d.test.mjs']);
    assert.deepEqual(connectorRun(files), { run: ['deploy/client/a.test.mjs', 'deploy/client/connector/b.test.mjs'], stray: ['server/scripts/d.test.mjs'] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('npm test runs vitest and then the helper with --all, not a list of files', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../server/package.json', import.meta.url)), 'utf8'));
  assert.equal(pkg.scripts['test:helper'], 'node scripts/test-helper.mjs --all');
  assert.equal(pkg.scripts.test, 'node scripts/test-full.mjs');
  const full = readFileSync(join(scripts, 'test-full.mjs'), 'utf8');
  assert.match(full, /'test-helper\.mjs'\), '--all'\]/);
});

/**
 * The real test-full.mjs in a throwaway server folder: a stand-in vitest that ends as told, and a stand-in helper that runs
 * real node:test files, one of them failing when seeded. The full run's output and exit code are what the test reads.
 */
function fullRun({ vitestFails, helperFails, args = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'test-full-'));
  try {
    mkdirSync(join(root, 'server', 'scripts'), { recursive: true });
    mkdirSync(join(root, 'server', 'node_modules', 'vitest'), { recursive: true });
    copyFileSync(join(scripts, 'test-full.mjs'), join(root, 'server', 'scripts', 'test-full.mjs'));
    writeFileSync(join(root, 'server', 'node_modules', 'vitest', 'vitest.mjs'), [
      "console.log('vitest args: ' + process.argv.slice(2).join(' '));",
      vitestFails
        ? "console.log(' FAIL  test/known.test.ts > a failure main already has'); console.log('      Tests  1 failed | 4 passed (5)'); for (let i = 0; i < 1000; i++) console.log('failure details and logs after the summary '.repeat(3)); process.exit(1);"
        : "console.log('      Tests  5 passed (5)');"
    ].join('\n'));
    writeFileSync(join(root, 'ok.test.mjs'), "import { test } from 'node:test'; test('helper ok', () => {});\n");
    if (helperFails) writeFileSync(join(root, 'seeded.test.mjs'), "import { test } from 'node:test'; test('seeded helper failure', () => { throw new Error('seeded'); });\n");
    writeFileSync(join(root, 'server', 'scripts', 'test-helper.mjs'), [
      "import { spawnSync } from 'node:child_process';",
      "import { readdirSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `const root = ${JSON.stringify(root)};`,
      "const files = readdirSync(root).filter((n) => n.endsWith('.test.mjs')).map((n) => join(root, n));",
      "const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });",
      "process.exit(r.status ?? 1);"
    ].join('\n'));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [join(root, 'server', 'scripts', 'test-full.mjs'), ...args], { encoding: 'utf8', timeout: 60_000, env });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a full run still runs and reports the helper tests when vitest has a failure, and a seeded helper failure fails it', () => {
  const r = fullRun({ vitestFails: true, helperFails: true });
  assert.notEqual(r.status, 0);
  // The helper tests ran after vitest, and their failure shows in the output and in the summary.
  assert.ok(r.out.indexOf('a failure main already has') < r.out.indexOf('seeded helper failure'), r.out);
  assert.match(r.out, /✖ seeded helper failure/);
  assert.match(r.out, /vitest: {7}FAILED \(exit 1\); Tests {2}1 failed \| 4 passed \(5\)/);
  assert.match(r.out, /helper tests: FAILED \(exit 1\); 1 failed \| 1 passed/);
});

test('a full run fails on a helper failure alone, passes only when both pass, and hands its arguments to vitest', () => {
  const helperOnly = fullRun({ vitestFails: false, helperFails: true });
  assert.notEqual(helperOnly.status, 0);
  assert.match(helperOnly.out, /vitest: {7}passed; Tests {2}5 passed \(5\)/);
  assert.match(helperOnly.out, /helper tests: FAILED \(exit 1\); 1 failed \| 1 passed/);
  const vitestOnly = fullRun({ vitestFails: true, helperFails: false });
  assert.notEqual(vitestOnly.status, 0);
  assert.match(vitestOnly.out, /helper tests: passed; 0 failed \| 1 passed/);
  const clean = fullRun({ vitestFails: false, helperFails: false, args: ['test/one.test.ts'] });
  assert.equal(clean.status, 0, clean.out);
  assert.match(clean.out, /vitest args: run test\/one\.test\.ts/);
  assert.match(clean.out, /helper tests: passed; 0 failed \| 1 passed/);
});

test('the helper runs its tests when started through a linked folder (a Windows junction or a symbolic link)', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-helper-link-'));
  try {
    symlinkSync(scripts, join(root, 'scripts'), 'junction');
    writeFileSync(join(root, 'ok.test.mjs'), "import { test } from 'node:test'; test('ran', () => {});\n");
    // Without NODE_TEST_CONTEXT the inner run reports to its own stdout rather than to this test runner.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'test-helper.mjs'), join(root, 'ok.test.mjs')], { encoding: 'utf8', timeout: 60_000, env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pass 1/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
