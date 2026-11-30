import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { mcpEntry, SERVER_NAME, writeMcpEntry } from './connector/entries.mjs';
import { record, entries } from './connector/manifest.mjs';
import { canonicalFolder } from './connector/paths.mjs';
import { bindFolder, resolveFolder, registryPath } from './connector/registry.mjs';

const cli = fileURLToPath(new URL('./conclave.mjs', import.meta.url));

function setup(t) {
  const tmp = mkdtempSync(join(process.env.CONCLAVE_TEST_TMP ?? tmpdir(), 'conclave-folder-move-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const base = canonicalFolder(tmp);
  const home = join(base, 'connector home'), from = join(base, 'Old Hub'), to = join(base, 'New Hub');
  const folders = ['Project A', 'Project B'].map((project) => join(from, project, 'session'));
  mkdirSync(home);
  folders.forEach((folder, index) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'work.txt'), `project ${index}`);
    const installed = mcpEntry({ node: process.execPath, connector: cli, folder });
    writeMcpEntry(folder, installed);
    bindFolder(home, folder, { hubId: 'hub-one', caSha256: '1'.repeat(64), agent: `agent-${index}`, agentId: `agt_${index}`, team: { id: 'team-one' } });
    const ctx = { home, folders };
    record(home, { kind: 'mcp_entry', target: join(folder, '.mcp.json'), folder, pointer: `mcpServers.${SERVER_NAME}`, installed }, ctx);
    record(home, { kind: 'registry_entry', target: registryPath(home), folder, pointer: `folders.${folder}`, installed: { hub_id: 'hub-one' } }, ctx);
  });
  const run = (...args) => spawnSync(process.execPath, [cli, 'move-folders', ...args], {
    cwd: base, env: { ...process.env, CONCLAVE_HOME: home, CONCLAVE_KEY_STORE: 'file' }, encoding: 'utf8',
  });
  return { home, from, to, folders, run, args: ['--from', from, '--to', to] };
}

test('previews, renames, and rolls back a tree of existing registrations', (t) => {
  const { home, from, to, folders, run, args } = setup(t);
  const originals = folders.map((folder) => resolveFolder(home, folder).binding);
  const originalRegistry = readFileSync(registryPath(home), 'utf8');
  assert.match(run(...args).stdout, /Preview only/);
  assert.equal(existsSync(to), false);
  const applied = run(...args, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(from), false);
  assert.equal(readFileSync(join(to, 'Project A', 'session', 'work.txt'), 'utf8'), 'project 0');
  const journal = readFileSync(join(home, 'folder-move.json'), 'utf8');
  assert.ok(!journal.includes('Project A'), 'the rollback data is encrypted');
  folders.forEach((folder, i) => {
    const moved = join(to, `Project ${i ? 'B' : 'A'}`, 'session');
    const binding = resolveFolder(home, moved).binding;
    for (const field of ['agent_id', 'hub_id', 'agent', 'identity', 'team']) assert.equal(binding[field], originals[i][field]);
    assert.equal(resolveFolder(home, folder).reason, 'not_registered');
    const file = JSON.parse(readFileSync(join(moved, '.mcp.json'), 'utf8'));
    assert.equal(file.mcpServers[SERVER_NAME].args[2], moved);
    assert.ok(entries(home).some((entry) => entry.kind === 'mcp_entry' && entry.folder === moved && entry.installed.args[2] === moved));
  });
  const restored = run('--rollback');
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(existsSync(to), false);
  assert.equal(readFileSync(registryPath(home), 'utf8'), originalRegistry);
  assert.equal(existsSync(join(home, 'folder-move.json')), false);
});

test('refuses a destination collision and retains rollback until finalized', (t) => {
  const { home, from, to, run, args } = setup(t);
  mkdirSync(to);
  assert.match(run(...args, '--apply').stderr, /unused sibling/);
  assert.equal(existsSync(from), true);
  rmdirSync(to);
  const applied = run(...args, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const finalized = run('--finish');
  assert.equal(finalized.status, 0, finalized.stderr);
  assert.equal(existsSync(join(home, 'folder-move.json')), false);
  assert.equal(existsSync(from), false);
  assert.equal(existsSync(to), true);
});

test('refuses redirected Git metadata and protects later edits during rollback', (t) => {
  const { home, to, folders, run, args } = setup(t);
  const gitFile = join(folders[0], '.git');
  writeFileSync(gitFile, 'gitdir: elsewhere');
  assert.match(run(...args).stderr, /Git worktree metadata/);
  rmSync(gitFile);
  const applied = run(...args, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const mcp = join(to, 'Project A', 'session', '.mcp.json');
  const after = readFileSync(mcp);
  writeFileSync(mcp, '{}');
  assert.match(run('--rollback').stderr, /Changed since the move began/);
  assert.equal(readFileSync(mcp, 'utf8'), '{}');
  assert.equal(existsSync(join(home, 'folder-move.json')), true);
  writeFileSync(mcp, after);
  const restored = run('--rollback');
  assert.equal(restored.status, 0, restored.stderr);
});
