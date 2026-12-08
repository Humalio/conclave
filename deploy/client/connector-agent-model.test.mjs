// The agent's model (docs/connector.md, "The agent's model"): before every woken run the connector asks the hub for the model the operator
// chose and writes it into the folder's own client setting (Claude Code: settings.local.json, Codex: config.toml, Hermes: the agent home), so
// the run that starts next uses it; "PC default" removes it again; nobody having chosen leaves the folder alone. A fake program records what
// the folder held at the moment the run started; a fake hub answers the route. Temporary homes, nothing installed.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFolder } from './connector/registry.mjs';
import { createWake, setWake } from './connector/wake.mjs';
import { ORDER_REASONS } from './connector/orders.mjs';
import { clientFor } from './connector/clients/index.mjs';
import { guardHash } from './connector/guard.mjs';
import { canonicalFolder, folderIdentity } from './connector/paths.mjs';
import { MODEL_NAME } from './connector/clients/shared.mjs';
import { agentHome, chosenModel } from './connector/clients/hermes.mjs';
import { runFileAgent } from './connector/fileJobAgent.mjs';

const SHA = 'c'.repeat(64);
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-model-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

// What the folder held when the run started.
const probeDir = mk(), PROBE = join(probeDir, 'probe.mjs');
writeFileSync(PROBE, `
import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const rd = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
const h = process.env.HERMES_HOME;
appendFileSync(process.argv[2], JSON.stringify({
  claude: rd(join(process.cwd(), '.claude', 'settings.local.json')),
  codex: rd(join(process.cwd(), '.codex', 'config.toml')),
  hermes: h ? rd(join(h, 'config.yaml')) : null,
  hermesFile: h ? rd(join(h, 'conclave-model')) : null,
}) + '\\n');
console.log(JSON.stringify({ type: 'result', is_error: false, session_id: 's', permission_denials: [] }));
`);

