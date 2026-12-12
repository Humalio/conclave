import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { testCa } from '../../server/test/test-ca.mjs';
import { addDestination, reportDestinations, resolveRepositoryDestination, selectRepositoryFile } from './connector/destinations.mjs';
import { runProjectRepositories, syncProjectRepository } from './connector/projectRepository.mjs';

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
  '-c', 'commit.gpgSign=false', '-C', dir, ...args], { encoding: 'utf8' }).trimEnd();

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'repository-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 4 }));
  const dir = name => { const p = join(root, name); mkdirSync(p); return p; };
  const a = dir('a'), b = dir('b'), c = dir('c');
  const data = { shared: null, checkpoint: null };
  const api = {
    read: async kind => data[kind],
    put: async (kind, body) => {
      if ((data[kind]?.head ?? null) !== body.base) throw new Error('remote_changed');
      data[kind] = body;
    },
  };
  const sync = (folder, options = {}, selected = []) => syncProjectRepository({ folder, api, selected, scratch: root,
    attachment: { id: folder, branch: 'main', head: data.shared?.head ?? null, checkpoint: data.checkpoint?.head ?? null, ...options } });
  git(a, 'init', '-q', '-b', 'main');
  git(a, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(a, 'notes'), 'base\n');
  git(a, 'add', '.');
  git(a, 'commit', '-qm', 'base');
  return { a, b, c, data, sync, api };
}

test('two working copies publish commits, fast-forward, preserve conflicting offline commits and refuse branch switches', async t => {
  const { a, b, data, sync } = fixture(t);
  assert.equal((await sync(a)).status, 'synced');
  assert.equal((await sync(b)).status, 'synced');
  assert.equal(git(a, 'rev-parse', 'HEAD'), git(b, 'rev-parse', 'HEAD'));
  writeFileSync(join(a, '.git', 'hooks', 'post-merge'), '#!/bin/sh\necho invoked > hook-ran\n', { mode: 0o755 });
  writeFileSync(join(b, 'notes'), 'B\n');
  git(b, 'commit', '-qam', 'B');
  await sync(b);
  await sync(a);
  assert.match(readFileSync(join(a, 'notes'), 'utf8'), /^B\r?\n$/);
  assert.equal(existsSync(join(a, 'hook-ran')), false);
  for (const [folder, value] of [[a, 'A'], [b, 'B2']]) {
    writeFileSync(join(folder, 'notes'), value);
    git(folder, 'commit', '-qam', value);
  }
  await sync(a);
  const old = git(b, 'rev-parse', 'HEAD');
  assert.equal((await sync(b)).status, 'diverged');
  assert.equal(git(b, 'rev-parse', 'HEAD'), old);
  assert.equal(readFileSync(join(b, 'notes'), 'utf8'), 'B2');
  git(b, 'switch', '-qc', 'feature');
  assert.equal((await sync(b)).status, 'diverged');
  assert.equal(data.shared.head, git(a, 'rev-parse', 'HEAD'));
});

test('restore staged, unstaged and selected untracked files, preserve ignored work and reject stale private checkpoint writes', async t => {
  const { a, b, c, data, sync, api } = fixture(t);
  await sync(a);
  writeFileSync(join(a, 'notes'), 'staged\n');
  git(a, 'add', 'notes');
  writeFileSync(join(a, 'notes'), 'working\n');
  writeFileSync(join(a, 'chosen'), 'chosen');
  writeFileSync(join(a, 'local'), 'local');
  const branch = git(a, 'rev-parse', 'HEAD');
  const saved = await sync(a, {}, ['chosen']);
  assert.equal(saved.status, 'dirty');
  assert.equal(saved.checkpoint, data.checkpoint.head);
  assert.equal(saved.unselected, 1);
  assert.equal(git(a, 'rev-parse', 'HEAD'), branch);
  assert.equal(git(a, 'show', ':notes'), 'staged');
  api.select = () => { throw new Error('interrupted'); };
  await assert.rejects(sync(b, { resume: true }), /interrupted/);
  const restoredSelection = new Set();
  api.select = file => restoredSelection.add(file);
  assert.equal((await sync(b, { resume: true })).resumed, data.checkpoint.head);
  assert.deepEqual([...restoredSelection], ['chosen']);
  assert.equal(git(b, 'show', ':notes'), 'staged');
  assert.match(readFileSync(join(b, 'notes'), 'utf8'), /^working\r?\n$/);
  assert.equal(readFileSync(join(b, 'chosen'), 'utf8'), 'chosen');
  assert.equal(existsSync(join(b, 'local')), false);
  assert.match(git(b, 'status', '--porcelain'), /\?\? chosen/);
  writeFileSync(join(b, 'notes'), 'new on B');
  await sync(b, {}, ['chosen']);
  const newer = data.checkpoint.head;
  assert.equal((await sync(a, {}, ['chosen'])).status, 'diverged');
  assert.equal(data.checkpoint.head, newer);
  await sync(c, { resume: true });
  assert.equal(readFileSync(join(c, 'notes'), 'utf8'), 'new on B');
});

