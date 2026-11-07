#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function git(repo, args, allowed = [0]) {
  const r = spawnSync('git', ['-C', repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (!allowed.includes(r.status)) throw new Error(r.stderr.toString().trim() || 'git did not finish the check');
  return r.stdout;
}

const fold = (text) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
const utf8 = new TextDecoder('utf-8', { fatal: true });
const utf16 = new TextDecoder('utf-16le', { fatal: true });
const utf16be = new TextDecoder('utf-16be', { fatal: true });
function blobText(bytes) {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return utf16.decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16be.decode(bytes);
    if (bytes.includes(0)) {
      // ASCII-heavy UTF-16 without a BOM still has a clear byte order. Unknown binary data fails closed.
      if (bytes.length % 2 !== 0) return null;
      const zeroes = [0,0];
      bytes.forEach((byte,index) => { if (!byte) zeroes[index % 2]++; });
      if (zeroes[1] >= bytes.length/4 && zeroes[0] === 0) return utf16.decode(bytes);
      if (zeroes[0] >= bytes.length/4 && zeroes[1] === 0) return utf16be.decode(bytes);
      return null;
    }
    return utf8.decode(bytes);
  } catch { return null; }
}

function parseList(file) {
  const lines = readFileSync(file, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/);
  if (lines.shift()?.trim() !== 'conclave-private-deny/1') throw new Error('The deny list needs the conclave-private-deny/1 header.');
  const needles = new Set(), exemptions = new Map(), identities = new Set();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const allowed = /^(?:migration|blob) ([0-9a-f]{40,64}) ([^\s][^\0]*)$/.exec(line);
    if (allowed) {
      if (exemptions.has(allowed[2])) throw new Error('Duplicate blob exception.');
      exemptions.set(allowed[2], allowed[1]);
      continue;
    }
    const identity = /^identity ([^<>\x00-\x1f]+) <([a-z0-9][a-z0-9+_-]*@users\.noreply\.github\.com)>$/.exec(line);
    if (identity) {
      const key = identity[1] + '\0' + identity[2];
      if (identities.has(key)) throw new Error('Duplicate identity exception.');
      identities.add(key);
      continue;
    }
    if (line.includes(' //') || /^(?:migration|blob|identity)\s/i.test(line) || /[\x00-\x1f]/.test(line)) throw new Error('Malformed deny-list entry.');
    needles.add(fold(line));
  }
  if (!needles.size) throw new Error('The private deny list is empty.');
  return { needles, exemptions, identities };
}

function check([file, repo, base, tip, ...pushRefs]) {
  if (!file || !repo || !base || !tip) throw new Error('Usage: node check-module-leaks.mjs <private-deny-list> <repository> <upstream> <tip> [pushed-ref...]');
  const {needles, exemptions, identities} = parseList(file);
  const contains = (text) => { const value = fold(text); return [...needles].some((pattern) => value.includes(pattern)); };
  const privateIdentity = (name, email) => !identities.has(name + '\0' + email) && contains(`${name} <${email}>`);
  const resolve = (value) => git(repo, ['rev-parse', '--verify', '--end-of-options', value+'^{commit}']).toString().trim();
  const upstream = resolve(base), head = resolve(tip);
  if (upstream === head) throw new Error('The upstream and tip have no commits between them.');
  git(repo, ['merge-base', '--is-ancestor', upstream, head]);
  const commits = git(repo, ['rev-list', head, '^'+upstream]).toString().trim().split(/\s+/);
  const failures = new Set(), scanned = new Map();
  for (const ref of [tip, ...pushRefs]) if (contains('/'+ref)) failures.add('Private reference in ref '+JSON.stringify(ref));
  for (const commit of commits) {
    const [author, authorEmail, committer, committerEmail, ...body] = git(repo,
      ['show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B', commit]).toString().split('\0');
    if (privateIdentity(author, authorEmail) || privateIdentity(committer, committerEmail) || contains(body.join('\0'))) {
      failures.add('Private reference in commit '+commit);
    }
    const paths = ['.', ':(exclude)site'];
    const records = git(repo, ['diff-tree', '--root', '-m', '--no-renames', '--no-commit-id', '-r', '--raw', '-z', commit, '--', ...paths]).toString().split('\0');
    for (let i=0; i+1<records.length && records[i]; i+=2) {
      const fields=records[i].match(/^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [A-Z]$/);
      if (!fields) throw new Error('Could not parse a changed path in '+commit);
      const path=records[i+1], [,mode,hash]=fields;
      if (contains('/'+path)) failures.add('Private reference in path '+JSON.stringify(path));
      if (mode==='000000' || exemptions.get(path)===hash) continue;
      if (/\b(?:id_rsa|id_ed25519|ssh-badge-ca)(?:$|\.)|\.(?:pem|pfx|p12|key)$/i.test(path) || /(?:^|\/)(?:release-keys|keyfile|keys)\.json$/i.test(path)) {
        failures.add('Unscannable sensitive file '+JSON.stringify(path));
        continue;
      }
      if (!scanned.has(hash)) {
        const value = mode==='160000' ? null : blobText(git(repo,['cat-file','blob',hash]));
        scanned.set(hash, value===null ? 'unscannable' : contains(value) ? 'private' : 'clean');
      }
      const status = scanned.get(hash);
      if (status !== 'clean') failures.add((status==='private' ? 'Private reference in blob ' : 'Unscannable blob ')+JSON.stringify(path)+' at '+commit);
    }
  }
  for (const finding of failures) console.error(finding);
  if (failures.size) return 1;
  console.log('No private references in the checked upstream range, commit identities or refs.');
  return 0;
}
try { process.exitCode = check(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 2; }
