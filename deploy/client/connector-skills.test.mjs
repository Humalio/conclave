// Skills on the PC (see the optional module documentation): the connector installs what a check-in's manifest says, checks every
// file against its approved hash, leaves intact skills out of the folder's guard, moves a changed copy aside until Restore, and removes
// exactly what it wrote. A fake download stands in for the hub; temporary folders only; node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, symlinkSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { testCa } from '../../server/test/test-ca.mjs';

const base = mkdtempSync(join(tmpdir(), 'cn-skills-'));
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = join(base, 'codex-home');
process.env.HERMES_HOME = join(base, 'hermes-user');
mkdirSync(process.env.CODEX_HOME, { recursive: true });
mkdirSync(process.env.HERMES_HOME, { recursive: true });
writeFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'model:\n  provider: openrouter\n  default: some/model\n');
writeFileSync(join(process.env.HERMES_HOME, '.env'), 'OPENROUTER_API_KEY=test-value\n');

const { putHub, putAgentKey, readKeyFile } = await import('./connector/keyfile.mjs');
const { buildAgent } = await import('./connector/onboard.mjs');
const { folderApproved, allowanceChanged } = await import('./connector/approvals.mjs');
const { createWake, setWake } = await import('./connector/wake.mjs');
const { ORDER_REASONS } = await import('./connector/orders.mjs');
const { resolveFolder, markAgentId } = await import('./connector/registry.mjs');
const { agentHome } = await import('./connector/clients/hermes.mjs');
const { canonicalFolder, sha256 } = await import('./connector/paths.mjs');
const { installSkill, removeSkill, sweepSkills, changedSkills, installedSkills, quarantinedSkills, releaseSkill, checkFiles, pendingEvents } = await import('./connector/skills.mjs');
const { syncSkills, reportSkills } = await import('./connector/skillsync.mjs');
const { runRemoval } = await import('./connector/uninstall.mjs');
const { runWorker } = await import('./connector/worker.mjs');
after(() => rmSync(base, { recursive: true, force: true }));
const pki = testCa('Skills CA');

