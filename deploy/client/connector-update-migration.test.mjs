// 0.10.7: what the connector does itself is not a change by someone else. An update brings a Codex or Hermes folder of an older build up
// to date with no repair and no new click; `repair` re-signs an allowance the folder had; the status screen gives Hermes its own open
// command; every Hermes reason has a text. Temporary folders only (CODEX_HOME, HERMES_HOME and CONCLAVE_HOME point into one); node:test.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';

const base = mkdtempSync(join(tmpdir(), 'cn-mig-'));
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = join(base, 'codex-home');
process.env.HERMES_HOME = join(base, 'hermes-user');
mkdirSync(process.env.CODEX_HOME, { recursive: true });
mkdirSync(process.env.HERMES_HOME, { recursive: true });
writeFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'model:\n  provider: custom\n  default: some-model\nproviders:\n  custom:\n    base_url: https://example.test/v1\n    key_env: CUSTOM_LLM_KEY\n');
writeFileSync(join(process.env.HERMES_HOME, '.env'), 'CUSTOM_LLM_KEY=sk-test\nCHAT_TOPIC=chat-room\n');
writeFileSync(join(process.env.HERMES_HOME, 'auth.json'), '{}\n');

const { putHub, putAgentKey } = await import('./connector/keyfile.mjs');
const { buildAgent, openWays } = await import('./connector/onboard.mjs');
const { folderApproved, resignAllowance } = await import('./connector/approvals.mjs');
const { resolveFolder, configHash } = await import('./connector/registry.mjs');
const { migrateClientHomes, repairFolder } = await import('./connector/register.mjs');
const { approveToolsInTable } = await import('./connector/clients/codex.mjs');
const { guardHash } = await import('./connector/guard.mjs');
const { agentHome, clearStaleGatewayState, stopStaleGateway, stopGateway } = await import('./connector/clients/hermes.mjs');
const { REASONS, line } = await import('./connector/reasons.mjs');
after(() => rmSync(base, { recursive: true, force: true }));
const pki = testCa('Migration CA');

