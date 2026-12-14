/** Synchronize one locally approved branch. The hub stores Git bundles; origin is never contacted. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, lstat, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { download, request } from './hubclient.mjs';
import { holdsKey, neverPacked } from './pack.mjs';
import { pathKey } from './paths.mjs';
import { gitPath } from './entries.mjs';
import { unsafeRepoConfig } from './commit.mjs';
import { readKeyFile } from './keyfile.mjs';
import { reportDestinations, resolveRepositoryDestination, selectRepositoryFile } from './destinations.mjs';

const execute = promisify(execFile);
const OID = /^[a-f0-9]{40}$/;
const LIMIT = 32 * 1024 * 1024;
const snapshotRef = 'refs/heads/snapshot';
const busyFolders = new Set();
const splitNames = s => s.split('\0').filter(Boolean);
const identity = {
  GIT_AUTHOR_NAME: 'Conclave checkpoint', GIT_AUTHOR_EMAIL: 'checkpoint@conclave.invalid',
  GIT_COMMITTER_NAME: 'Conclave checkpoint', GIT_COMMITTER_EMAIL: 'checkpoint@conclave.invalid',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

export function repositoryPairingCurrent(home, hubKey, original) {
  const keys = readKeyFile(home);
  const section = keys.ok && keys.data.hubs?.[hubKey];
  return Boolean(section && !section.disconnected_at && section.origin === original.origin &&
    section.hub_id === original.hub_id && section.ca_sha256 === original.ca_sha256 && section.app_key === original.app_key);
}

export async function syncProjectRepository({ folder, scratch, attachment, selected = [], gitBin = 'git', api, approved = () => true }) {
  const branch = attachment.branch || 'main';
  const check = () => { if (!approved()) throw new Error('folder_approval_changed'); };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
  const filterConfig = [];
  const run = async (dir, args, extra = {}) => {
    check();
    try {
      const r = await execute(gitBin, ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-c', 'core.fsmonitor=false', '-c', 'core.protectNTFS=true', '-c', 'core.protectHFS=true', '-c', 'commit.gpgSign=false',
        '-c', 'gc.auto=0', '-c', 'submodule.recurse=false', ...filterConfig, '-C', dir, ...args], { windowsHide: true, timeout: 120000, maxBuffer: LIMIT + 1,
        encoding: 'buffer', env: { ...env, ...identity, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'file', ...extra } });
      return r.stdout;
    } catch (e) { throw Object.assign(new Error('git_' + args[0] + '_failed'), { code: e.code }); }
  };
  const git = async (args, extra) => (await run(folder, args, extra)).toString().trimEnd();
  const oid = async ref => {
    try { return await git(['rev-parse', '--verify', '--quiet', ref + '^{commit}']); }
    catch (e) { if (e.code === 1) return null; throw e; }
  };
  const ancestor = async (a, b) => {
    try { await git(['merge-base', '--is-ancestor', a, b]); return true; }
    catch (e) { if (e.code === 1) return false; throw e; }
  };
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const tmp = await mkdtemp(join(scratch, 'sync-'));
  const current = () => git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(e => { if (e.code === 1) return null; throw e; });
  const dirtyState = () => run(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  const tag = createHash('sha256').update(String(attachment.id)).digest('hex').slice(0, 24);
  const remoteRef = 'refs/conclave/shared/' + tag;
  const checkpointRef = 'refs/conclave/checkpoint/' + tag;
  const pendingRef = 'refs/conclave/publishing/' + tag;
  const bundlePath = join(tmp, 'transfer.bundle');
  // A history over the limit is refused for that head: it is not packed again until the commit or the draft changes.
  const tooLargeFile = join(scratch, 'too-large.json');
  const tooLargeKey = String(attachment.id) + ':' + String(attachment.branch || 'main');
  const tooLarge = async () => { try { return JSON.parse(await readFile(tooLargeFile, 'utf8')); } catch { return {}; } };
  const noteTooLarge = async (kind, head) => {
    const all = await tooLarge();
    if (head) all[tooLargeKey + ':' + kind] = head; else delete all[tooLargeKey + ':' + kind];
    await writeFile(tooLargeFile, JSON.stringify(all), { mode: 0o600 });
  };
  const refuseTooLarge = async (kind, head) => { await noteTooLarge(kind, head); throw new Error('bundle_too_large'); };
  async function publish(kind, base, head) {
    if ((await tooLarge())[tooLargeKey + ':' + kind] === head) throw new Error('bundle_too_large');
    // Git's own count of the history's packed size, before any packing. A loose object counts more than it packs to,
    // so only a history well past the limit is refused from the estimate; the bundle's own size decides the rest.
    const estimate = await git(['rev-list', '--objects', '--disk-usage', head]).then(Number, () => NaN);
    if (estimate > 2 * LIMIT) await refuseTooLarge(kind, head);
    const bare = join(tmp, kind + '.git');
    await run(tmp, ['init', '--bare', '--quiet', bare]);
    const objectDir = await git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    const alternate = { GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDir };
    await run(bare, ['update-ref', snapshotRef, head], alternate);
    await run(bare, ['bundle', 'create', bundlePath, snapshotRef], alternate);
    if ((await stat(bundlePath)).size > LIMIT) await refuseTooLarge(kind, head);
    const bundle = (await readFile(bundlePath)).toString('base64');
    check();
    await api.put(kind, { base, head, bundle });
    if ((await tooLarge())[tooLargeKey + ':' + kind]) await noteTooLarge(kind, null);
  }
  async function receive(kind, head, ref) {
    if (!OID.test(head)) throw new Error('invalid_head');
    if (!await oid(head)) {
      check();
      const data = await api.read(kind);
      if (data.head !== head || typeof data.bundle !== 'string' || data.bundle.length > Math.ceil(LIMIT / 3) * 4)
        throw new Error('remote_changed');
      await writeFile(bundlePath, Buffer.from(data.bundle, 'base64'), { mode: 0o600 });
      if ((await git(['bundle', 'list-heads', bundlePath])) !== head + ' ' + snapshotRef) throw new Error('invalid_bundle');
      await git(['bundle', 'unbundle', bundlePath]);
      if (await oid(head) !== head) throw new Error('invalid_bundle');
    }
    await git(['update-ref', ref, head]);
  }
  async function snapshot(head) {
    const stagedIndex = join(tmp, 'staged.index');
    await copyFile(await git(['rev-parse', '--path-format=absolute', '--git-path', 'index']), stagedIndex);
    const staged = await git(['write-tree'], { GIT_INDEX_FILE: stagedIndex });
    const options = { GIT_INDEX_FILE: join(tmp, 'work.index') };
    await git(['read-tree', staged], options);
    await git(['add', '--update', '--', '.'], options);
    const available = new Set(splitNames((await run(folder, ['ls-files', '--others', '--exclude-standard', '-z'])).toString()));
    for (const path of selected) {
      if (!available.has(path)) continue;
      const full = join(folder, path);
      if (isAbsolute(path) || path.split(/[\\/]/).some(s => !s || s === '..' || s === '.') ||
          neverPacked(path) || pathKey(await realpath(full)) !== pathKey(resolve(full)) || !(await lstat(full)).isFile())
        throw new Error('excluded_checkpoint_file');
      await git(['add', '--', path], options);
    }
    const work = await git(['write-tree'], options);
    const changes = async tree => splitNames((await run(folder, ['diff-tree', '--no-commit-id', '-r', '-z', '--name-only', '--no-renames', head, tree])).toString());
    for (const tree of new Set([staged, work])) {
      for (const path of await changes(tree)) {
        if (neverPacked(path)) throw new Error('excluded_checkpoint_file');
        const entry = await git(['ls-tree', tree, '--', path]);
        if (!entry) continue;
        const match = /^([0-7]+) blob ([a-f0-9]{40})\t/.exec(entry);
        if (!match || Number(await git(['cat-file', '-s', match[2]])) > LIMIT ||
            holdsKey(await run(folder, ['cat-file', 'blob', match[2]]))) throw new Error('excluded_checkpoint_file');
      }
    }
    const indexCommit = await git(['commit-tree', staged, '-p', head, '-m', 'Conclave staged files']);
    return await git(['commit-tree', work, '-p', head, '-p', indexCommit, '-m', 'Conclave working files']);
  }
  try {
    await git(['check-ref-format', '--branch', branch]);
    if (branch.startsWith('-') || branch.includes('@{') || branch === 'HEAD') throw new Error('invalid_branch');
    const names = await readdir(folder);
    if (!names.length) await git(['init', '--quiet', '--template=', '--initial-branch=' + branch]);
    const dotGit = join(folder, '.git');
    const dotStat = await lstat(dotGit);
    if (dotStat.isSymbolicLink() || !(dotStat.isFile() || dotStat.isDirectory())) throw new Error('not_repository_root');
    if (pathKey(await realpath(await git(['rev-parse', '--show-toplevel']))) !== pathKey(await realpath(folder))) throw new Error('not_repository_root');
    const metadata = await git(['rev-parse', '--absolute-git-dir']);
    const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (dotStat.isFile()) {
      const backlink = (await readFile(join(metadata, 'gitdir'), 'utf8')).trimEnd();
      if (pathKey(await realpath(resolve(metadata, backlink))) !== pathKey(await realpath(dotGit))) throw new Error('invalid_worktree_binding');
    }
    if (unsafeRepoConfig(gitBin, common)) throw new Error('unsupported_repository_config');
    if ((await readdir(metadata)).includes('config.worktree')) throw new Error('unsupported_worktree_config');
    // A checked-out .gitattributes must not be able to launch a filter from the
    // user's global configuration. Fail explicitly when such a filter is required.
    const drivers = await run(folder, ['config', '--null', '--name-only', '--get-regexp', '^filter[.].*[.](process|clean|smudge)$'])
      .catch(e => { if (e.code === 1) return Buffer.alloc(0); throw e; });
    for (const prefix of new Set(splitNames(drivers.toString()).map(key => key.slice(0, key.lastIndexOf('.'))))) {
      filterConfig.push('-c', prefix + '.clean=', '-c', prefix + '.smudge=', '-c', prefix + '.process=', '-c', prefix + '.required=true');
    }
    let head = await oid('HEAD');
    let confirmed = await oid(checkpointRef);
    if (attachment.checkpoint && await oid(pendingRef) === attachment.checkpoint) {
      // The hub accepted this PC's upload before the connection dropped.
      confirmed = attachment.checkpoint;
      await git(['update-ref', checkpointRef, confirmed]);
      await git(['update-ref', '-d', pendingRef, confirmed]);
    }
    let unselected = 0;
    const result = status => ({ status, head, checkpoint: confirmed, unselected });
    if (await current() !== branch) return result('diverged');
    const operations = new Set(['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock']);
    if ((await readdir(metadata)).some(name => operations.has(name))) return result('waiting');
    const indexed = splitNames((await run(folder, ['ls-files', '-v', '-z'])).toString());
    if (indexed.some(entry => /^[a-zS] /.test(entry))) return result('waiting');
    // Keep an explicit reference to the shared tip so collaborators can inspect and merge a divergence.
    if (attachment.head) await receive('shared', attachment.head, remoteRef);
    if (attachment.resume && attachment.checkpoint) {
      if (attachment.resume_head && attachment.resume_head !== attachment.checkpoint) return result('diverged');
      await receive('checkpoint', attachment.checkpoint, 'refs/conclave/incoming/' + tag);
      const base = await oid(attachment.checkpoint + '^1'), index = await oid(attachment.checkpoint + '^2');
      if (!base || !index || await oid(index + '^1') !== base) throw new Error('invalid_checkpoint');
      const marker = 'refs/conclave/resumed/' + tag;
      if (await oid(marker) === attachment.checkpoint) return { ...result('dirty'), resumed: attachment.checkpoint };
      const progress = 'refs/conclave/restoring/' + tag;
      const interrupted = await oid(progress) === attachment.checkpoint;
      const workTree = await git(['rev-parse', attachment.checkpoint + '^{tree}']);
      const stagedTree = await git(['rev-parse', index + '^{tree}']);
      const localTree = interrupted ? await git(['write-tree']) : null;
      // read-tree updates the working tree and the index first. On restart a matching
      // intermediate index lets us finish restoring its staging without touching any file.
      if (interrupted && head === base && (localTree === workTree || localTree === stagedTree)) {
        const probe = { GIT_INDEX_FILE: join(tmp, 'restored.index') };
        await git(['read-tree', workTree], probe);
        const changes = await git(['diff', '--name-only', '--no-ext-diff', '--'], probe);
        if (changes && (await dirtyState()).length) return result('waiting');
        if (changes) await git(['read-tree', '-m', '-u', base, attachment.checkpoint]);
      } else {
        if ((await dirtyState()).length || (await run(folder, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])).length) return result('waiting');
        if (head && head !== base && !await ancestor(head, base)) return result('diverged');
        if (head !== base) { await git(['merge', '--ff-only', '--no-overwrite-ignore', base]); head = base; }
        await git(['update-ref', progress, attachment.checkpoint]);
        await git(['read-tree', '-m', '-u', base, attachment.checkpoint]);
      }
      await git(['read-tree', index]);
      const restored = splitNames((await run(folder, ['diff-tree', '-r', '-z', '--no-commit-id', '--no-renames',
        '--diff-filter=A', '--name-only', index, attachment.checkpoint])).toString());
      for (const path of restored) api.select?.(path);
      await git(['update-ref', checkpointRef, attachment.checkpoint]);
      confirmed = attachment.checkpoint;
      await git(['update-ref', marker, attachment.checkpoint]);
      await git(['update-ref', '-d', progress, attachment.checkpoint]);
      return { ...result((await dirtyState()).length ? 'dirty' : 'synced'), resumed: attachment.checkpoint };
    }
    const before = await dirtyState();
    if (before.length) {
      // Submodule worktrees and intent-to-add index entries need Git state that
      // a pair of project trees cannot represent. Keep the checkout as it is.
      if (!(await run(folder, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty'])).equals(before) ||
          !(await run(folder, ['diff', '--cached', '--name-only', '-z', '--ita-visible-in-index'])).equals(
            await run(folder, ['diff', '--cached', '--name-only', '-z', '--ita-invisible-in-index']))) return result('waiting');
    }
    if (!head && !attachment.head) return result('waiting');
    const chosen = new Set(selected);
    const untracked = splitNames((await run(folder, ['ls-files', '--others', '--exclude-standard', '-z'])).toString());
    unselected = untracked.filter(path => !chosen.has(path)).length;
    const acknowledged = confirmed;
    if (head && (before.length || acknowledged)) {
      const snap = await snapshot(head);
      if (!(await dirtyState()).equals(before) || await oid('HEAD') !== head || await current() !== branch) return result('waiting');
      if (acknowledged !== attachment.checkpoint) return result('diverged');
      if (snap !== attachment.checkpoint) {
        await git(['update-ref', pendingRef, snap]);
        await publish('checkpoint', acknowledged, snap);
      }
      await git(['update-ref', checkpointRef, snap]);
      if (snap !== attachment.checkpoint) await git(['update-ref', '-d', pendingRef, snap]);
      confirmed = snap;
    }
    if (head !== attachment.head) {
      if (!attachment.head || head && await ancestor(attachment.head, head)) {
        if (await current() !== branch || await oid('HEAD') !== head) return result('waiting');
        await publish('shared', attachment.head, head);
        await git(['update-ref', remoteRef, head]);
      } else if (!head || await ancestor(head, attachment.head)) {
        if (before.length || (await dirtyState()).length || await current() !== branch || await oid('HEAD') !== head) return result('waiting');
        await git(['merge', '--ff-only', '--no-overwrite-ignore', attachment.head]);
        head = await oid('HEAD');
      } else return result('diverged');
    }
    return result(before.length ? 'dirty' : 'synced');
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export async function runProjectRepositories(home, hubKey, hub, headers, { log = () => {}, active = () => true } = {}) {
  if (!active() || !reportDestinations(home, false, hubKey).some(d => d.repository_approval)) return;
  const route = '/connector/v1/project-repositories';
  const response = await request(hub, 'GET', route, { headers });
  if (response.status !== 200 || !Array.isArray(response.json?.attachments)) return;
  for (const attachment of response.json.attachments) {
    if (!active()) return;
    if (typeof attachment?.id !== 'string') continue;
    const dest = resolveRepositoryDestination(home, hubKey, attachment);
    const endpoint = route + '/' + encodeURIComponent(attachment.id);
    let status = { status: 'waiting', head: null };
    const localPath = dest && pathKey(dest.path);
    if (dest && !busyFolders.has(localPath)) {
      busyFolders.add(localPath);
      const approved = () => active() && Boolean(resolveRepositoryDestination(home, hubKey, attachment));
      const api = {
        select(path) { if (!approved()) throw new Error('folder_approval_changed'); selectRepositoryFile(home, hubKey, dest.id, path, true); },
        async put(kind, body) {
          const current = resolveRepositoryDestination(home, hubKey, attachment);
          if (!active() || !current || JSON.stringify(current.selected) !== JSON.stringify(dest.selected)) throw new Error('folder_approval_changed');
          const r = await request(hub, 'PUT', endpoint + '/' + kind, { headers, body, timeoutMs: 120000 });
          if (r.status < 200 || r.status >= 300) throw new Error(r.status === 409 ? 'remote_changed' : 'upload_failed');
        },
        async read(kind) {
          const r = await download(hub, endpoint + '/' + kind, { headers, maxBytes: Math.ceil(LIMIT / 3) * 4 + 2048, timeoutMs: 120000 });
          if (r.status !== 200) throw new Error('download_failed');
          return JSON.parse(r.body.toString());
        },
      };
      try {
        status = await syncProjectRepository({ folder: dest.path, scratch: join(home, 'repository-sync'), attachment, selected: dest.selected,
          gitBin: gitPath(home) || 'git', api, approved });
      } catch (e) {
        log('Repository sync will retry (' + e.message + ').');
        status = { status: e.message === 'remote_changed' ? 'waiting' : e.message === 'bundle_too_large' ? 'too_large' : 'error', head: null };
      } finally {
        busyFolders.delete(localPath);
      }
    }
    if (active()) await request(hub, 'POST', endpoint + '/status', { headers, body: status });
  }
}
