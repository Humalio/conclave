// Hermes runs are reliable (docs/connector.md, "The agent's model" and "A failed run"): a model change reaches a resumed session (the session holds
// the model it began with, so the run starts a new one and says so), and a run that fails because the gateway lists a model its endpoint cannot
// serve (HTTP 400) is reported to the hub with its reason. A fake program stands in for the client; a fake hub answers the routes and records the
// reports. Temporary homes, nothing installed.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFolder } from './connector/registry.mjs';
import { createWake, setWake } from './connector/wake.mjs';
import { ORDER_REASONS } from './connector/orders.mjs';
import { failureOf, hermes, roleText, ROLE_FILE } from './connector/clients/hermes.mjs';

const SHA = 'd'.repeat(64);
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-reliable-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

// The fake client: records whether it was asked to resume and which session; ends with the result line the test chose (a file, `mode`).
const probeDir = mk(), PROBE = join(probeDir, 'probe.mjs'), MODE = join(probeDir, 'mode.json');
writeFileSync(PROBE, `
import { readFileSync, appendFileSync } from 'node:fs';
const mode = JSON.parse(readFileSync(${JSON.stringify(MODE)}, 'utf8'));
appendFileSync(process.argv[2], JSON.stringify({ resume: process.argv[3], session: process.argv[4] }) + '\\n');
console.log(JSON.stringify(mode.line));
`);

function world(provider) {
  const home = mk(), folder = join(home, 'work', 'dev'); mkdirSync(folder, { recursive: true });
  const conf = join(home, 'conf'), user = join(home, 'user');
  mkdirSync(conf, { recursive: true }); mkdirSync(user, { recursive: true });
  writeFileSync(join(user, 'config.yaml'), 'model:\n  provider: openrouter\n  default: some/model\n');
  writeFileSync(join(user, '.env'), 'OPENROUTER_API_KEY=k\n');
  process.env.CONCLAVE_HOME = conf; process.env.HERMES_HOME = user;
  bindFolder(home, folder, { hubId: 'hub-w', caSha256: SHA, agent: 'dev', ...(provider ? { provider } : {}) });
  setWake(home, 'dev', true);
  const seen = join(home, 'seen.log'), logs = [], reports = [], hub = { answer: { chosen: false, model: null } };
  const req = async (_h, _m, path, o = {}) => {
    if (path === '/connector/v1/turn-tokens') return { status: 200, json: { token: 'ah_turn_x', agent_id: 'agent-dev' } };
    if (path === '/connector/v1/wake/check') return { status: 200, json: { held: [], task_open: true, paused: false } };
    if (path.endsWith('/wake/validate')) return { status: 200, json: { state: 'ready' } };
    if (path === '/connector/v1/agent-model') return { status: 200, json: hub.answer };
    if (path === '/connector/v1/wake/report') reports.push(o.body);
    return { status: 200, json: {} };
  };
  const wake = createWake({ home, log: (m) => logs.push(m), broker: { launcherRuns: new Set() }, deps: { now: () => 1_800_000_000_000, request: req, bin: () => process.execPath, args: (_p, o) => [PROBE, seen, String(!!o.resume), String(o.session ?? '')], startTime: (pid) => (pid === process.pid ? 1234 : Date.now()) } });
  const ctx = { hubKey: 'hk', section: { hub_id: 'hub-w', ca_sha256: SHA, app_key: 'x', agents: { dev: { session_key: 'k-dev' } } }, hub: { origin: 'https://127.0.0.1:1' }, auth: {} };
  let n = 0;
  const run = async (task, line) => {
    writeFileSync(MODE, JSON.stringify({ line }));
    await wake.onDeliver(ctx, { id: `pca_${++n}`, kind: 'deliver', payload: { agent_id: 'agent-dev', items: [{ notice: 'task_assigned', task }] } }, ORDER_REASONS);
    const t0 = Date.now();
    while (Date.now() - t0 < 15000 && wake.state('hk').agents['agent-dev']?.run) await new Promise((r) => setTimeout(r, 25));
    await wake.finishAll();
    return readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  };
  return { run, hub, logs, reports, wake };
}
const OK = (id) => ({ type: 'result', exit_code: 0, text: 'done', session_id: id });
const done = (w) => w.reports.filter((r) => r.state === 'ended').at(-1);