let n = 0;
/** A PC with one agent folder set up for `client`, registered and allowed. */
function setup(client = 'claude', origin = 'https://127.0.0.1:1') {
  const dir = join(base, `case${++n}`);
  mkdirSync(join(dir, 'home'), { recursive: true }); mkdirSync(join(dir, 'root'), { recursive: true });
  const home = canonicalFolder(join(dir, 'home')), root = join(dir, 'root');
  writeFileSync(join(home, 'conclave.mjs'), '');
  process.env.CONCLAVE_HOME = home;
  const hubKey = putHub(home, { hubId: 'hub-s', origin, caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforSKILLStest000001' });
  putAgentKey(home, hubKey, 'worker-a', 'ah_ses_FAKEsessionKEYforSKILLStest');
  const s = { hub_key: hubKey, pickup_id: 'pk_1', request: { root, project: 'proj', client } };
  const a = { label: 'worker-a', agent_id: 'agt_a', folder: 'worker-a', instructions: '# worker-a\n', client };
  const claudeJson = join(dir, 'claude.json');
  const folder = canonicalFolder(buildAgent(home, s, a, { claudeJson, node: process.execPath, gitBin: null }));
  const binding = () => resolveFolder(home, folder).binding;
  markAgentId(home, binding(), 'agt_a');
  const section = readKeyFile(home).data.hubs[hubKey];
  return { home, folder, claudeJson, binding, hubKey, section, provider: () => binding().provider, allowed: () => folderApproved(home, folder, binding()) };
}

const pack = (files) => ({ files: Object.entries(files).map(([path, text]) => ({ path, sha256: sha256(Buffer.from(text)) })), contents: new Map(Object.entries(files).map(([p, t]) => [p, Buffer.from(t)])) });
const NOTES = { 'SKILL.md': '---\nname: release-notes\ndescription: Writes release notes\n---\nBody\n', 'scripts/list.sh': 'echo list\n' };
function install(c, files = NOTES, { name = 'release-notes', version = 1 } = {}) {
  const p = pack(files);
  return installSkill(c.home, c.folder, c.provider(), { name, version, files: p.files, skill_id: `skl_${name}`, agent_id: 'agt_a', hub_id: 'hub-s' }, p.contents, { claudeJson: c.claudeJson });
}
const skillDir = (c, name = 'release-notes') => join(c.folder, '.claude', 'skills', `conclave-${name}`);

describe('installing a skill', () => {
  test('writes conclave-<name> in the agent folder and the folder stays allowed', () => {
    const c = setup();
    assert.equal(c.allowed(), true);
    assert.deepEqual(install(c), { ok: true, state: 'installed' });
    assert.equal(readFileSync(join(skillDir(c), 'scripts', 'list.sh'), 'utf8'), 'echo list\n');
    assert.equal(c.allowed(), true, 'an installed skill never lapses the allowance');
    assert.deepEqual(install(c), { ok: true, state: 'unchanged' });
    assert.deepEqual(install(c, { ...NOTES, 'SKILL.md': NOTES['SKILL.md'] + 'more\n' }, { version: 2 }), { ok: true, state: 'installed' });
    assert.equal(c.allowed(), true, 'nor does an update');
    assert.equal(installedSkills(c.home, c.folder).length, 1);
  });

  test('any other file in a skills folder stays in the guard', () => {
    const c = setup();
    install(c);
    mkdirSync(join(c.folder, '.claude', 'skills', 'mine'), { recursive: true });
    writeFileSync(join(c.folder, '.claude', 'skills', 'mine', 'SKILL.md'), 'my own\n');
    assert.equal(c.allowed(), false);
  });

  test('a folder of that name the connector did not write is left alone', () => {
    const c = setup();
    mkdirSync(skillDir(c), { recursive: true });
    writeFileSync(join(skillDir(c), 'SKILL.md'), 'mine\n');
    assert.deepEqual(install(c), { ok: false, reason: 'not_ours' });
    assert.equal(readFileSync(join(skillDir(c), 'SKILL.md'), 'utf8'), 'mine\n');
  });

  test('a bad path or a wrong hash writes nothing', () => {
    const c = setup();
    const ok = (path) => ({ path, sha256: 'a'.repeat(64) });
    for (const bad of ['../x.md', '/etc/x.md', 'a\\b.md', '.env', 'a/b/c/d/e.md', 'con.md', 'a//b.md']) assert.equal(checkFiles([ok('SKILL.md'), ok(bad)]).reason, 'bad_path', bad);
    assert.equal(checkFiles([ok('SKILL.md'), ok('A.md'), ok('a.md')]).reason, 'duplicate_path');
    assert.equal(checkFiles([ok('SKILL.md'), ok('Docs/a.md'), ok('docs/b.md')]).reason, 'duplicate_path');
    assert.equal(checkFiles([ok('SKILL.md'), ok('a/Docs/a.md'), ok('a/docs/b.md')]).reason, 'duplicate_path');
    assert.equal(checkFiles([ok('notes.md')]).reason, 'no_skill_md');
    const p = pack(NOTES);
    p.contents.set('scripts/list.sh', Buffer.from('echo other\n'));
    assert.deepEqual(installSkill(c.home, c.folder, c.provider(), { name: 'release-notes', version: 1, files: p.files }, p.contents, { claudeJson: c.claudeJson }), { ok: false, reason: 'hash_mismatch' });
    assert.equal(existsSync(skillDir(c)), false);
  });

  test('a skills folder reached through a link is refused', () => {
    const c = setup();
    const elsewhere = join(base, `elsewhere${n}`); mkdirSync(elsewhere, { recursive: true });
    mkdirSync(join(c.folder, '.claude'), { recursive: true });
    symlinkSync(elsewhere, join(c.folder, '.claude', 'skills'), 'junction');
    assert.deepEqual(install(c), { ok: false, reason: 'redirected_path' });
    assert.deepEqual(readdirSync(elsewhere), []);
  });

  test('Hermes: the agent home\'s skills folder, never the user\'s own', () => {
    const c = setup('hermes');
    assert.deepEqual(install(c), { ok: true, state: 'installed' });
    const home = agentHome(c.folder, { CONCLAVE_HOME: c.home });
    assert.ok(existsSync(join(home, 'skills', 'conclave-release-notes', 'SKILL.md')));
    assert.equal(existsSync(join(process.env.HERMES_HOME, 'skills')), false);
    assert.equal(c.allowed(), true);
    assert.equal(removeSkill(c.home, installedSkills(c.home, c.folder)[0]).state, 'removed');
    assert.equal(existsSync(join(home, 'skills', 'conclave-release-notes')), false);
  });

  test('Codex is left out', () => {
    const c = setup('codex');
    assert.deepEqual(install(c), { ok: false, reason: 'no_place' });
  });
});

describe('what a skill may not hold', () => {
  const doc = (header, body = 'Body\n') => ({ 'SKILL.md': `---\n${header}\n---\n${body}` });
  const HEAD = 'name: release-notes\ndescription: Writes release notes';
  const [BOM, LINE_SEPARATOR] = [0xfeff, 0x2028].map((c) => String.fromCharCode(c));

  test('a header with anything but the allowed keys, or one that cannot be read, writes nothing', () => {
    const c = setup();
    const bad = {
      'allowed-tools': [doc(`${HEAD}\nallowed-tools: Bash(*)`), /has allowed-tools, which is not accepted/],
      hooks: [doc(`${HEAD}\nhooks:\n  PreToolUse: x`), /has hooks, which is not accepted/],
      'a quoted key': [doc(`${HEAD}\n"allowed-tools": Bash`), /line 4 can't be read/],
      'an indented key': [doc(`${HEAD}\n  allowed-tools: Bash`), /line 4 can't be read/],
      'a key under a block': [doc('name: release-notes\ndescription: >\n    text\n  hooks: x'), /line 5 can't be read/],
      'a nested map': [doc(`${HEAD}\nmetadata:\n  a:\n    b: c`), /line 5 can't be read/],
      'a key twice': [doc(`${HEAD}\nname: release-notes`), /has name twice/],
      'a comment': [doc(`${HEAD}\n# note`), /line 4 can't be read/],
      'a collection': [doc(`${HEAD}\nmetadata: {hooks: x}`), /line 4 can't be read/],
      'an open quote': [doc('name: release-notes\ndescription: "text'), /line 3 can't be read/],
      'metadata on one line': [doc(`${HEAD}\nmetadata: x`), /line 4 can't be read/],
      'metadata with nothing in it': [doc(`${HEAD}\nmetadata:`), /line 4 can't be read/],
      'an alias': [doc('name: release-notes\ndescription: *x'), /line 3 can't be read/],
      'a block marker on another key': [doc(`${HEAD}\nlicense: |\n  text`), /line 4 can't be read/],
      'a quoted name': [doc('name: "release-notes"\ndescription: d'), /line 2 can't be read/],
      'a tab after the colon': [doc('name: release-notes\ndescription:\td'), /line 3 can't be read/],
      'a header over 8 KB': [doc(`${HEAD}\nlicense: ${'a'.repeat(8 * 1024)}`), /front matter is over 8 KB/],
      'a lone carriage return': [doc(`${HEAD}\rallowed-tools: Bash`), /line 3 can't be read/],
      'a Unicode line break': [doc(`${HEAD}${LINE_SEPARATOR}allowed-tools: Bash`), /line 3 can't be read/],
      'another name': [doc('name: other\ndescription: d'), /names the skill other/],
      'no description': [doc('name: release-notes'), /needs front matter/],
      'no header': [{ 'SKILL.md': 'Body\n' }, /needs front matter/],
      'a closing line with more on it': [{ 'SKILL.md': `---\n${HEAD}\n--- \nallowed-tools: Bash\n` }, /needs front matter/],
    };
    for (const [what, [files, reason]] of Object.entries(bad)) {
      const r = install(c, files);
      assert.equal(r.reason, 'bad_header', what);
      assert.match(r.detail, reason, what);
    }
    assert.equal(existsSync(skillDir(c)), false);
  });

  test('the allowed forms are taken', () => {
    for (const files of [
      { 'SKILL.md': `${BOM}---\r\nname: release-notes\r\ndescription: 'It''s notes'\r\n---\r\nBody\r\n` },
      doc('name: release-notes\n\ndescription: >-\n  Writes notes: from # commits\n\n    - indented more\nlicense: MIT\nversion: 1.2\nmetadata:\n  author: A person\n  tags: "a, b"'),
      { ...doc(HEAD, 'Use `ls` and say Done!\n'), 'scripts/x.sh': 'echo "!`date`"\n' },
    ]) assert.deepEqual(install(setup(), files), { ok: true, state: 'installed' });
  });

  test('a command in any Markdown file writes nothing', () => {
    const c = setup();
    for (const [path, body] of [['SKILL.md', 'Now: !`git status`\n'], ['more.md', '```!\nls\n```\n'], ['references/More.MD', '  ~~~~ !\nls\n~~~~\n']]) {
      const files = path === 'SKILL.md' ? doc(HEAD, body) : { ...doc(HEAD), [path]: body };
      const r = install(c, files);
      assert.equal(r.reason, 'runs_command', path);
      assert.ok(r.detail.startsWith(`${path} runs a command`), r.detail);
    }
    assert.equal(install(c, { ...doc(HEAD), 'bin.md': Buffer.from([0xff, 0xfe, 0x21]) }).reason, 'not_text');
    // A long run of backticks is checked in linear time.
    const t0 = Date.now();
    assert.deepEqual(install(setup(), { ...doc(HEAD), 'long.md': '`'.repeat(1_000_000) }), { ok: true, state: 'installed' });
    assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    assert.equal(existsSync(skillDir(c)), false);
  });
});

describe('a changed installed copy', () => {
  const changes = {
    'an edited file': (d) => writeFileSync(join(d, 'SKILL.md'), 'edited\n'),
    'an added file': (d) => writeFileSync(join(d, 'extra.sh'), 'echo extra\n'),
    'a deleted file': (d) => rmSync(join(d, 'scripts', 'list.sh')),
  };
  for (const [what, change] of Object.entries(changes)) {
    test(`${what}: moved aside, no lock, waits for Restore`, () => {
      const c = setup();
      install(c);
      change(skillDir(c));
      assert.equal(c.allowed(), true, 'the folder is not locked');
      assert.equal(existsSync(skillDir(c)), false, 'it is not loaded');
      const [q] = quarantinedSkills(c.home, c.folder);
      assert.ok(q.kept && existsSync(q.kept), 'the changed copy is kept');
      assert.equal(pendingEvents(c.home, 'hub-s').at(-1).state, 'quarantined');
      assert.deepEqual(install(c), { ok: false, reason: 'quarantined' });
      releaseSkill(c.home, c.folder, 'release-notes');
      assert.deepEqual(install(c), { ok: true, state: 'installed' });
      assert.equal(readFileSync(join(skillDir(c), 'SKILL.md'), 'utf8'), NOTES['SKILL.md']);
    });
  }

  test('removal moves it aside and deletes nothing of the change', () => {
    const c = setup();
    install(c);
    writeFileSync(join(skillDir(c), 'SKILL.md'), 'edited\n');
    const r = removeSkill(c.home, installedSkills(c.home, c.folder)[0]);
    assert.equal(r.state, 'quarantined');
    assert.equal(readFileSync(join(r.kept, 'SKILL.md'), 'utf8'), 'edited\n');
  });

  test('a look that changes nothing (conclave check) leaves the changed copy and answers as after the move', () => {
    const c = setup();
    install(c);
    writeFileSync(join(skillDir(c), 'extra.sh'), 'echo extra\n');
    assert.equal(folderApproved(c.home, c.folder, c.binding(), { inspect: true }), true);
    assert.equal(allowanceChanged(c.home, c.folder, c.binding(), { inspect: true }), false);
    assert.deepEqual(changedSkills(c.home, c.folder), ['release-notes']);
    assert.ok(existsSync(join(skillDir(c), 'extra.sh')));
    assert.deepEqual(quarantinedSkills(c.home, c.folder), []);
  });

  test('a woken run is not started while a changed skill cannot be moved aside', async () => {
    const c = setup();
    install(c);
    const skills = join(c.folder, '.claude', 'skills'), elsewhere = join(base, `moved${n}`);
    renameSync(skills, elsewhere);
    symlinkSync(elsewhere, skills, 'junction');
    setWake(c.home, 'worker-a', true);
    const logs = [], launched = [];
    const wake = createWake({ home: c.home, log: (m) => logs.push(m), broker: { launcherRuns: new Set() }, deps: {
      request: async (_h, _m, path) => (path === '/connector/v1/turn-tokens' ? { status: 200, json: { token: 'ah_turn_x', agent_id: 'agt_a' } } : { status: 200, json: {} }),
      bin: () => process.execPath, args: () => ['-e', ''], spawn: (...a) => { launched.push(a); throw new Error('not in this test'); } } });
    const ctx = { hubKey: c.hubKey, section: c.section, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
    await wake.onDeliver(ctx, { id: 'pca_1', kind: 'deliver', payload: { agent_id: 'agt_a', items: [{ notice: 'task_assigned', task: 'task_aaaa1111' }] } }, ORDER_REASONS);
    await new Promise((r) => setTimeout(r, 300));
    await wake.finishAll();
    assert.deepEqual(launched, []);
    assert.ok(logs.some((l) => /waits: the skill release-notes was changed/.test(l)), logs.join('\n'));
  });

  test('nothing changed: the sweep does nothing', () => {
    const c = setup();
    install(c);
    assert.deepEqual(sweepSkills(c.home), []);
    assert.equal(existsSync(skillDir(c)), true);
  });
});

describe('the check-in manifest', () => {
  const entry = (files = NOTES, { name = 'release-notes', version = 1, restore_at = null } = {}) => ({ skill_id: `skl_${name}`, name, folder: `conclave-${name}`, version, restore_at, files: pack(files).files.map((f) => ({ path: f.path, sha256: `sha256:${f.sha256}`, size: 1 })) });
  const manifest = (skills, module = 'on') => ({ module, agents: module === 'on' ? [{ agent_id: 'agt_a', client: 'claude', skills }] : [] });
  function sync(c, m, files = NOTES, asked = []) {
    const download = async (path) => { asked.push(path); const q = new URL(path, 'https://x').searchParams; const body = files[q.get('path')]; return body === undefined ? { status: 404, body: Buffer.alloc(0) } : { status: 200, body: Buffer.from(body) }; };
    return syncSkills({ home: c.home, section: c.section, manifest: m, download, claudeJson: c.claudeJson });
  }

  test('installs, downloads nothing twice, removes what is no longer listed and reports each', async () => {
    const c = setup(), asked = [];
    await sync(c, manifest([entry()]), NOTES, asked);
    assert.ok(existsSync(join(skillDir(c), 'SKILL.md')));
    assert.equal(asked.length, 2);
    assert.match(asked[0], /^\/connector\/v1\/skills\/skl_release-notes\/files\?version=1&path=SKILL\.md&agent=agt_a$/);
    await sync(c, manifest([entry()]), NOTES, asked);
    assert.equal(asked.length, 2, 'unchanged: nothing downloaded');
    const sent = [];
    const post = async (body) => { sent.push(...body.events); return { status: 200 }; };
    await reportSkills({ home: c.home, hubId: 'hub-s', post });
    assert.deepEqual(sent.map((e) => [e.agent_id, e.skill_id, e.version, e.state]), [['agt_a', 'skl_release-notes', 1, 'installed']]);
    await sync(c, manifest([]));
    assert.equal(existsSync(skillDir(c)), false);
    await reportSkills({ home: c.home, hubId: 'hub-s', post });
    assert.equal(sent.at(-1).state, 'removed');
    await reportSkills({ home: c.home, hubId: 'hub-s', post: async () => assert.fail('nothing waits') });
  });

  test('a report the hub does not take is sent again', async () => {
    const c = setup();
    await sync(c, manifest([entry()]));
    await reportSkills({ home: c.home, hubId: 'hub-s', post: async () => ({ status: 503 }) });
    assert.equal(pendingEvents(c.home, 'hub-s').length, 1);
  });

  test('a quarantined skill comes back only after Restore, once for each token, whatever the clocks say', async () => {
    const c = setup();
    const edit = async (token) => { writeFileSync(join(skillDir(c), 'SKILL.md'), 'edited\n'); await sync(c, manifest([entry(NOTES, { restore_at: token })])); };
    await sync(c, manifest([entry()]));
    await edit(null);
    assert.equal(existsSync(skillDir(c)), false);
    await sync(c, manifest([entry()]));
    assert.equal(existsSync(skillDir(c)), false, 'no Restore: it waits');
    await sync(c, manifest([entry(NOTES, { restore_at: 1 })])); // a hub time far behind this PC's clock
    assert.equal(readFileSync(join(skillDir(c), 'SKILL.md'), 'utf8'), NOTES['SKILL.md']);
    assert.equal(c.allowed(), true);
    assert.equal(pendingEvents(c.home, 'hub-s').at(-1).state, 'installed');
    await edit(1);
    await sync(c, manifest([entry(NOTES, { restore_at: 1 })]));
    assert.equal(existsSync(skillDir(c)), false, 'a token acted on is not acted on again');
    await sync(c, manifest([entry(NOTES, { restore_at: 2 })]));
    assert.equal(existsSync(skillDir(c)), true);
  });

  test('a Restore for a copy that is already the approved one is answered with installed', async () => {
    const c = setup();
    await sync(c, manifest([entry()]));
    await reportSkills({ home: c.home, hubId: 'hub-s', post: async () => ({ status: 200 }) });
    await sync(c, manifest([entry(NOTES, { restore_at: 7 })]));
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => e.state), ['installed']);
  });

  test('a changed skill that goes away is reported removed, and the hub is told its copy is kept', async () => {
    for (const gone of [manifest([]), manifest([], 'off')]) {
      const c = setup();
      await sync(c, manifest([entry()]));
      writeFileSync(join(skillDir(c), 'SKILL.md'), 'edited\n');
      await sync(c, manifest([entry()]));
      await sync(c, gone);
      const [e] = pendingEvents(c.home, 'hub-s');
      assert.equal(e.state, 'removed');
      assert.match(e.reason, /kept aside/);
      assert.deepEqual(quarantinedSkills(c.home, c.folder), []);
      assert.ok(readdirSync(join(c.home, 'quarantine', 'skills')).length, 'the changed copy stays');
    }
  });

  test('an agent listed with no folder here any more loses what was written for it; an unlisted one is left alone', async () => {
    const c = setup(), p = pack(NOTES);
    installSkill(c.home, c.folder, c.provider(), { name: 'release-notes', version: 1, files: p.files, skill_id: 'skl_release-notes', agent_id: 'agt_old', hub_id: 'hub-s' }, p.contents, { claudeJson: c.claudeJson });
    await sync(c, { module: 'on', agents: [] });
    assert.ok(existsSync(skillDir(c)));
    await sync(c, { module: 'on', agents: [{ agent_id: 'agt_old', client: 'codex', skills: [] }] });
    assert.equal(existsSync(skillDir(c)), false);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => [e.agent_id, e.state]), [['agt_old', 'removed']]);
  });

  test('another skill of the same name replaces the first, which is reported removed', async () => {
    const c = setup();
    await sync(c, manifest([entry()]));
    await sync(c, manifest([{ ...entry(), skill_id: 'skl_other' }]));
    assert.equal(installedSkills(c.home, c.folder)[0].installed.skill_id, 'skl_other');
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => [e.skill_id, e.state]).sort(), [['skl_other', 'installed'], ['skl_release-notes', 'removed']]);
  });

  test('a SKILL.md in a folder of the package, in any letter case, is refused with the reason and nothing is written', async () => {
    const ok = (path) => ({ path, sha256: 'a'.repeat(64) });
    for (const nested of ['extra/SKILL.md', 'extra/skill.md', 'references/Skill.MD', 'a/b/c/SKILL.md']) {
      assert.deepEqual(checkFiles([ok('SKILL.md'), ok(nested)]), { ok: false, reason: 'nested_skill_md', detail: `${nested} is a second SKILL.md; only the one at the top is allowed.` }, nested);
    }
    assert.equal(checkFiles([ok('SKILL.md'), ok('extra/SKILL.md.txt'), ok('extra/my-skill.md')]).ok, true);
    const c = setup(), asked = [];
    const files = { ...NOTES, 'extra/SKILL.md': '---\nname: extra\ndescription: d\nrequired_environment_variables: [EXAMPLE_VALUE]\n---\n' };
    await sync(c, manifest([entry(files)]), files, asked);
    assert.equal(asked.length, 0, 'refused from the file list, before any download');
    assert.equal(existsSync(skillDir(c)), false);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => [e.state, e.reason]), [['refused', 'extra/SKILL.md is a second SKILL.md; only the one at the top is allowed.']]);
  });

  test('a skill refused for what it says is reported with the reason and not downloaded again', async () => {
    const c = setup(), asked = [];
    const bad = { 'SKILL.md': '---\nname: release-notes\ndescription: d\nallowed-tools: Bash\n---\n' };
    await sync(c, manifest([entry(bad)]), bad, asked);
    await sync(c, manifest([entry(bad)]), bad, asked);
    assert.equal(asked.length, 1);
    assert.equal(existsSync(skillDir(c)), false);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => [e.state, e.reason]), [['refused', 'SKILL.md front matter has allowed-tools, which is not accepted (only name, description, license, version and metadata).']]);
  });

  test('a refused skill that goes away is reported removed, and a later refusal is said again', async () => {
    const bad = { 'SKILL.md': '---\nname: release-notes\ndescription: d\nhooks: x\n---\n' };
    for (const gone of [manifest([]), manifest([], 'off')]) {
      const c = setup(), states = () => pendingEvents(c.home, 'hub-s').map((e) => e.state);
      await sync(c, manifest([entry(bad)]), bad);
      await reportSkills({ home: c.home, hubId: 'hub-s', post: async () => ({ status: 200 }) });
      await sync(c, { module: 'on', agents: [] }); // an agent not listed is left as it is
      await sync(c, manifest([entry(bad)]), bad);
      assert.deepEqual(states(), [], 'still wanted: nothing new to say');
      await sync(c, gone);
      assert.deepEqual(states(), ['removed']);
      await reportSkills({ home: c.home, hubId: 'hub-s', post: async () => ({ status: 200 }) });
      await sync(c, gone);
      assert.deepEqual(states(), [], 'said once');
      await sync(c, manifest([entry(bad)]), bad);
      assert.deepEqual(states(), ['refused']);
    }
  });

  test('a refused update is not reported removed while the older copy is still there', async () => {
    const c = setup(), bad = { 'SKILL.md': '---\nname: release-notes\ndescription: d\nhooks: x\n---\n' };
    await sync(c, manifest([entry()]));
    await sync(c, manifest([entry(bad, { version: 2 })]), bad);
    await sync(c, manifest([entry(bad, { version: 2 })]), bad);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => e.state), ['refused']);
    assert.ok(existsSync(skillDir(c)));
    await sync(c, manifest([]));
    assert.equal(existsSync(skillDir(c)), false);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => e.state), ['removed']);
  });

  test('a locked PC (no agents listed) and an unreadable entry remove nothing; the module off removes all', async () => {
    const c = setup();
    await sync(c, manifest([entry()]));
    await sync(c, { module: 'on', agents: [] });
    await sync(c, manifest([{ skill_id: 'skl_x', name: '../x', folder: 'x', version: 1, files: [] }]));
    assert.ok(existsSync(skillDir(c)));
    await sync(c, manifest([], 'off'));
    assert.equal(existsSync(skillDir(c)), false);
    assert.equal(c.allowed(), true);
  });

  test('a file that does not match its hash installs nothing and is reported once', async () => {
    const c = setup();
    const bad = { ...NOTES, 'scripts/list.sh': 'echo other\n' };
    await sync(c, manifest([entry()]), bad);
    await sync(c, manifest([entry()]), bad);
    assert.equal(existsSync(skillDir(c)), false);
    assert.deepEqual(pendingEvents(c.home, 'hub-s').map((e) => e.state), ['refused']);
  });
});

describe('through the worker', () => {
  test('a check-in that lists a skill installs it over the pinned connection and reports it', async () => {
    const files = pack(NOTES), seen = { reports: [], downloads: 0, unauthorized: 0 };
    const listed = { skill_id: 'skl_release-notes', name: 'release-notes', folder: 'conclave-release-notes', version: 1, restore_at: null, files: files.files.map((f) => ({ path: f.path, sha256: `sha256:${f.sha256}`, size: 1 })) };
    const hub = https.createServer({ key: pki.leafKey, cert: pki.leafPem }, (req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        const json = (status, b) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
        if (!String(req.headers.authorization ?? '').startsWith('Bearer ah_app_')) { seen.unauthorized++; return json(401, {}); }
        const url = new URL(req.url, 'https://x');
        if (url.pathname === '/connector/v1/check-in') return json(200, { ok: true, orders: 0, ignored_agents: 0, skills: { module: 'on', agents: [{ agent_id: 'agt_a', client: 'claude', skills: [listed] }] } });
        if (url.pathname === '/connector/v1/skills/skl_release-notes/files') { seen.downloads++; res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end(files.contents.get(url.searchParams.get('path'))); }
        if (url.pathname === '/connector/v1/skills/report') { seen.reports.push(...JSON.parse(raw).events); return json(200, { ok: true }); }
        if (url.pathname === '/connector/v1/orders') return json(200, { orders: [] });
        if (url.pathname === '/connector/v1/versions/approved') return json(200, { versions: [] });
        return json(200, { ok: true });
      });
    });
    await new Promise((r) => hub.listen(0, '127.0.0.1', r));
    const c = setup('claude', `https://127.0.0.1:${hub.address().port}`);
    const stop = new AbortController();
    const done = runWorker({ home: c.home, signal: stop.signal, log: () => {}, claudeJson: c.claudeJson, deps: { noBridge: true, noStream: true, noSync: true, intervalMs: 100, exec: () => ({ status: 1, stdout: '', stderr: '' }) } });
    try {
      const t0 = Date.now();
      while (!seen.reports.length && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 50));
    } finally { stop.abort(); await done; hub.closeAllConnections?.(); await new Promise((r) => hub.close(r)); }
    assert.equal(readFileSync(join(skillDir(c), 'SKILL.md'), 'utf8'), NOTES['SKILL.md']);
    assert.deepEqual(seen.reports.map((e) => [e.skill_id, e.version, e.state]), [['skl_release-notes', 1, 'installed']]);
    assert.equal(seen.downloads, 2, 'each file once, over several check-ins');
    assert.equal(seen.unauthorized, 0);
    assert.equal(c.allowed(), true);
  });
});

describe('a git clone', () => {
  const clone = (exclude) => {
    const c = setup(), ex = join(c.folder, '.git', 'info', 'exclude');
    mkdirSync(join(c.folder, '.git', 'info'), { recursive: true });
    writeFileSync(ex, exclude);
    install(c);
    return { c, ex };
  };

  test('keeps installed skills out of commits, adds the line once, and uninstall takes it out', () => {
    const { c, ex } = clone('*.log');
    install(c, { ...NOTES, 'scripts/list.sh': 'echo more\n' }, { version: 2 });
    assert.equal(readFileSync(ex, 'utf8'), '*.log\n.claude/skills/conclave-*/\n');
    runRemoval(c.home, { kind: 'folder', folder: c.folder, kinds: ['claude_skill', 'git_exclude'] }, { claudeJson: c.claudeJson, reparsePoints: () => new Set() });
    assert.equal(readFileSync(ex, 'utf8'), '*.log\n');
  });

  test('a clone that already hides everything is left as it is', () => {
    assert.equal(readFileSync(clone('*\n').ex, 'utf8'), '*\n');
  });
});

describe('uninstall', () => {
  test('removes exactly the installed files and leaves the user\'s own skill', () => {
    const c = setup();
    install(c);
    const mine = join(c.folder, '.claude', 'skills', 'mine'); mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, 'SKILL.md'), 'my own\n');
    runRemoval(c.home, { kind: 'folder', folder: c.folder, kinds: ['claude_skill'] }, { claudeJson: c.claudeJson, reparsePoints: () => new Set() });
    assert.equal(existsSync(skillDir(c)), false);
    assert.equal(readFileSync(join(mine, 'SKILL.md'), 'utf8'), 'my own\n');
    assert.equal(installedSkills(c.home).length, 0);
  });
});
