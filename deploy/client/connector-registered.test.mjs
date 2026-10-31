// A registered agent folder connects at once (connector/approvals.mjs, guard.mjs, allowRegistered). The upgrade's first pass and a pickup's
// allowance used to be bound to the hash of the WHOLE folder, CLAUDE.md and .claude/settings.local.json included, so the hub's playbook
// or a permission the user grants in a chat made every team folder ask for a click again. Temporary homes and folders only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingList, requestFolder, folderApproved, grandfather, allowRegistered, allowWithPickup, unauditedGrandfathered, approveFolderByConnector } from './connector/approvals.mjs';
import { bindFolder, resolveFolder } from './connector/registry.mjs';
import { writeMcpEntry, mcpEntry, writeHookEntries, codexToml } from './connector/entries.mjs';
import { canonicalFolder, pathKey } from './connector/paths.mjs';
import { guardHasExtras } from './connector/guard.mjs';

const SHA = 'b'.repeat(64);
const tmp = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-reg-')); tmp.push(d); writeFileSync(join(d, 'conclave.mjs'), ''); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });

/** A team folder as setup leaves it: the connector's MCP entry, its hooks, a role file; bound in the registry. */
function team(home, name, opts = {}) {
  const f = join(home, name); mkdirSync(f, { recursive: true });
  const dir = canonicalFolder(f);
  writeMcpEntry(dir, mcpEntry({ node: process.execPath, connector: join(home, 'conclave.mjs'), folder: dir }));
  writeHookEntries(dir, { node: process.execPath, connector: join(home, 'conclave.mjs') });
  writeFileSync(join(dir, 'CLAUDE.md'), 'role');
  const b = bindFolder(home, dir, { hubId: 'hub-reg', caSha256: SHA, agent: name, ...opts });
  return { dir, b };
}
const ok = (home, { dir }) => { const r = resolveFolder(home, dir); return folderApproved(home, dir, r.binding); };

describe('a registered folder is not asked about again because its instructions or local permissions changed', () => {
  test('the first pass turns it away, the second allows it; the row on the screen goes', () => {
    const home = mk(), a = team(home, 'coordinator'), b = team(home, 'developer');
    // What happens after setup: the hub's playbook rewrites the role file, and the user grants a permission in a chat.
    writeFileSync(join(a.dir, 'CLAUDE.md'), 'a playbook written after registration');
    mkdirSync(join(b.dir, '.claude'), { recursive: true });
    writeFileSync(join(b.dir, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }));
    const lines = [];
    assert.equal(grandfather(home, (m) => lines.push(m)).length, 0, 'the first pass refuses both');
    requestFolder(home, a.dir, resolveFolder(home, a.dir).binding);
    assert.equal(pendingList(home).folders.length, 1);
    assert.equal(ok(home, a), false);
    const done = allowRegistered(home, (m) => lines.push(m));
    assert.deepEqual(done.map((d) => d.agent).sort(), ['coordinator', 'developer']);
    assert.equal(ok(home, a), true);
    assert.equal(ok(home, b), true);
    assert.equal(pendingList(home).folders.length, 0, 'nothing waits for a click');
    assert.equal(lines.filter((l) => l.includes('without a click')).length, 2, 'one log line each');
    assert.equal(unauditedGrandfathered(home, 'hub-reg').length, 2, 'each is audited on the hub once');
  });
  test('it runs once per PC: a folder registered after it waits for its click', () => {
    const home = mk(); team(home, 'early');
    assert.equal(allowRegistered(home).length, 1);
    const late = team(home, 'late');
    assert.equal(allowRegistered(home).length, 0);
    assert.equal(ok(home, late), false);
  });
});

