// The release order (connector/releaseorder.mjs; docs/checkout.md §8): a team moved to another PC leaves its old one. Only an
// agent still bound here to the key the order names is touched; its entries and key always go, and its folder only when the
// connector made it and it holds nothing that is not on a remote. Temporary homes, folders and git repos only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint, readKeyFile } from './connector/keyfile.mjs';
import { registerFolder } from './connector/register.mjs';
import { resolveFolder } from './connector/registry.mjs';
import { record, entries } from './connector/manifest.mjs';
import { canonicalFolder } from './connector/paths.mjs';
import { validateOrder } from './connector/orders.mjs';
import { runRelease, filesBelow } from './connector/releaseorder.mjs';
import { runRemoval } from './connector/uninstall.mjs';
import { verifyHandouts, repoPlan, prepareRepo } from './connector/restore.mjs';
import { createHash } from 'node:crypto';

const pki = testCa('Release CA');
const CA = caFingerprint(pki.caPem);
const tmp = [];
const mk = (p = 'cn-rel-') => { const d = mkdtempSync(join(tmpdir(), p)); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const KEY = (id) => `ah_ses_${id}_FAKEsessionKEYforRELEASEtests0001`;

/** A PC's connector home with one hub section. */
function pc() {
  const home = mk();
  writeFileSync(join(home, 'conclave.mjs'), '');
  const hubKey = putHub(home, { hubId: 'hub-rel', origin: 'https://127.0.0.1:9', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforRELEASEtests0001' });
  return { home, hubKey, claudeJson: join(home, 'claude.json') };
}
/**
 * An agent folder on that PC, bound to `keyId`. `made`: the connector made it (manifest agent_folder), as setup does for a new
 * folder; `clone`: a clone of a bare remote with one pushed commit (as restore leaves it), else `git init` with everything excluded.
 */
function agent(p, label, agentId, keyId, { made = true, clone = false, under = null } = {}) {
  let dir;
  if (clone) {
    const remote = mk('cn-rel-remote-');
    git(remote, 'init', '-q', '--bare');
    dir = join(under ?? p.home, label);
    execFileSync('git', ['clone', '-q', remote, dir], { stdio: 'ignore' });
    writeFileSync(join(dir, 'README.md'), 'hi\n');
    git(dir, 'add', 'README.md'); git(dir, 'commit', '-q', '-m', 'first'); git(dir, 'push', '-q', 'origin', 'HEAD');
    writeFileSync(join(dir, '.git', 'info', 'exclude'), 'CLAUDE.md\n.mcp.json\n.claude/\n');
  } else {
    dir = join(under ?? p.home, label);
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '*\n');
  }
  const c = canonicalFolder(dir);
  putAgentKey(p.home, p.hubKey, label, KEY(keyId));
  registerFolder(p.home, c, { hubId: 'hub-rel', caSha256: CA, agent: label, agentId, claudeJson: p.claudeJson });
  writeFileSync(join(c, 'CLAUDE.md'), 'role');
  if (made) record(p.home, { kind: 'agent_folder', target: c, folder: c, pointer: null, before: null, installed: 'made' }, { home: p.home, claudeJson: p.claudeJson, folders: [c] });
  return c;
}
const order = (...entries) => ({ checkout_id: 'co_move1', entries: entries.map(([agent_id, key_id]) => ({ agent_id, credential_id: `cred_${agent_id}`, key_id })) });
const keyOf = (p, label) => readKeyFile(p.home).data.hubs[p.hubKey].agents?.[label];
const prefs = (p, o) => writeFileSync(join(p.home, 'preferences.json'), JSON.stringify(o));

describe('the release order is one of the fixed PC actions, ids only', () => {
  test('a well-formed order passes, and anything else refuses it as a whole', () => {
    const ok = { id: 'pca_r1', kind: 'release', payload: order(['agent-a', 'keyaaaabbbb1']) };
    assert.deepEqual(validateOrder(ok), { ok: true, order: ok });
    const bad = (payload) => validateOrder({ id: 'pca_r2', kind: 'release', payload }).ok;
    assert.equal(bad({ ...order(['agent-a', 'keyaaaabbbb1']), folder: 'C:/x' }), false, 'an extra field');
    assert.equal(bad({ checkout_id: 'co_1', entries: [] }), false, 'no entry');
    assert.equal(bad({ checkout_id: 'co_1', entries: [{ agent_id: '../x', credential_id: 'c', key_id: 'keyaaaabbbb1' }] }), false, 'a path for an id');
    assert.equal(bad({ checkout_id: 'co_1', entries: [{ agent_id: 'a', credential_id: 'c', key_id: 'keyaaaabbbb1', folder: 'x' }] }), false, 'an extra entry field');
    assert.equal(bad({ checkout_id: 'co_1', entries: Array.from({ length: 201 }, (_, i) => ({ agent_id: `a${i}`, credential_id: 'c', key_id: 'keyaaaabbbb1' })) }), false, 'more than 200');
  });
});

describe('releasing a moved team from its old PC', () => {
  test('a clean folder the connector made goes with its key and registration; its runs are stopped first', async () => {
    const p = pc();
    const dev = agent(p, 'dev', 'agent-dev', 'keydev000001');
    const stopped = [];
    const refused = await runRelease(p.home, p.hubKey, order(['agent-dev', 'keydev000001']), { stopAgent: () => { throw new Error('process still running'); } });
    assert.deepEqual(refused, { removed: [], kept: [{ agent_id: 'agent-dev', reason: 'in_use' }] });
    assert.ok(existsSync(dev));
    const r = await runRelease(p.home, p.hubKey, order(['agent-dev', 'keydev000001']), { stopAgent: async (id) => { stopped.push(id); }, gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r, { removed: ['agent-dev'], kept: [] });
    assert.deepEqual(stopped, ['agent-dev']);
    assert.equal(existsSync(dev), false, 'the folder is gone');
    assert.equal(keyOf(p, 'dev'), undefined, 'the key is gone');
    assert.equal(resolveFolder(p.home, p.home).ok, false);
    assert.equal(entries(p.home).some((e) => e.folder === dev || e.target === dev), false, 'no manifest entry is left for it');
  });

  test('with remote cleanup off, the keys and entries go but no folder', async () => {
    const p = pc();
    const dev = agent(p, 'dev', 'agent-dev', 'keydev000001');
    prefs(p, { remote_cleanup: false });
    const r = await runRelease(p.home, p.hubKey, order(['agent-dev', 'keydev000001']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r, { removed: [], kept: [{ agent_id: 'agent-dev', reason: 'cleanup_off' }] });
    assert.equal(existsSync(dev), true);
    assert.equal(keyOf(p, 'dev'), undefined);
    assert.equal(existsSync(join(dev, '.mcp.json')), false, 'the connector entry is taken out');
  });

  test('work not on a remote keeps the folder: an untracked file, a stash, an unpushed commit; an ignored .env too', async () => {
    const p = pc();
    const untracked = agent(p, 'a1', 'agent-1', 'keyone000001', { clone: true });
    writeFileSync(join(untracked, 'notes.txt'), 'mine');
    const stash = agent(p, 'a2', 'agent-2', 'keytwo000002', { clone: true });
    writeFileSync(join(stash, 'README.md'), 'changed\n'); git(stash, 'stash', '-q');
    const commit = agent(p, 'a3', 'agent-3', 'keythr000003', { clone: true });
    writeFileSync(join(commit, 'x.txt'), 'x'); git(commit, 'add', 'x.txt'); git(commit, 'commit', '-q', '-m', 'local');
    const env = agent(p, 'a4', 'agent-4', 'keyfou000004', { clone: true });
    writeFileSync(join(env, '.gitignore'), '.env\nnode_modules/\n'); git(env, 'add', '.gitignore'); git(env, 'commit', '-q', '-m', 'ignore'); git(env, 'push', '-q', 'origin', 'HEAD');
    writeFileSync(join(env, '.env'), 'TOKEN=x');
    const built = agent(p, 'a5', 'agent-5', 'keyfiv000005', { clone: true });
    writeFileSync(join(built, '.gitignore'), 'node_modules/\n'); git(built, 'add', '.gitignore'); git(built, 'commit', '-q', '-m', 'ignore'); git(built, 'push', '-q', 'origin', 'HEAD');
    mkdirSync(join(built, 'node_modules', 'x'), { recursive: true }); writeFileSync(join(built, 'node_modules', 'x', 'i.js'), '');
    const r = await runRelease(p.home, p.hubKey, order(['agent-1', 'keyone000001'], ['agent-2', 'keytwo000002'], ['agent-3', 'keythr000003'], ['agent-4', 'keyfou000004'], ['agent-5', 'keyfiv000005']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r.removed, ['agent-5'], 'only build output in it: removed');
    assert.deepEqual(r.kept, [{ agent_id: 'agent-1', reason: 'unmerged_work' }, { agent_id: 'agent-2', reason: 'unmerged_work' }, { agent_id: 'agent-3', reason: 'unmerged_work' }, { agent_id: 'agent-4', reason: 'ignored_files' }]);
    for (const d of [untracked, stash, commit, env]) assert.equal(existsSync(d), true);
    assert.equal(existsSync(built), false);
    assert.equal(readFileSync(join(untracked, 'notes.txt'), 'utf8'), 'mine');
  });

  test('a commit made on a detached HEAD keeps the folder: it is on no branch', async () => {
    const p = pc();
    const dev = agent(p, 'dev', 'agent-dev', 'keydev000001', { clone: true });
    git(dev, 'checkout', '-q', '--detach');
    writeFileSync(join(dev, 'x.txt'), 'x'); git(dev, 'add', 'x.txt'); git(dev, 'commit', '-q', '-m', 'detached');
    const r = await runRelease(p.home, p.hubKey, order(['agent-dev', 'keydev000001']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r, { removed: [], kept: [{ agent_id: 'agent-dev', reason: 'unmerged_work' }] });
    assert.equal(existsSync(join(dev, 'x.txt')), true);
  });

  test('a folder without git: build output goes, a file called build stays, and one too big to read through is kept', async () => {
    const p = pc();
    const noGit = (label, agentId, keyId) => { const d = agent(p, label, agentId, keyId); rmSync(join(d, '.git'), { recursive: true, force: true }); return d; };
    const clean = noGit('b1', 'agent-b1', 'keybon000001');
    mkdirSync(join(clean, 'dist'), { recursive: true }); writeFileSync(join(clean, 'dist', 'a.js'), '');
    const named = noGit('b2', 'agent-b2', 'keybtw000002');
    writeFileSync(join(named, 'build'), 'my notes');
    const big = noGit('b3', 'agent-b3', 'keybth000003');
    mkdirSync(join(big, 'node_modules'), { recursive: true });
    for (let i = 0; i < 5001; i++) writeFileSync(join(big, 'node_modules', `f${i}.js`), '');
    writeFileSync(join(big, 'notes.md'), 'mine');
    assert.equal(filesBelow(big).truncated, true, 'the list stops at 5,000 and says so');
    const r = await runRelease(p.home, p.hubKey, order(['agent-b1', 'keybon000001'], ['agent-b2', 'keybtw000002'], ['agent-b3', 'keybth000003']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r.removed, ['agent-b1']);
    assert.deepEqual(r.kept, [{ agent_id: 'agent-b2', reason: 'unmerged_work' }, { agent_id: 'agent-b3', reason: 'unmerged_work' }]);
    assert.equal(existsSync(clean), false);
    assert.equal(readFileSync(join(named, 'build'), 'utf8'), 'my notes');
    assert.equal(readFileSync(join(big, 'notes.md'), 'utf8'), 'mine');
  });

  test('a folder the connector did not make, or that holds another agent\'s folder, only loses the Conclave entries', async () => {
    const p = pc();
    const own = agent(p, 'mine', 'agent-mine', 'keymin000001', { made: false });
    const shared = agent(p, 'shared', 'agent-sh', 'keysha000001', { clone: true });
    agent(p, 'inner', 'agent-in', 'keyinn000001', { under: shared });
    const r = await runRelease(p.home, p.hubKey, order(['agent-mine', 'keymin000001'], ['agent-sh', 'keysha000001']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r.kept, [{ agent_id: 'agent-mine', reason: 'not_created_here' }, { agent_id: 'agent-sh', reason: 'in_use' }]);
    assert.equal(existsSync(own), true);
    assert.equal(existsSync(shared), true);
    assert.ok(keyOf(p, 'inner'), 'the agent not named keeps its key');
  });

  test('an agent set up here again with a new key (moved back before this PC came online) is not touched', async () => {
    const p = pc();
    const dev = agent(p, 'dev', 'agent-dev', 'keynew000002'); // the old key keyold000001 is no longer here
    const r = await runRelease(p.home, p.hubKey, order(['agent-dev', 'keyold000001']), { gitBin: 'git', claudeJson: p.claudeJson });
    assert.deepEqual(r, { removed: [], kept: [{ agent_id: 'agent-dev', reason: 'not_bound' }] });
    assert.equal(existsSync(join(dev, '.mcp.json')), true);
    assert.ok(keyOf(p, 'dev'));
  });

  test('a disconnect or uninstall never removes an agent folder: the record is skipped', () => {
    const p = pc();
    const dev = agent(p, 'dev', 'agent-dev', 'keydev000001');
    const r = runRemoval(p.home, { kind: 'hub', hubId: 'hub-rel', caSha256: CA }, { claudeJson: p.claudeJson, reported: true, processes: { kill: () => {} } });
    assert.equal(r.kept.some((k) => k.kind === 'agent_folder'), false);
    assert.equal(existsSync(dev), true);
  });
});

describe('restoring a fresh move (Start fresh)', () => {
  const view = (body) => ({ agents: [{ label: 'dev', folder: 'dev', provider: 'claude_code', handout: { status: 'rendered', body, render_sha256: createHash('sha256').update(body).digest('hex') } }] });
  const fresh = (branch) => JSON.stringify({ built_by: 'hub', fresh: true, folder: 'dev', unmerged_work_on_source: true, repo: { remote_name: 'origin', url: 'https://git.example.org/team/core.git', clone_folder: 'core' }, checkpoint: { integration_branch: branch, fresh: true } });

  test('a fresh checkpoint still clones, though the work not merged stays on the old PC', () => {
    const plan = repoPlan(verifyHandouts(view(fresh('develop'))), '/p', 'co_1');
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0].branches, [{ branch: 'develop', heads: [] }]);
    assert.equal(plan[0].fresh, true);
    const bring = JSON.stringify({ unmerged_work_on_source: true, repo: { remote_name: 'origin', url: 'https://git.example.org/team/core.git', clone_folder: 'core' }, checkpoint: { integration_branch: 'develop' } });
    assert.equal(repoPlan(verifyHandouts(view(bring)), '/p', 'co_1').length, 0, 'a brought handout with unmerged work still clones nothing');
  });

  test('a fresh checkpoint that names commits is refused', () => {
    const body = JSON.stringify({ repo: { remote_name: 'origin', url: 'https://git.example.org/x.git', clone_folder: 'x' }, checkpoint: { integration_branch: 'main', fresh: true, integration_head: 'a'.repeat(40) } });
    assert.throws(() => verifyHandouts(view(body)), /fresh checkpoint names commits/);
  });

  test('the branch\'s tip is checked out, and a branch the remote lacks fails plainly with no fallback', () => {
    const remote = mk('cn-rel-remote-');
    git(remote, 'init', '-q', '--bare');
    const seed = mk('cn-rel-seed-');
    execFileSync('git', ['clone', '-q', remote, seed], { stdio: 'ignore' });
    writeFileSync(join(seed, 'a.txt'), 'a'); git(seed, 'add', 'a.txt'); git(seed, 'commit', '-q', '-m', 'a'); git(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/develop');
    const tip = git(seed, 'rev-parse', 'HEAD').trim();
    const dest = mk('cn-rel-dest-');
    // https://git.lab.example/fresh.git is the bare repo, for this process only (restore's git keeps GIT_* out, so a user config of its own).
    const xdg = mk('cn-rel-xdg-'); mkdirSync(join(xdg, 'git'));
    writeFileSync(join(xdg, 'git', 'config'), `[url "${remote.replace(/\\/g, '/')}"]\n\tinsteadOf = https://git.lab.example/fresh.git\n`);
    const was = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = xdg;
    try {
      const p = (branch, dir) => ({ dir: join(dest, dir), clone_folder: dir, remote: 'origin', url: 'https://git.lab.example/fresh.git', branches: [{ branch, heads: [] }], checkout: [], agents: ['dev'], fresh: true, checkout_branch: 'checkout/co_1' });
      const ok = prepareRepo(p('develop', 'core'), { fetch: true, gitBin: 'git' });
      assert.equal(git(ok.dir, 'rev-parse', 'HEAD').trim(), tip);
      assert.throws(() => prepareRepo(p('release-9', 'other'), { fetch: true, gitBin: 'git' }), (e) => e.message === "Branch release-9 isn't on https://git.lab.example/fresh.git");
    } finally { if (was === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = was; }
  });
});