test('retry after an upload receipt is lost preserves the index, commits and configured remote', async t => {
  const { a, b, data, sync, api } = fixture(t);
  git(a, 'remote', 'add', 'origin', 'https://example.invalid/never-contacted');
  writeFileSync(join(a, 'notes'), 'prepared');
  git(a, 'add', 'notes');
  const send = api.put;
  api.put = async (...args) => { await send(...args); throw new Error('offline'); };
  await assert.rejects(sync(a), /offline/);
  const snapshot = data.checkpoint.head;
  api.put = send;
  assert.equal((await sync(a)).checkpoint, snapshot);
  assert.equal(git(a, 'show', ':notes'), 'prepared');
  assert.equal(git(a, 'remote', 'get-url', 'origin'), 'https://example.invalid/never-contacted');
  await sync(b, { resume: true });
  assert.equal(git(b, 'show', ':notes'), 'prepared');
});

test('unrelated checkouts, untracked collisions and non-repository destinations keep their data', async t => {
  const { a, b, c, data, sync } = fixture(t);
  await sync(a);
  writeFileSync(join(b, 'notes'), 'mine');
  await assert.rejects(sync(b));
  assert.equal(readFileSync(join(b, 'notes'), 'utf8'), 'mine');
  git(b, 'init', '-qb', 'main');
  assert.equal((await sync(b)).status, 'waiting');
  git(b, 'add', 'notes');
  git(b, 'commit', '-qm', 'other root');
  assert.equal((await sync(b)).status, 'diverged');
  assert.equal(readFileSync(join(b, 'notes'), 'utf8'), 'mine');
  await sync(c);
  writeFileSync(join(c, '.env'), 'fake=1');
  git(c, 'add', '.env');
  await assert.rejects(sync(c), /excluded_checkpoint_file/);
  assert.equal(data.checkpoint, null);
});

test('worker transfers a large Git history over pinned HTTPS only to an approved destination', async t => {
  const { a, b, c, data, sync } = fixture(t);
  const bytes = randomBytes(5 * 1024 * 1024);
  writeFileSync(join(a, 'artifact.bin'), bytes);
  git(a, 'add', '.');
  git(a, 'commit', '-qm', 'binary artifact');
  await sync(a);
  assert.ok(data.shared.bundle.length > 4 * 1024 * 1024);
  const home = c, key = 'fixture';
  const { destination } = addDestination(home, b, 'Target', { hubKey: key, repositorySync: true });
  const [approved] = reportDestinations(home, true, key);
  assert.equal(reportDestinations(home, true, 'other')[0].repository_approval, undefined);
  const attachment = { id: 'target', destination_id: destination.id, approval: approved.repository_approval,
    branch: 'main', head: data.shared.head, checkpoint: null };
  const statuses = [];
  const pki = testCa();
  const server = https.createServer({ cert: pki.leafPem, key: pki.leafKey }, async (req, res) => {
    if (req.headers.authorization !== 'Bearer fixture') { res.writeHead(403); res.end(); return; }
    let result = {};
    if (req.url.endsWith('/shared')) result = data.shared;
    else if (req.url.endsWith('/status')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      statuses.push(JSON.parse(Buffer.concat(chunks).toString()));
    } else result = { attachments: [attachment] };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agent = new https.Agent({ ca: pki.caPem });
  t.after(() => { agent.destroy(); server.close(); });
  const hub = { origin: 'https://127.0.0.1:' + server.address().port, agent };
  const run = () => runProjectRepositories(home, key, hub, { Authorization: 'Bearer fixture' });
  await run();
  assert.equal(statuses.at(-1).status, 'synced');
  assert.deepEqual(readFileSync(join(b, 'artifact.bin')), bytes);
  const count = statuses.length;
  addDestination(home, b, 'Target', { hubKey: key, repositorySync: false });
  await run();
  assert.equal(statuses.length, count);
});

test('local selection is exact and bound to the approved hub and folder', t => {
  const { a, c: home } = fixture(t);
  const hubKey = 'chosen-hub';
  const { destination } = addDestination(home, a, 'Local', { hubKey, repositorySync: true });
  const target = { destination_id: destination.id, approval: reportDestinations(home, false, hubKey)[0].repository_approval };
  writeFileSync(join(a, '.gitignore'), 'ignored\n');
  for (const file of ['draft.txt', 'ignored', '.env']) writeFileSync(join(a, file), 'example');
  const select = file => selectRepositoryFile(home, hubKey, target.destination_id, file, true);
  for (const path of ['../file', 'ignored', '.env', 'notes', 'missing', '*']) assert.throws(() => select(path));
  assert.throws(() => selectRepositoryFile(home, 'elsewhere', target.destination_id, 'draft.txt', true));
  select('draft.txt');
  assert.deepEqual(resolveRepositoryDestination(home, hubKey, target).selected, ['draft.txt']);
  selectRepositoryFile(home, hubKey, target.destination_id, 'draft.txt', false);
  assert.deepEqual(resolveRepositoryDestination(home, hubKey, target).selected, []);
});