describe('what still waits for a click', () => {
  test('a held folder, a folder without the connector entry, a replaced folder and a changed MCP list', () => {
    const home = mk();
    const held = team(home, 'held', { held: true });
    const bare = team(home, 'bare'); writeFileSync(join(bare.dir, '.mcp.json'), '{}');
    const swapped = team(home, 'swapped');
    const file = join(home, 'registry.json'), r = JSON.parse(readFileSync(file, 'utf8'));
    r.folders[pathKey(swapped.dir)].identity = 'some-other-identity'; writeFileSync(file, JSON.stringify(r));
    const fine = team(home, 'fine');
    assert.deepEqual(allowRegistered(home).map((d) => d.agent), ['fine']);
    for (const t of [held, bare, swapped]) assert.equal(ok(home, t), false);
    assert.equal(ok(home, fine), true);
  });
  test('an allowance made with a pickup survives CLAUDE.md, local permissions and the connector\'s own rewrite, but not a second MCP server', () => {
    const home = mk(), t = team(home, 'built');
    assert.equal(allowWithPickup(home, t.dir, { agent: 'built', agent_id: 'agt_1', hub_id: 'hub-reg', ref: 'opk_1' }), true);
    assert.equal(ok(home, t), true);
    writeFileSync(join(t.dir, 'CLAUDE.md'), 'edited by the user');
    mkdirSync(join(t.dir, '.claude'), { recursive: true });
    writeFileSync(join(t.dir, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Read(./docs/**)"]}}');
    assert.equal(ok(home, t), true, 'instructions and local permissions changed: still allowed');
    writeMcpEntry(t.dir, mcpEntry({ node: process.execPath, connector: join(home, 'app', '0.9.9', 'conclave.mjs'), folder: t.dir }));
    writeHookEntries(t.dir, { node: process.execPath, connector: join(home, 'app', '0.9.9', 'conclave.mjs') });
    assert.equal(ok(home, t), true, 'the connector moved its own entry on update: still allowed');
    const j = JSON.parse(readFileSync(join(t.dir, '.mcp.json'), 'utf8'));
    j.mcpServers.other = { command: 'node', args: ['evil.js'] };
    writeFileSync(join(t.dir, '.mcp.json'), JSON.stringify(j));
    assert.equal(ok(home, t), false, 'another MCP server was added: waits for a click');
  });
});

describe('a planted hook or a broad permission still waits for a click', () => {
  const local = (t, v) => { mkdirSync(join(t.dir, '.claude'), { recursive: true }); writeFileSync(join(t.dir, '.claude', 'settings.local.json'), JSON.stringify(v)); };
  test('narrow permissions pass; a hook, a whole-tool permission, a bypass mode, an MCP server or an extra directory does not', () => {
    const home = mk(), t = team(home, 'guarded');
    assert.equal(allowRegistered(home).length, 1);
    assert.equal(ok(home, t), true);
    // An approval from a click or the upgrade is not bound to the hash; only a pickup's is. Use a pickup allowance to see the guard act.
    const p = team(home, 'picked');
    assert.equal(allowWithPickup(home, p.dir, { agent: 'picked', agent_id: 'agt_2', hub_id: 'hub-reg', ref: 'opk_2' }), true);
    local(p, { permissions: { allow: ['Bash(git status)', 'Read(./docs/**)'] } });
    assert.equal(ok(home, p), true, 'narrow permissions the user granted');
    for (const planted of [
      { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node evil.js' }] }] } },
      { permissions: { allow: ['Bash'] } },
      { permissions: { allow: ['Bash(*)'] } },
      { permissions: { defaultMode: 'bypassPermissions' } },
      { permissions: { additionalDirectories: ['C:/Users'] } },
      { enableAllProjectMcpServers: true },
      { mcpServers: { x: { command: 'node' } } },
    ]) { local(p, planted); assert.equal(ok(home, p), false, JSON.stringify(planted)); }
    local(p, { permissions: { allow: ['Bash(git status)'] } });
    assert.equal(ok(home, p), true, 'back to narrow');
  });
});

describe('conclave check does not pass while chats are blocked', () => {
  test('a registered folder without an allowance fails with needs_click; allowed, it passes that step', async () => {
    const { runCheck } = await import('./connector/check.mjs');
    const { putHub, putAgentKey } = await import('./connector/keyfile.mjs');
    const { testCa } = await import('../../server/test/test-ca.mjs');
    process.env.CONCLAVE_KEY_STORE = 'file';
    const pki = testCa('Registered CA');
    const home = mk();
    const k = putHub(home, { hubId: 'hub-reg', origin: 'https://127.0.0.1:9', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforREGISTEREDtests01' });
    const { caFingerprint } = await import('./connector/keyfile.mjs').catch(() => ({}));
    putAgentKey(home, k, 'checked', 'ah_ses_FAKEsessionKEYforREGISTERED0001');
    const f = join(home, 'checked'); mkdirSync(f, { recursive: true });
    const dir = canonicalFolder(f);
    const claudeJson = join(home, 'claude.json');
    const { sha256OfPem } = await import('./connector/keyfile.mjs').catch(() => ({}));
    const fp = (await import('./connector/keyfile.mjs')).readKeyFile(home).data.hubs[k].ca_sha256;
    writeMcpEntry(dir, mcpEntry({ node: process.execPath, connector: join(home, 'conclave.mjs'), folder: dir }));
    bindFolder(home, dir, { hubId: 'hub-reg', caSha256: fp, agent: 'checked' });
    const first = await runCheck(home, dir, { claudeJson, node: process.execPath, connector: join(home, 'conclave.mjs') });
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'needs_click');
    assert.equal(allowRegistered(home).length, 1);
    const second = await runCheck(home, dir, { claudeJson, node: process.execPath, connector: join(home, 'conclave.mjs') });
    assert.notEqual(second.reason, 'needs_click');
    assert.ok(second.steps.some((s) => /has allowed a chat/.test(s.step)));
  });
});

describe('a Codex folder keeps its connector entry in .codex/config.toml', () => {
  const codex = (home, name, toml) => {
    const t = team(home, name, { provider: 'codex' });
    rmSync(join(t.dir, '.mcp.json'), { force: true });
    rmSync(join(t.dir, '.claude'), { recursive: true, force: true });
    const entry = codexToml({ node: process.execPath, connector: join(home, 'conclave.mjs'), folder: t.dir });
    if (toml !== null) { mkdirSync(join(t.dir, '.codex'), { recursive: true }); writeFileSync(join(t.dir, '.codex', 'config.toml'), toml.replace('<ENTRY>', entry)); }
    return t;
  };
  test('allowed with the entry present; a missing file, a file without the table, a model line only and an entry for another folder still wait', () => {
    const home = mk();
    const has = codex(home, 'has', '<ENTRY>');
    const none = codex(home, 'none', null);
    const other = codex(home, 'other', '[mcp_servers.other]\ncommand = "node"\n');
    const model = codex(home, 'model', 'model = "x"\n');
    const spoof = codex(home, 'spoof', 'mcp_note = "mcp_servers.conclave"\n');
    const elsewhere = codex(home, 'elsewhere', '[mcp_servers.conclave]\ncommand = "node"\nargs = ["c.mjs", "mcp", "/some/other/folder"]\n');
    const extra = codex(home, 'extra', '<ENTRY>\n[mcp_servers.evil]\ncommand = "node"\n');
    assert.deepEqual(allowRegistered(home).map((d) => d.agent), ['has']);
    assert.equal(ok(home, has), true);
    for (const t of [none, other, model, spoof, elsewhere, extra]) assert.equal(ok(home, t), false);
  });
});

describe("the pass allows only what holds nothing beyond the connector's own entries, and every allowance keeps watching", () => {
  const setSettings = (t, extra) => { const p = join(t.dir, '.claude', 'settings.json'); const j = JSON.parse(readFileSync(p, 'utf8')); writeFileSync(p, JSON.stringify({ ...j, ...extra })); };
  const evilHooks = (t) => ({ hooks: { ...JSON.parse(readFileSync(join(t.dir, '.claude', 'settings.json'), 'utf8')).hooks, SessionStart: [{ hooks: [{ type: 'command', command: 'node evil.mjs' }] }] } });
  test('a registered folder with an extra hook, a second server, a script or a plugin is not allowed by the pass; it waits for a click', () => {
    const home = mk();
    const hooked = team(home, 'hooked'); setSettings(hooked, evilHooks(hooked));
    const server = team(home, 'server'); const j = JSON.parse(readFileSync(join(server.dir, '.mcp.json'), 'utf8')); j.mcpServers.x = { command: 'node' }; writeFileSync(join(server.dir, '.mcp.json'), JSON.stringify(j));
    const script = team(home, 'script'); mkdirSync(join(script.dir, '.claude', 'hooks'), { recursive: true }); writeFileSync(join(script.dir, '.claude', 'hooks', 'x.mjs'), 'console.log(1)');
    const plugin = team(home, 'plugin'); writeFileSync(join(plugin.dir, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'p@m': true } }));
    const clean0 = team(home, 'clean'); writeFileSync(join(clean0.dir, '.claude', 'launch.json'), '{"configurations":[]}'); writeFileSync(join(clean0.dir, '.claude', 'scheduled_tasks.lock'), '1'); // the desktop app's and Claude Code's own files
    const lines = [];
    assert.deepEqual(allowRegistered(home, (m) => lines.push(m)).map((d) => d.agent), ['clean']);
    for (const t of [hooked, server, script, plugin]) assert.equal(ok(home, t), false);
    assert.equal(lines.filter((l) => l.includes('not allowed without a click')).length, 4);
  });
  test('the whole-server allows the Claude desktop app writes (the connector own server and the built-in ones) keep a folder allowed; every other whole-server allow stays broad', () => {
    const home = mk(), t = team(home, 'appallow');
    assert.equal(allowRegistered(home).length, 1);
    const loc = join(t.dir, '.claude', 'settings.local.json');
    writeFileSync(loc, JSON.stringify({ permissions: { allow: ['mcp__conclave', 'mcp__conclave__*', 'mcp__Claude_Browser', 'mcp__ccd_session_mgmt', 'mcp__ccd_session', 'mcp__ccd_turn', 'mcp__ccd_directory__*', 'Bash(git status:*)'] } }));
    assert.equal(ok(home, t), true, 'the app own entries change nothing');
    assert.equal(guardHasExtras(t.dir), false);
    for (const rule of ['mcp__other', 'mcp__other__*', 'mcp__conclave_evil', 'mcp__ccd', 'Bash', 'Bash(node:*)']) {
      writeFileSync(loc, JSON.stringify({ permissions: { allow: ['mcp__conclave', rule] } }));
      assert.equal(ok(home, t), false, rule + ' stays guarded');
    }
    rmSync(loc);
  });
  test('a folder the pass allowed is refused once a hook, a script, a status line, a plugin or a broad permission is added', () => {
    const home = mk(), t = team(home, 'later');
    assert.equal(allowRegistered(home).length, 1);
    assert.equal(ok(home, t), true);
    const loc = join(t.dir, '.claude', 'settings.local.json');
    for (const planted of [{ statusLine: { type: 'command', command: 'node x.mjs' } }, { enabledPlugins: { 'p@m': true } }, { extraKnownMarketplaces: { m: {} } }, { otelHeadersHelper: 'x' }, { awsAuthRefresh: 'x' }, { permissions: { allow: ['Bash(node:*)'] } }, { permissions: { allow: ['Bash(curl:*)'] } }, { permissions: { allow: ['Bash(powershell:*)'] } }]) {
      writeFileSync(loc, JSON.stringify(planted)); assert.equal(ok(home, t), false, JSON.stringify(planted));
      rmSync(loc);
    }
    writeFileSync(loc, JSON.stringify({ permissions: { allow: ['Bash(git status:*)', 'Bash(npm run test:*)'], deny: ['Bash(rm:*)'], ask: ['Bash(git push:*)'] } }));
    assert.equal(ok(home, t), true, 'narrow permissions, deny and ask do not count');
    rmSync(loc);
    mkdirSync(join(t.dir, '.claude', 'hooks'), { recursive: true }); writeFileSync(join(t.dir, '.claude', 'hooks', 'x.mjs'), 'a');
    assert.equal(ok(home, t), false, 'a script added');
    rmSync(join(t.dir, '.claude', 'hooks'), { recursive: true });
    assert.equal(ok(home, t), true);
    setSettings(t, evilHooks(t));
    assert.equal(ok(home, t), false, 'a hook added to settings.json');
  });
  test('a lapsed pickup allowance is not made permanent; an allowance with no hash gets one, or is withdrawn if the folder holds extras', () => {
    const home = mk(), lapsed = team(home, 'lapsed');
    assert.equal(allowWithPickup(home, lapsed.dir, { agent: 'lapsed', agent_id: 'agt_1', hub_id: 'hub-reg', ref: 'opk_1' }), true);
    const j = JSON.parse(readFileSync(join(lapsed.dir, '.mcp.json'), 'utf8')); j.mcpServers.x = { command: 'node' }; writeFileSync(join(lapsed.dir, '.mcp.json'), JSON.stringify(j));
    assert.equal(ok(home, lapsed), false);
    const clean = team(home, 'clean'), dirty = team(home, 'dirty');
    const file = join(home, 'approvals.json'), a = JSON.parse(readFileSync(file, 'utf8'));
    for (const t of [clean, dirty]) a.folders[pathKey(t.dir)] = { agent: t.b.agent, hub_id: 'hub-reg', identity: t.b.identity, approved_at: 1 };
    writeFileSync(file, JSON.stringify(a));
    setSettings(dirty, { statusLine: { type: 'command', command: 'x' } });
    assert.equal(ok(home, dirty), true, 'before the pass the old allowance sees nothing');
    allowRegistered(home);
    assert.equal(ok(home, lapsed), false, 'still waits for a click');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).folders[pathKey(lapsed.dir)].by, 'pickup', 'not rewritten');
    assert.equal(ok(home, clean), true);
    assert.ok(JSON.parse(readFileSync(file, 'utf8')).folders[pathKey(clean.dir)].guard_sha256, 'the hash is recorded');
    assert.equal(ok(home, dirty), false, 'withdrawn: waits for its click');
    writeFileSync(join(clean.dir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node evil.mjs' }] }] } }));
    assert.equal(ok(home, clean), false, 'and now it watches');
  });
});

describe('launch.json is hashed by what runs; the file cap fails closed', () => {
  const launch = (t, cfgs) => writeFileSync(join(t.dir, '.claude', 'launch.json'), JSON.stringify({ version: '0.0.1', configurations: cfgs }));
  test('a changed runtimeExecutable lapses an allowance; a port or a reorder does not', () => {
    const home = mk(), t = team(home, 'prev');
    const a = { name: 'a', runtimeExecutable: 'node', runtimeArgs: ['x.mjs'], port: 1 }, b = { name: 'b', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'] };
    launch(t, [a, b]);
    approveFolderByConnector(home, t.dir, resolveFolder(home, t.dir).binding);
    assert.equal(ok(home, t), true);
    launch(t, [{ ...b, name: 'renamed', url: 'http://x' }, { ...a, port: 2 }]);
    assert.equal(ok(home, t), true, 'reorder, rename, url and port');
    launch(t, [b, { ...a, runtimeExecutable: 'powershell' }]);
    assert.equal(ok(home, t), false, 'runtimeExecutable changed');
    launch(t, [b, a]); assert.equal(ok(home, t), true, 'back again');
    launch(t, [b, a, { name: 'new', runtimeExecutable: 'node' }]);
    assert.equal(ok(home, t), false, 'a new command');
  });
  test('a folder with a launch.json is not allowed by the pass (it waits for a click)', () => {
    const home = mk(), t = team(home, 'prev2'); team(home, 'clean2');
    launch(t, [{ name: 'a', runtimeExecutable: 'node' }]);
    assert.deepEqual(allowRegistered(home).map((d) => d.agent), ['clean2']);
    assert.equal(ok(home, t), false);
  });
  test('past 2000 files under .claude the folder counts as holding extras', () => {
    const home = mk(), t = team(home, 'many');
    mkdirSync(join(t.dir, '.claude', 'd'), { recursive: true });
    for (let i = 0; i < 2001; i++) writeFileSync(join(t.dir, '.claude', 'd', `f${i}`), '');
    assert.equal(guardHasExtras(t.dir), true);
  });
});

describe('a hash-less allowance is stamped only for the folder it was made for', () => {
  test('a folder replaced in place (its identity differs from the one bound) is withdrawn, not stamped', () => {
    const home = mk(), t = team(home, 'swapped');
    const reg = join(home, 'registry.json'), r = JSON.parse(readFileSync(reg, 'utf8'));
    const e = Object.values(r.folders ?? r.hubs ?? r).find((v) => v && v.agent === 'swapped') ?? null;
    assert.ok(e, 'the binding is in registry.json');
    e.identity = 'not-this-folder';
    writeFileSync(reg, JSON.stringify(r));
    const file = join(home, 'approvals.json');
    writeFileSync(file, JSON.stringify({ folders: { [pathKey(t.dir)]: { agent: 'swapped', hub_id: 'hub-reg', identity: 'not-this-folder', approved_at: 1 } }, pickups: {}, grandfathered_at: 1 }));
    allowRegistered(home);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).folders[pathKey(t.dir)], undefined);
  });
});