let n = 0;
function setup(client) {
  const dir = join(base, `case${++n}`);
  const home = join(dir, 'home'), root = join(dir, 'root');
  mkdirSync(home, { recursive: true }); mkdirSync(root, { recursive: true });
  writeFileSync(join(home, 'conclave.mjs'), '');
  process.env.CONCLAVE_HOME = home; // the Hermes agent home lives under it
  const hubKey = putHub(home, { hubId: 'hub-mig', origin: 'https://127.0.0.1:1', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforMIGRATIONtest01' });
  putAgentKey(home, hubKey, 'worker-a', 'ah_ses_FAKEsessionKEYforMIGRATIONtest');
  const s = { hub_key: hubKey, pickup_id: 'pk_1', request: { root, project: 'proj', client } };
  const a = { label: 'worker-a', agent_id: 'agt_a', folder: 'worker-a', instructions: '# worker-a\n', client };
  const o = { claudeJson: join(dir, 'claude.json'), node: process.execPath, gitBin: null };
  const folder = buildAgent(home, s, a, o);
  return { home, folder, o, binding: () => resolveFolder(home, folder).binding };
}

/** The allowance an older build recorded: a pickup's row bound to the whole-folder hash only (no guard hash), as it was when the folder looked like this. */
function asOlderBuild(c) {
  const p = join(c.home, 'approvals.json');
  const a = JSON.parse(readFileSync(p, 'utf8'));
  for (const row of Object.values(a.folders)) { delete row.guard_sha256; row.config_sha256 = configHash(c.folder); }
  writeFileSync(p, JSON.stringify(a));
}

describe('Codex: the approval line reaches a folder an older build made', () => {
  test('the update adds default_tools_approval_mode to the connector\'s own table, and the folder stays allowed', () => {
    const c = setup('codex');
    const toml = join(c.folder, '.codex', 'config.toml');
    assert.match(readFileSync(toml, 'utf8'), /^default_tools_approval_mode = "approve"$/m, 'a new build writes it');
    // What 0.10.5 left: the table without the line, allowed as it was then.
    writeFileSync(toml, readFileSync(toml, 'utf8').replace(/^default_tools_approval_mode.*\n/m, ''));
    asOlderBuild(c);
    assert.equal(folderApproved(c.home, c.folder, c.binding()), true);
    const done = migrateClientHomes(c.home, { node: process.execPath });
    assert.deepEqual(done.length, 1);
    assert.match(readFileSync(toml, 'utf8'), /^default_tools_approval_mode = "approve"$/m);
    assert.equal(folderApproved(c.home, c.folder, c.binding()), true, 'the connector\'s own edit is not an allowance change');
    assert.equal(migrateClientHomes(c.home, { node: process.execPath }).length, 0, 'nothing more to do the second time');
  });
  test('a folder that was never allowed is not allowed by the update', () => {
    const c = setup('codex');
    const toml = join(c.folder, '.codex', 'config.toml');
    writeFileSync(toml, readFileSync(toml, 'utf8').replace(/^default_tools_approval_mode.*\n/m, ''));
    writeFileSync(join(c.home, 'approvals.json'), JSON.stringify({ folders: {} }));
    assert.equal(folderApproved(c.home, c.folder, c.binding()), false);
    migrateClientHomes(c.home, { node: process.execPath });
    assert.equal(folderApproved(c.home, c.folder, c.binding()), false, 'still waiting for its click');
  });
  test('repair does the same, and reports it', () => {
    const c = setup('codex');
    const toml = join(c.folder, '.codex', 'config.toml');
    writeFileSync(toml, readFileSync(toml, 'utf8').replace(/^default_tools_approval_mode.*\n/m, ''));
    asOlderBuild(c);
    const r = repairFolder(c.home, c.folder, { claudeJson: c.o.claudeJson, win: false });
    assert.ok(r.actions.includes('tools_approved'), JSON.stringify(r));
    assert.equal(folderApproved(c.home, c.folder, c.binding()), true, 'repair does not invalidate the folder\'s own allowance');
  });
  test('a table the PC user wrote is left alone', () => {
    const t = join(base, 'user-table.toml');
    writeFileSync(t, '[mcp_servers.conclave]\ncommand = "x"\nargs = ["y"]\n');
    assert.equal(approveToolsInTable(t, join(base, 'some-folder')), null);
    assert.equal(readFileSync(t, 'utf8'), '[mcp_servers.conclave]\ncommand = "x"\nargs = ["y"]\n');
  });
  test('the user\'s own "Always allow" blocks for the conclave server are not a change to what the folder runs', () => {
    const c = setup('codex');
    const toml = join(c.folder, '.codex', 'config.toml');
    const before = guardHash(c.folder);
    writeFileSync(toml, readFileSync(toml, 'utf8') + '\n[mcp_servers.conclave.tools.directives_read]\napproval_mode = "approve"\n');
    assert.equal(guardHash(c.folder), before, 'an approval alone changes nothing');
    writeFileSync(toml, readFileSync(toml, 'utf8') + '\n[mcp_servers.other]\ncommand = "x"\n');
    assert.notEqual(guardHash(c.folder), before, 'another server still does');
  });
});

describe('Hermes: an old agent home is filtered and its gateway cleared on update', () => {
  test('the .env keeps the model credentials only, a stale gateway state goes, and the folder stays allowed', () => {
    const c = setup('hermes');
    const dir = agentHome(c.folder);
    // What an older build left: a .env with a chat variable, and a gateway state naming a platform with no process behind it.
    writeFileSync(join(dir, '.env'), 'CUSTOM_LLM_KEY=sk-test\nCHAT_TOPIC=chat-room\n');
    writeFileSync(join(dir, 'gateway_state.json'), JSON.stringify({ pid: 2147483000, gateway_state: 'running', platforms: ['chat-x'] }));
    asOlderBuild(c);
    assert.equal(folderApproved(c.home, c.folder, c.binding()), true);
    const done = migrateClientHomes(c.home, { node: process.execPath });
    assert.equal(done.length, 1);
    const env = readFileSync(join(dir, '.env'), 'utf8');
    assert.match(env, /CUSTOM_LLM_KEY=/);
    assert.doesNotMatch(env, /CHAT_TOPIC/);
    assert.equal(existsSync(join(dir, 'gateway_state.json')), false, 'the stale claim is gone');
    assert.equal(folderApproved(c.home, c.folder, c.binding()), true, 'no click for the connector\'s own change');
  });
  test('a gateway state with a live process behind it is kept', () => {
    const dir = join(base, 'live-gw');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'gateway_state.json'), JSON.stringify({ pid: process.pid }));
    assert.equal(clearStaleGatewayState(dir), false);
    assert.ok(existsSync(join(dir, 'gateway_state.json')));
  });
  test('when a Hermes run ends its one-shot gateway is ended, whatever its age; another program or a stale pid is left', () => {
    const dir = join(base, `gwe${++n}`); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'gateway.pid'), JSON.stringify({ pid: 5151 }));
    let killed = [];
    assert.equal(stopGateway(dir, { info: () => ({ startMs: Date.now() - 1000, command: 'python -m hermes_cli.main gateway run' }), kill: (p) => killed.push(p) }), true);
    assert.deepEqual(killed, [5151]);
    assert.equal(existsSync(join(dir, 'gateway.pid')), false);
    writeFileSync(join(dir, 'gateway.pid'), JSON.stringify({ pid: 5252 })); killed = [];
    assert.equal(stopGateway(dir, { info: () => ({ startMs: 1, command: 'node server.js' }), kill: (p) => killed.push(p) }), false);
    assert.equal(stopGateway(dir, { info: () => null, kill: (p) => killed.push(p) }), false);
    assert.deepEqual(killed, []);
    assert.equal(stopGateway(join(base, 'nowhere')), false);
  });
  test('a wake never reuses a gateway older than the agent home last config change: it is ended, a younger one or another program is left', () => {
    const mk = (pid, state = 'pidfile') => {
      const dir = join(base, `gw${++n}`); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.yaml'), 'model:\n  provider: custom\n');
      writeFileSync(join(dir, state === 'pidfile' ? 'gateway.pid' : 'gateway_state.json'), JSON.stringify({ pid }));
      return dir;
    };
    const now = Date.now();
    const old = { startMs: now - 3_600_000, command: 'python -m hermes_cli.main gateway run' };
    // an old gateway: ended, and its files go
    let dir = mk(4242), killed = [];
    assert.equal(stopStaleGateway(dir, { info: () => old, kill: (p) => killed.push(p) }), true);
    assert.deepEqual(killed, [4242]);
    assert.equal(existsSync(join(dir, 'gateway.pid')), false);
    // the same through the state file
    dir = mk(4343, 'state'); killed = [];
    assert.equal(stopStaleGateway(dir, { info: () => old, kill: (p) => killed.push(p) }), true);
    assert.deepEqual(killed, [4343]);
    // a gateway that started after the last change is kept
    dir = mk(4444); killed = [];
    assert.equal(stopStaleGateway(dir, { info: () => ({ startMs: now + 60_000, command: 'hermes gateway run' }), kill: (p) => killed.push(p) }), false);
    assert.deepEqual(killed, []);
    // a reused process id (not Hermes) is never touched, and neither is a process that is gone
    dir = mk(4545); killed = [];
    assert.equal(stopStaleGateway(dir, { info: () => ({ startMs: now - 3_600_000, command: 'notepad.exe' }), kill: (p) => killed.push(p) }), false);
    assert.equal(stopStaleGateway(dir, { info: () => null, kill: (p) => killed.push(p) }), false);
    assert.deepEqual(killed, []);
    // the real process lookup: this very process is no Hermes gateway
    dir = mk(process.pid); killed = [];
    assert.equal(stopStaleGateway(dir, { kill: (p) => killed.push(p) }), false);
    assert.deepEqual(killed, []);
  });
  test('every Hermes reason has its own text, and hermes_env_linked no longer points back at check', () => {
    for (const code of ['hermes_env_linked', 'hermes_env_chat_bindings', 'hermes_entry_changed', 'hermes_not_set_up', 'hermes_credentials_missing', 'hermes_credentials_drift', 'hermes_config_unreadable']) {
      assert.ok(REASONS[code], code);
      assert.doesNotMatch(line(code), /^Conclave could not sign this folder in/, code);
    }
    assert.match(line('hermes_env_linked'), /Run: conclave repair/);
  });
});

describe('the status screen and the setup status', () => {
  test('a Hermes agent is opened with HERMES_HOME set to its own home; plain `hermes --in` is not offered', () => {
    const c = setup('hermes');
    const a = { label: 'worker-a', role: 'dev', hub_label: 'worker-a' };
    const w = openWays(c.folder, a, 'Team', false, 'hermes');
    assert.ok(w.hermes.includes(`HERMES_HOME=`) && w.hermes.includes(agentHome(c.folder).replace(/\\/g, '/')) || w.hermes.includes(agentHome(c.folder)), w.hermes);
    assert.match(w.hermes, /hermes chat/);
    assert.doesNotMatch(w.hermes, /--in/);
    const win = openWays(c.folder, a, 'Team', true, 'hermes');
    assert.match(win.hermes, /\$env:HERMES_HOME=/);
    assert.equal(openWays(c.folder, a, 'Team', false, 'codex').hermes, undefined, 'only a Hermes agent gets it');
  });
  test('the usage text no longer lists `allow`', () => {
    const src = readFileSync(new URL('./conclave.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /conclave mcp <folder> \| allow/);
  });
});