/** A wake for one agent "dev" (client `provider`) whose hub answers the model route with `hub.model`. */
function world(provider) {
  const home = mk(), folder = join(home, 'work', 'dev'); mkdirSync(folder, { recursive: true });
  bindFolder(home, folder, { hubId: 'hub-w', caSha256: SHA, agent: 'dev', ...(provider ? { provider } : {}) });
  setWake(home, 'dev', true);
  const seen = join(home, 'seen.log'), hub = { answer: { chosen: false, model: null }, status: 200, asked: [] };
  const req = async (_h, _m, path, o = {}) => {
    if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-dev' } };
    if (path === '/connector/v1/wake/check') return { status: 200, json: { held: [], task_open: true, paused: false } };
    if (path.endsWith('/wake/validate')) return { status: 200, json: { state: 'ready' } };
    if (path === '/connector/v1/agent-model') { hub.asked.push(o.body); return { status: hub.status, json: hub.answer }; }
    return { status: 200, json: {} };
  };
  const wake = createWake({ home, log: () => {}, broker: { launcherRuns: new Set() }, deps: { now: () => 1_800_000_000_000, request: req, bin: () => process.execPath, args: () => [PROBE, seen], startTime: (pid) => (pid === process.pid ? 1234 : Date.now()) } });
  const ctx = { hubKey: 'hk', section: { hub_id: 'hub-w', ca_sha256: SHA, app_key: 'x', agents: { dev: { session_key: 'k-dev' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
  let n = 0;
  /** One woken run on a new task; resolves with what the folder held when it started. */
  const run = async () => {
    const before = existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').length : 0;
    await wake.onDeliver(ctx, { id: `pca_${++n}`, kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice: 'task_assigned', task: `task_m${n}` }] } }, ORDER_REASONS);
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && wake.state('hk').agents['agent-dev']?.run) await new Promise((r) => setTimeout(r, 25));
    await wake.finishAll();
    const rows = readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, before + 1, 'one run started');
    return rows.at(-1);
  };
  return { home, folder, hub, run };
}
const withHermes = async (fn) => {
  const root = mk(), conf = join(root, 'conf'), user = join(root, 'user');
  const saved = { c: process.env.CONCLAVE_HOME, h: process.env.HERMES_HOME };
  process.env.CONCLAVE_HOME = conf; process.env.HERMES_HOME = user;
  try {
    mkdirSync(conf, { recursive: true }); mkdirSync(user, { recursive: true });
    writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: openrouter\n  default: some/model\n');
    writeFileSync(join(user, '.env'), 'OPENROUTER_API_KEY=k\n');
    await fn({ root, conf, user });
  } finally {
    for (const [k, v] of [['CONCLAVE_HOME', saved.c], ['HERMES_HOME', saved.h]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('a disposable Hermes job pins the model in its temporary home and preserves the PC default', async () => {
  await withHermes(async ({ root, user }) => {
    const workspace = join(root, 'workspace'), seen = join(root, 'seen');
    mkdirSync(workspace);
    const options = { home: root, client: 'hermes', program: { file: process.execPath, prefix: [PROBE, seen] },
      model: 'local/available-model', text: 'Write a result', env: process.env, workspace, identity: folderIdentity(workspace) };
    const original = readFileSync(join(user, 'config.yaml'), 'utf8');
    assert.equal(await runFileAgent(options), true);
    assert.equal(await runFileAgent({ ...options, model: undefined }), true);
    const [selected, defaults] = readFileSync(seen, 'utf8').trim().split('\n').map(JSON.parse);
    assert.match(selected.hermes, /default: local\/available-model/);
    assert.match(selected.hermes, /provider: openrouter/);
    assert.match(defaults.hermes, /default: some\/model/);
    assert.equal(readFileSync(join(user, 'config.yaml'), 'utf8'), original);
    rmSync(join(user, 'config.yaml'));
    assert.deepEqual(await runFileAgent(options), { problem: 'model_unavailable' });
    assert.equal(readFileSync(seen, 'utf8').trim().split('\n').length, 2, 'missing PC config does not fall back and launch');
  });
});

describe('a woken Claude Code run uses the model chosen for the agent', () => {
  test('a chosen model is in settings.local.json at the start; PC default removes it; nobody having chosen leaves it', async () => {
    const w = world(null);
    mkdirSync(join(w.folder, '.claude'), { recursive: true });
    const file = join(w.folder, '.claude', 'settings.local.json');
    writeFileSync(file, JSON.stringify({ permissions: { defaultMode: 'default', allow: ['Bash(ls)'] }, model: 'restored-model' }));
    // nobody chose: what a move or restore wrote stays
    assert.equal(JSON.parse((await w.run()).claude).model, 'restored-model');
    assert.deepEqual(w.hub.asked.at(-1), { agent_id: 'agent-dev' });
    // chosen
    w.hub.answer = { chosen: true, model: 'claude-opus-4-1' };
    const set = JSON.parse((await w.run()).claude);
    assert.equal(set.model, 'claude-opus-4-1');
    assert.deepEqual(set.permissions, { defaultMode: 'default', allow: ['Bash(ls)'] }, 'nothing else in the file changes');
    // PC default
    w.hub.answer = { chosen: true, model: null };
    const cleared = JSON.parse((await w.run()).claude);
    assert.equal('model' in cleared, false);
    assert.equal(cleared.permissions.defaultMode, 'default');
  });
  test('a hub that cannot answer (an error, an older hub) leaves the folder as it is, and the run still starts', async () => {
    const w = world(null);
    mkdirSync(join(w.folder, '.claude'), { recursive: true });
    writeFileSync(join(w.folder, '.claude', 'settings.local.json'), JSON.stringify({ model: 'kept' }));
    w.hub.status = 404; w.hub.answer = { chosen: true, model: 'other' };
    assert.equal(JSON.parse((await w.run()).claude).model, 'kept');
    w.hub.status = 200; w.hub.answer = { error: 'x' };
    assert.equal(JSON.parse((await w.run()).claude).model, 'kept');
  });
});

describe('a woken Codex run uses the model chosen for the agent', () => {
  test('the top-level model line is set, replaced and removed; the connector\'s own table and the others stay', async () => {
    const w = world('codex');
    mkdirSync(join(w.folder, '.codex'), { recursive: true });
    const table = '[mcp_servers.conclave]\ncommand = "node"\nargs = ["c", "mcp", "f"]\n\n[projects."x"]\ntrust_level = "trusted"\n';
    writeFileSync(join(w.folder, '.codex', 'config.toml'), 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n\n' + table);
    w.hub.answer = { chosen: true, model: 'gpt-5-codex' };
    let t = (await w.run()).codex;
    assert.match(t, /^model = "gpt-5-codex"$/m);
    assert.ok(t.indexOf('model = "gpt-5-codex"') < t.indexOf('[mcp_servers.conclave]'), 'a top-level key, before the first table');
    assert.ok(t.includes(table) && t.includes('approval_policy = "on-request"'));
    w.hub.answer = { chosen: true, model: 'gpt-5' };
    t = (await w.run()).codex;
    assert.equal((t.match(/^model\s*=/gm) || []).length, 1);
    assert.match(t, /^model = "gpt-5"$/m);
    w.hub.answer = { chosen: true, model: null };
    t = (await w.run()).codex;
    assert.doesNotMatch(t, /^model\s*=/m);
    assert.ok(t.includes(table) && t.includes('sandbox_mode = "workspace-write"'));
  });
});

describe('a woken Hermes run uses the model chosen for the agent', () => {
  test('the agent home\'s model section names it; PC default removes the remembered choice and the user\'s own model comes back', async () => {
    await withHermes(async ({ root, conf, user }) => {
      const w = world('hermes');
      clientFor('hermes').writeEntry(conf, w.folder, { node: process.execPath, connector: join(root, 'conclave.mjs') }, { claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(w.folder)] });
      const dir = agentHome(w.folder);
      w.hub.answer = { chosen: true, model: 'vm003/qwen3.8-27b' };
      let s = await w.run();
      assert.match(s.hermes, /default: vm003\/qwen3\.8-27b/);
      assert.match(s.hermes, /provider: openrouter/, 'the endpoint stays the PC\'s own');
      assert.equal(s.hermesFile, 'vm003/qwen3.8-27b\n');
      w.hub.answer = { chosen: true, model: null };
      s = await w.run();
      assert.match(s.hermes, /default: some\/model/, 'the PC\'s own model is back');
      assert.doesNotMatch(s.hermes, /qwen3/);
      assert.equal(s.hermesFile, null);
      assert.equal(chosenModel(dir), null);
      assert.ok(readFileSync(join(user, 'config.yaml'), 'utf8').includes('some/model'), 'the user\'s own config is never written');
    });
  });
  test('a restore with no model (null) lets a remembered choice go, one without a say (undefined) keeps it', async () => {
    await withHermes(async ({ root, conf }) => {
      const w = world('hermes'), cx = { claudeJson: join(root, '.claude.json'), folders: [canonicalFolder(w.folder)] }, base = { node: process.execPath, connector: join(root, 'conclave.mjs') };
      const h = clientFor('hermes'), dir = agentHome(w.folder);
      h.writeEntry(conf, w.folder, { ...base, model: 'a/b-1' }, cx);
      assert.equal(chosenModel(dir), 'a/b-1');
      h.writeEntry(conf, w.folder, base, cx);
      assert.equal(chosenModel(dir), 'a/b-1', 'not asked: kept');
      h.writeEntry(conf, w.folder, { ...base, model: null }, cx);
      assert.equal(chosenModel(dir), null, 'the PC default: let go');
      assert.match(readFileSync(join(dir, 'config.yaml'), 'utf8'), /default: some\/model/);
    });
  });
});

describe('the applying itself', () => {
  test('a name with brackets, a space or a leading dash is never written, by any client', async () => {
    const w = world(null);
    mkdirSync(join(w.folder, '.claude'), { recursive: true }); mkdirSync(join(w.folder, '.codex'), { recursive: true });
    const cl = join(w.folder, '.claude', 'settings.local.json'), cx = join(w.folder, '.codex', 'config.toml');
    writeFileSync(cl, '{"model":"ok"}'); writeFileSync(cx, 'model = "ok"\n');
    for (const bad of ['a[1m]', 'a b', '-x', 'x'.repeat(81), '../x']) {
      assert.equal(MODEL_NAME.test(bad), false, bad);
      // an invalid name counts as "none": the model line goes, nothing invalid is written
      clientFor(null).applyModel(w.folder, bad); clientFor('codex').applyModel(w.folder, bad);
      assert.ok(!readFileSync(cl, 'utf8').includes(bad) && !readFileSync(cx, 'utf8').includes(bad), bad);
      writeFileSync(cl, '{"model":"ok"}'); writeFileSync(cx, 'model = "ok"\n');
    }
  });
  test('a model change is not a change to what the folder runs: the guard hash stays', () => {
    const w = world('codex');
    mkdirSync(join(w.folder, '.claude'), { recursive: true }); mkdirSync(join(w.folder, '.codex'), { recursive: true });
    writeFileSync(join(w.folder, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { defaultMode: 'default' } }));
    writeFileSync(join(w.folder, '.codex', 'config.toml'), 'approval_policy = "on-request"\n\n[mcp_servers.conclave]\ncommand = "node"\n');
    const h0 = guardHash(w.folder);
    assert.equal(clientFor(null).applyModel(w.folder, 'claude-opus-4-1'), true);
    assert.equal(clientFor('codex').applyModel(w.folder, 'gpt-5-codex'), true);
    assert.equal(guardHash(w.folder), h0);
    assert.equal(clientFor(null).applyModel(w.folder, 'claude-opus-4-1'), false, 'the same again changes nothing');
    // a setting that is not the model still counts
    writeFileSync(join(w.folder, '.codex', 'config.toml'), readFileSync(join(w.folder, '.codex', 'config.toml'), 'utf8').replace('on-request', 'never'));
    assert.notEqual(guardHash(w.folder), h0);
  });
});