describe('a model change reaches a resumed Hermes session', () => {
  test('the same task resumes its session while the model stays, and starts a new one when it changed (said in the log)', async () => {
    const w = world('hermes');
    w.hub.answer = { chosen: true, model: 'vm003/qwen3.8-27b-nothink' };
    assert.equal((await w.run('task_r1', OK('sess-a'))).resume, 'false', 'the first run starts a session');
    const again = await w.run('task_r1', OK('sess-a'));
    assert.deepEqual(again, { resume: 'true', session: 'sess-a' }, 'the model is the same: the session resumes');
    w.hub.answer = { chosen: true, model: 'vm003/other-model' };
    const changed = await w.run('task_r1', OK('sess-b'));
    assert.equal(changed.resume, 'false', 'the model changed: a new session, not the old one');
    assert.ok(w.logs.some((l) => /new because the model changed to vm003\/other-model/.test(l)), 'the log says why');
    assert.deepEqual(await w.run('task_r1', OK('sess-b')), { resume: 'true', session: 'sess-b' }, 'the new session is the one that resumes next');
  });
  test('PC default after a chosen model is a change too; nobody having chosen never is', async () => {
    const w = world('hermes');
    w.hub.answer = { chosen: true, model: 'vm003/a' };
    await w.run('task_r2', OK('s1'));
    w.hub.answer = { chosen: true, model: null };
    assert.equal((await w.run('task_r2', OK('s2'))).resume, 'false');
    w.hub.answer = { chosen: false, model: null };
    assert.equal((await w.run('task_r2', OK('s2'))).resume, 'true', 'no choice on record: nothing to compare, the session resumes');
  });
  test('sessions that began before any model was chosen, task and inbox alike, each start new once after the choice', async () => {
    const w = world('hermes');
    w.hub.answer = { chosen: false, model: null };
    await w.run('task_a', OK('sa'));
    await w.run('task_b', OK('sb'));
    w.hub.answer = { chosen: true, model: 'vm003/qwen3.8-27b-nothink' };
    assert.equal((await w.run('task_a', OK('sa2'))).resume, 'false', 'task A: new session');
    assert.equal((await w.run('task_b', OK('sb2'))).resume, 'false', 'task B: the config was already rewritten, still a new session');
    assert.deepEqual(await w.run('task_a', OK('sa2')), { resume: 'true', session: 'sa2' });
    assert.deepEqual(await w.run('task_b', OK('sb2')), { resume: 'true', session: 'sb2' });
  });
  test('a client that keeps the model outside its session (Claude Code) still resumes after a change', async () => {
    const w = world(null);
    w.hub.answer = { chosen: true, model: 'claude-opus-4-1' };
    await w.run('task_r3', { type: 'result', is_error: false, session_id: 'c1', permission_denials: [] });
    w.hub.answer = { chosen: true, model: 'claude-sonnet-4' };
    assert.deepEqual(await w.run('task_r3', { type: 'result', is_error: false, session_id: 'c1', permission_denials: [] }), { resume: 'true', session: 'c1' });
  });
});

describe('a Hermes run the model cannot serve is reported with its reason', () => {
  test('the gateway answering 400 ends the run with the problem model_unavailable', async () => {
    const w = world('hermes');
    w.hub.answer = { chosen: true, model: 'vm003/qwen3.5:9b' };
    await w.run('task_f1', { type: 'result', exit_code: 1, text: 'HTTP 400: Bad Request from the gateway for model vm003/qwen3.5:9b' });
    assert.equal(done(w).problem, 'model_unavailable');
    assert.ok(w.logs.some((l) => /not served/.test(l)));
  });
  test('a clean run, a rate limit and a refused key keep their own words', async () => {
    const w = world('hermes');
    await w.run('task_f2', OK('s'));
    assert.equal(done(w).problem, undefined);
    await w.run('task_f3', { type: 'result', exit_code: 1, text: 'HTTP 401: invalid api key' });
    assert.equal(done(w).problem, 'model_credentials');
  });
  test('failureOf names the cause from the result text', () => {
    assert.equal(failureOf('Error: HTTP 400 Bad Request'), 'model_unavailable');
    assert.equal(failureOf('model qwen3.5:9b does not exist'), 'model_unavailable');
    assert.equal(failureOf('HTTP 429 too many requests'), 'rate_limited');
    assert.equal(failureOf('HTTP 401 Unauthorized'), 'credentials');
    assert.equal(failureOf('something else broke'), 'failed');
    assert.equal(failureOf('error code: 400'), 'model_unavailable');
    assert.equal(failureOf('Error at line 404 of notes.md; the page 400 words long was missing'), 'failed', '404 or 400 in another meaning is not a model failure');
  });
});

describe('repair brings a Hermes role file up to date', () => {
  test('the new text replaces only what the connector recorded', () => {
    const home = mk(), folder = mk(), cx = { folders: [folder], home }, md = join(folder, ROLE_FILE);
    hermes.writeRole(home, folder, '(team role: worker)', cx);
    assert.deepEqual(hermes.refreshRole(home, folder, '(team role: worker)', cx), {}, 'nothing to change');
    assert.deepEqual(hermes.refreshRole(home, folder, '(team role: curator)', cx), { action: 'role_file_refreshed' });
    assert.equal(readFileSync(md, 'utf8'), roleText('(team role: curator)'));
    writeFileSync(md, 'my own notes');
    assert.deepEqual(hermes.refreshRole(home, folder, '(team role: reviewer)', cx), {});
    assert.equal(readFileSync(md, 'utf8'), 'my own notes');
  });
});
