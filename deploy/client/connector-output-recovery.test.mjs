import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { folderIdentity } from './connector/paths.mjs';
import { cleanJobOutputs, describeJobOutputs, inspectJobOutputs } from './connector/soloJobOutputs.mjs';

const jobId = 'job_fixture_output';
const keep = ['result.txt'];
const fixture = (t, selected = keep) => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-export-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspace = join(root, jobId), kept = join(root, jobId + '-kept');
  mkdirSync(workspace);
  for (const name of selected) writeFileSync(join(workspace, name), 'finished work');
  const record = join(root, 'record.json');
  const files = inspectJobOutputs(workspace);
  const save = value => writeFileSync(record, JSON.stringify(value));
  save({ phase: 'allocated', root, rootIdentity: folderIdentity(root), identity: folderIdentity(workspace), files });
  const read = () => JSON.parse(readFileSync(record, 'utf8'));
  const cleanup = (saveRecord = save) => cleanJobOutputs({ workspace, prior: read(), jobId, keep: selected, catalog: describeJobOutputs(files), save: saveRecord });
  return { workspace, kept, record, read, save, cleanup };
};

const child = `
  import assert from 'node:assert/strict';
  import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
  import { cleanJobOutputs, describeJobOutputs } from ${JSON.stringify(new URL('./connector/soloJobOutputs.mjs', import.meta.url).href)};
  const [record, workspace, kept, jobId, point] = process.argv.slice(1);
  const prior = JSON.parse(readFileSync(record, 'utf8'));
  cleanJobOutputs({ workspace, prior, jobId, keep: ['result.txt'], catalog: describeJobOutputs(prior.files), save: next => {
    if (point === 'before-reservation') {
      assert.ok(next.exportStage && next.exportIdentity);
      process.exit(73);
    }
    if (next.phase === 'removing') {
      assert.deepEqual(readdirSync(kept), ['result.txt']);
      process.exit(73);
    }
    writeFileSync(record, JSON.stringify(next));
    if (point === 'after-reservation') process.exit(73);
  } });
`;

const partialCopy = `
  import fs from 'node:fs';
  import { basename } from 'node:path';
  import { syncBuiltinESMExports } from 'node:module';
  const [record, workspace, jobId] = process.argv.slice(1);
  const write = fs.writeFileSync;
  fs.writeFileSync = (path, data, options) => {
    if (basename(path) === 'result.txt') {
      write(path, data.subarray(0, 3), options);
      process.exit(73);
    }
    return write(path, data, options);
  };
  syncBuiltinESMExports();
  const { cleanJobOutputs, describeJobOutputs } = await import(${JSON.stringify(new URL('./connector/soloJobOutputs.mjs', import.meta.url).href)});
  const prior = JSON.parse(fs.readFileSync(record, 'utf8'));
  cleanJobOutputs({ workspace, prior, jobId, keep: prior.files.map(file => file.name), catalog: describeJobOutputs(prior.files),
    save: next => write(record, JSON.stringify(next)) });
`;

for (const changed of [false, true]) {
  test(`a crash partway through a kept file ${changed ? 'will not overwrite a changed private copy' : 'recovers without publishing a partial copy'}`, t => {
    const f = fixture(t);
    const exited = spawnSync(process.execPath, ['--input-type=module', '-e', partialCopy, f.record, f.workspace, jobId], { encoding: 'utf8' });
    assert.equal(exited.status, 73, exited.stderr);
    assert.equal(existsSync(f.kept), false);
    const pending = f.read();
    assert.ok(pending.exportStage.startsWith(`.conclave-kept-${jobId}-`));
    const staged = join(pending.root, pending.exportStage, keep[0]);
    assert.equal(pending.exportPending, keep[0]);
    assert.equal(readFileSync(staged, 'utf8'), 'fin');
    assert.equal(readFileSync(join(f.workspace, keep[0]), 'utf8'), 'finished work');
    if (changed) {
      writeFileSync(staged, 'unrelated bytes');
      assert.equal(f.cleanup(), 'export_failed');
      assert.equal(readFileSync(staged, 'utf8'), 'unrelated bytes');
      assert.equal(readFileSync(join(f.workspace, keep[0]), 'utf8'), 'finished work');
    } else {
      assert.equal(f.cleanup(), null);
      assert.equal(readFileSync(join(f.kept, keep[0]), 'utf8'), 'finished work');
      assert.equal(existsSync(f.workspace), false);
      assert.equal(f.read().exportPending, undefined);
    }
  });
}

test('a later partial copy resumes with an earlier complete file still in the private folder', t => {
  const selected = ['first.txt', 'result.txt'];
  const f = fixture(t, selected);
  const exited = spawnSync(process.execPath, ['--input-type=module', '-e', partialCopy, f.record, f.workspace, jobId], { encoding: 'utf8' });
  assert.equal(exited.status, 73, exited.stderr);
  const pending = f.read();
  const stage = join(pending.root, pending.exportStage);
  assert.deepEqual(readdirSync(stage).sort(), selected);
  assert.equal(readFileSync(join(stage, 'first.txt'), 'utf8'), 'finished work');
  assert.equal(f.cleanup(), null);
  assert.deepEqual(readdirSync(f.kept).sort(), selected);
  assert.equal(readFileSync(join(f.kept, 'result.txt'), 'utf8'), 'finished work');
});

test('a reservation from an earlier connector can still publish its kept files', t => {
  const f = fixture(t);
  const prior = f.read();
  const stage = mkdtempSync(join(prior.root, '.conclave-kept-'));
  f.save({ ...prior, exportIdentity: folderIdentity(stage), exportStage: basename(stage), keep });
  assert.equal(f.cleanup(), null);
  assert.equal(readFileSync(join(f.kept, keep[0]), 'utf8'), 'finished work');
});

for (const point of ['before-reservation', 'after-reservation', 'after-publication']) {
  test(`kept Files output recovers after a crash ${point.replaceAll('-', ' ')}`, t => {
    const f = fixture(t);
    const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', child, f.record, f.workspace, f.kept, jobId, point], { encoding: 'utf8' });
    assert.equal(stopped.status, 73, stopped.stderr);
    assert.equal(existsSync(f.kept), point === 'after-publication');
    assert.equal(readFileSync(join(f.workspace, keep[0]), 'utf8'), 'finished work');
    assert.equal(f.cleanup(), null);
    assert.equal(readFileSync(join(f.kept, keep[0]), 'utf8'), 'finished work');
    assert.equal(existsSync(f.workspace), false);
    if (point !== 'before-reservation') assert.equal(existsSync(join(f.kept, '..', f.read().exportStage)), false);
  });
}

for (const existing of [null, 'unrelated.txt']) {
  test(`a kept-output reservation refuses an unrelated ${existing ? 'nonempty' : 'empty'} folder at its public path`, t => {
    const f = fixture(t);
    assert.equal(f.cleanup(next => {
      f.save(next);
      mkdirSync(f.kept);
      if (existing) writeFileSync(join(f.kept, existing), 'another folder\'s content');
    }), 'export_failed');
    assert.ok(f.read().exportIdentity, 'the unrelated folder appeared after the reservation was saved');
    assert.equal(f.cleanup(), 'export_failed');
    assert.deepEqual(readdirSync(f.kept), existing ? [existing] : []);
    if (existing) assert.equal(readFileSync(join(f.kept, existing), 'utf8'), 'another folder\'s content');
    assert.equal(readFileSync(join(f.workspace, keep[0]), 'utf8'), 'finished work');
  });
}
