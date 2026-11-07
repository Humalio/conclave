import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const gate=fileURLToPath(new URL('./check-module-leaks.mjs',import.meta.url));
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'gate-fixture-'));
  const repo=join(root,'repo');
  mkdirSync(repo);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const list=join(root,'deny.txt');
  writeFileSync(list,'conclave-private-deny/1\nprivate phrase\n/internal/module.ts\n#sample-route\n');
  const git=(...args)=>{
    const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  git('init','-q');
  git('config','user.email','fixture@example.invalid');
  git('config','user.name','Fixture');
  git('config','commit.gpgsign','false');
  git('commit','--allow-empty','-qm','start');
  const base=git('rev-parse','HEAD');
  const run=(...args)=>spawnSync(process.execPath,[gate,list,repo,base,...args],{encoding:'utf8'});
  const commit=(message='change')=>{git('add','.');git('commit','--allow-empty','-qm',message);};
  return {repo,list,git,base,run,commit};
}

test('scans dirty history, Unicode and symlinks without printing the matched phrase', (t)=>{
  const f=fixture(t);
  writeFileSync(join(f.repo,'notes'),Buffer.from('\ufeffprivate\nphrase','utf16le'));
  f.commit();
  writeFileSync(join(f.repo,'notes'),'clear');
  f.commit();
  const result=f.run('HEAD');
  assert.equal(result.status,1);
  assert.match(result.stderr,/Private reference in blob "notes"/);
  assert.doesNotMatch(result.stderr,/private phrase/i);
  const link=spawnSync('git',['-C',f.repo,'hash-object','-w','--stdin'],{input:'private phrase',encoding:'utf8'});
  assert.equal(link.status,0);
  f.git('update-index','--add','--cacheinfo','120000,'+link.stdout.trim()+',link');
  f.git('commit','-qm','link update');
  assert.match(f.run('HEAD').stderr,/Private reference in blob "link"/);
});

test('checks paths, identities and refs and fails closed for binary blobs and invalid arguments', (t)=>{
  const f=fixture(t);
  assert.equal(f.run().status,2);
  assert.equal(f.run('HEAD').status,2);
  f.commit();
  assert.equal(f.run('HEAD').status,0);
  assert.match(f.run('HEAD','refs/heads/#sample-route').stderr,/Private reference in ref/);
  assert.match(f.run('HEAD','refs/heads/private phrase').stderr,/Private reference in ref/);
  f.git('config','user.name','private phrase');
  mkdirSync(join(f.repo,'internal'));
  writeFileSync(join(f.repo,'internal','module.ts'),Buffer.from([0x80,0x00,0xef]));
  f.commit();
  const result=f.run('HEAD');
  assert.match(result.stderr,/Private reference in commit/);
  assert.match(result.stderr,/Private reference in path "internal\/module.ts"/);
  assert.match(result.stderr,/Unscannable blob/);
  writeFileSync(f.list,'conclave-private-deny/1\nprivate phrase // error\n');
  assert.equal(f.run('HEAD').status,2);
});

test('an exact noreply exception applies independently to author and committer only', (t) => {
  const f = fixture(t);
  const email = '123+fixture@users.noreply.github.com';
  writeFileSync(f.list, `conclave-private-deny/1\nprivate phrase\nidentity private phrase <${email}>\n`);
  f.git('config', 'user.name', 'private phrase');
  f.git('config', 'user.email', email);
  f.commit();
  assert.equal(f.run('HEAD').status, 0);
  assert.match(f.run('HEAD', 'refs/heads/private phrase').stderr, /Private reference in ref/);
  f.git('commit', '--allow-empty', '--author=private phrase <different@example.invalid>', '-qm', 'change');
  assert.match(f.run('HEAD').stderr, /Private reference in commit/);
  f.git('reset', '--soft', 'HEAD^');
  f.git('config', 'user.email', 'different@example.invalid');
  f.git('commit', '--allow-empty', `--author=private phrase <${email}>`, '-qm', 'change');
  assert.match(f.run('HEAD').stderr, /Private reference in commit/);
  f.git('reset', '--soft', 'HEAD^');
  f.git('config', 'user.email', email);
  f.commit('private phrase');
  assert.match(f.run('HEAD').stderr, /Private reference in commit/);
});
