/**
 * `npm run test:helper` finds the connector's test files itself (server/scripts/test-files.mjs, docs/getting-started.md):
 * every `*.test.mjs` under deploy/ runs, and a test file outside deploy/ and bridge/ fails the run before any test starts.
 * Plain node:test, run with `npm run test:helper` in server/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  assert.ok(run.includes('deploy/check-module-leaks.test.mjs'));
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

test('npm test runs the helper with --all, not a list of files', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../server/package.json', import.meta.url)), 'utf8'));
  assert.equal(pkg.scripts['test:helper'], 'node scripts/test-helper.mjs --all');
  assert.match(pkg.scripts.test, /npm run test:helper/);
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
