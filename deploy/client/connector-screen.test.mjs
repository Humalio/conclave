// The connector screen (docs/connector.md, "The connector's screen"): a status line, a Needs you card with Deny and Allow (never
// "Allow all"), what was denied kept for ten minutes, the team cards, one settings card; hub text escaped, never underlined. Deny: a fixed line to the chat, a Denied row that can still be allowed, a declined pickup. Temporary homes only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { pendingList, requestFolder, requestPickup, approveFolder, approvePickup, denyFolder, denyPickup, folderDenied, pickupDenied, folderApproved, pickupApproved, unreportedDenials, markDenialsReported, pruneDenied, DENY_MS, allowWithPickup, allowanceChanged, unauditedPickupAllowed, markPickupAudited, revokeFolder } from './connector/approvals.mjs';
import { bindFolder, resolveFolder } from './connector/registry.mjs';
import { wakeEnabled } from './connector/wake.mjs';
import { startBroker, askBroker } from './connector/broker.mjs';
import { line as reasonLine, REASONS } from './connector/reasons.mjs';
import { startScreen, createConsoleOpener, ago, teamCounts, needsHtml, statusHtml, settingsHtml } from './connector/screen.mjs';
import { commandsOn } from './connector/workaccess.mjs';
import { validateOrder } from './connector/orders.mjs';
import { canonicalFolder, folderIdentity, pathKey } from './connector/paths.mjs';
import { writeMarker } from './connector/isolation.mjs';
import { addDestination, resolveJobDecisionGrant, sourceAccess } from './connector/destinations.mjs';

process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-')); // the Codex user config the connector writes trust to
const tmp = [];
const clickAllow = (home, c, b) => { requestFolder(home, c, b); approveFolder(home, pathKey(c)); }; // what the Allow click on the screen does
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-scr-')); tmp.push(d); return d; };
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const pki = testCa('Screen CA');
const keys = (home, hubId = 'hub-scr', origin = 'https://127.0.0.1:9') => { const k = putHub(home, { hubId, origin, caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforSCREENtests0001' }); putAgentKey(home, k, 'dev-1', 'ah_ses_FAKEsessionKEYforSCREEN00001'); return k; };
const folderOf = (home, name = 'agent') => { const f = join(home, name); mkdirSync(f, { recursive: true }); return canonicalFolder(f); };
const bind = (c, over = {}) => ({ agent: 'dev-1', hub_id: 'hub-scr', identity: folderIdentity(c), ...over });
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

test('opening the connector hands the one-time loopback link only to its local browser', async () => {
  const home = mk();
  let url;
  const opener = createConsoleOpener(home, { launch: async (target) => { url = target; return true; } });
  try {
    assert.deepEqual(await opener.open(), { ok: true });
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 303);
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 403);
  } finally { opener.close(); }
  const noDesktop = createConsoleOpener(home, { launch: async () => false });
  assert.equal((await noDesktop.open()).ok, false);
  noDesktop.close();
  const order = { id: 'pca_console', kind: 'check', payload: { operation: 'open_console', expires_at: String(Date.now() + 60_000) } };
  assert.deepEqual(validateOrder(order), { ok: true, order });
  assert.equal(validateOrder({ ...order, payload: { ...order.payload, url: 'http://example.test' } }).ok, false);
});

describe('what a request records', () => {
  test('program, time and the registered settings hash are stored, and a changed folder is flagged', () => {
    const home = mk(), c = folderOf(home);
    writeFileSync(join(c, 'CLAUDE.md'), 'a');
    requestFolder(home, c, bind(c, { config_sha256: 'a'.repeat(64) }));
    const [f] = pendingList(home).folders;
    assert.equal(f.program, 'claude'); assert.ok(Math.abs(Date.now() - f.at) < 5000); assert.equal(f.agent, 'dev-1'); assert.equal(f.folder, c);
    assert.equal(f.config_changed, true, 'the hash on disk now is not the registered one');
    const home2 = mk(), c2 = folderOf(home2);
    requestFolder(home2, c2, bind(c2, { provider: 'codex' }));
    assert.deepEqual(pendingList(home2).folders.map((x) => [x.program, x.config_changed]), [['codex', false]], 'no recorded hash is not a warning');
    const home3 = mk(), c3 = folderOf(home3);
    requestFolder(home3, c3, bind(c3, { config_sha256: 'held' }));
    assert.equal(pendingList(home3).folders[0].config_changed, true, 'held settings are flagged');
  });
  test('the first time of a request is kept when it asks again', () => {
    const home = mk(), c = folderOf(home);
    requestFolder(home, c, bind(c));
    const at = pendingList(home).folders[0].at;
    requestFolder(home, c, bind(c));
    assert.equal(pendingList(home).folders[0].at, at);
  });
  test('"ago" is a short plain phrase', () => {
    const now = 1_000_000_000;
    assert.equal(ago(now - 5_000, now), 'just now'); assert.equal(ago(now - 180_000, now), '3 min ago');
    assert.equal(ago(now - 2 * 3600_000, now), '2 h ago'); assert.equal(ago(now - 90_000_000, now), '1 d ago'); assert.equal(ago(0, now), '');
  });
});

describe('Deny', () => {
  test('a denied folder leaves the waiting list, is remembered for ten minutes, and can still be allowed', () => {
    const home = mk(), c = folderOf(home);
    requestFolder(home, c, bind(c));
    const key = pendingList(home).folders[0].key;
    assert.equal(denyFolder(home, key), true);
    const p = pendingList(home);
    assert.equal(p.folders.length, 0); assert.equal(p.denied.length, 1);
    assert.deepEqual([p.denied[0].kind, p.denied[0].agent, p.denied[0].program], ['folder', 'dev-1', 'claude']);
    assert.equal(folderDenied(home, c), true);
    assert.equal(folderDenied(home, c, Date.now() + DENY_MS + 1000), false, 'forgotten after ten minutes');
    assert.equal(pendingList(home, Date.now() + DENY_MS + 1000).denied.length, 0);
    assert.equal(folderApproved(home, c, bind(c)), false, 'a deny allows nothing');
    assert.equal(denyFolder(home, key), false, 'not waiting any more');
    assert.equal(approveFolder(home, key), true, 'allowed from the Denied row');
    assert.equal(folderApproved(home, c, bind(c)), true);
    assert.equal(folderDenied(home, c), false);
    assert.equal(pendingList(home).denied.length, 0);
  });
  test('a denied pickup is not made, is told as declined, and can still be allowed', () => {
    const home = mk();
    requestPickup(home, 'hub-scr@ca', 'obr_1', 'session keys for the Atlas team');
    const key = pendingList(home).pickups[0].key;
    assert.equal(denyPickup(home, key), true);
    assert.equal(pickupDenied(home, 'hub-scr@ca', 'obr_1'), true);
    assert.equal(pickupApproved(home, 'hub-scr@ca', 'obr_1'), false);
    assert.deepEqual(pendingList(home).denied.map((d) => [d.kind, d.what]), [['pickup', 'session keys for the Atlas team']]);
    assert.equal(approvePickup(home, key), true);
    assert.equal(pickupApproved(home, 'hub-scr@ca', 'obr_1'), true);
  });
  test('each denial is reported to the hub once, and kept until the hub takes it', () => {
    const home = mk(), c = folderOf(home);
    requestFolder(home, c, bind(c)); requestPickup(home, 'hub-scr@ca', 'obr_2', 'keys');
    denyFolder(home, pendingList(home).folders[0].key); denyPickup(home, pendingList(home).pickups[0].key);
    const todo = unreportedDenials(home);
    assert.deepEqual(todo.map((d) => d.kind).sort(), ['folder', 'pickup']);
    const folder = todo.find(d => d.kind === 'folder');
    assert.match(folder.receipt, /^[0-9a-f]{64}$/);
    assert.deepEqual(folder, { id: folder.id, receipt: folder.receipt, kind: 'folder', agent: 'dev-1', hub_id: 'hub-scr' });
    markDenialsReported(home, [{ ...todo[0], receipt: 'different denial' }]);
    assert.deepEqual(unreportedDenials(home), todo);
    markDenialsReported(home, [todo[0]]);
    assert.equal(unreportedDenials(home).length, 1);
    markDenialsReported(home, todo);
    assert.equal(unreportedDenials(home).length, 0);
    pruneDenied(home, Date.now() + DENY_MS + 1000);
    assert.equal(pendingList(home, Date.now() - 1).denied.length, 0);
  });
  test('the chat gets the fixed line, and a denied folder is not put back on the screen while the deny lasts', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home);
    bindFolder(home, c, { hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: 'dev-1' });
    const b = await startBroker({ home, deps: { renewMs: 3_600_000 } });
    try {
      const ask = () => askBroker(home, { op: 'turn', folder: c, pid: process.pid }, { address: b.address });
      const first = await ask();
      assert.deepEqual([first.ok, first.reason], [false, 'needs_click']);
      assert.equal(pendingList(home).folders.length, 1);
      denyFolder(home, pendingList(home).folders[0].key);
      const again = await ask();
      assert.deepEqual([again.ok, again.reason], [false, 'denied']);
      assert.equal(pendingList(home).folders.length, 0, 'not asked about again');
      assert.equal(pendingList(home).denied.length, 1);
    } finally { await b.close(); }
    assert.equal(reasonLine('denied'), 'This chat was not allowed on this PC. If you opened it, ask the PC user to allow it on the connector screen.');
    assert.ok(REASONS.denied && !/\bRun:/.test(reasonLine('denied')));
    assert.match(reasonLine('needs_click'), /Run: conclave setup/);
  });
  test('a folder that was allowed and then changed says so, and is allowed again on the screen', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home);
    bindFolder(home, c, { hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: 'dev-1' });
    const b = resolveFolder(home, c).binding;
    assert.equal(allowanceChanged(home, c, b), false, 'never allowed is not changed');
    clickAllow(home, c, b);
    assert.equal(allowanceChanged(home, c, b), false);
    mkdirSync(join(c, '.claude'), { recursive: true });
    writeFileSync(join(c, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(*)'] } }));
    assert.equal(folderApproved(home, c, b), false);
    assert.equal(allowanceChanged(home, c, b), true);
    const br = await startBroker({ home, deps: { renewMs: 3_600_000 } });
    try {
      const r = await askBroker(home, { op: 'turn', folder: c, pid: process.pid }, { address: br.address });
      assert.deepEqual([r.ok, r.reason], [false, 'allowance_changed']);
    } finally { await br.close(); }
    assert.match(reasonLine('allowance_changed'), /allowed before/);
    assert.doesNotMatch(reasonLine('allowance_changed'), /conclave allow/, 'nothing an agent could run to approve itself');
    assert.doesNotMatch(reasonLine('allowance_changed'), /first Conclave chat/);
    clickAllow(home, c, b);
    assert.equal(folderApproved(home, c, b), true);
  });
  test('the registered settings of a folder travel with the request the broker records', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home);
    bindFolder(home, c, { hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: 'dev-1', provider: 'codex' });
    const b = await startBroker({ home, deps: { renewMs: 3_600_000 } });
    try {
      await askBroker(home, { op: 'turn', folder: c, pid: process.pid }, { address: b.address });
      const [f] = pendingList(home).folders;
      assert.equal(f.program, 'codex');
      assert.equal(resolveFolder(home, c).binding.config_sha256.length > 8, true);
      assert.equal(f.config_changed, false);
    } finally { await b.close(); }
  });
});

describe('the screen', () => {
  async function open(home, o = {}) {
    const s = await startScreen(home, { win: false, io: { reveal() {} }, ...o });
    const first = await fetch(s.url, { redirect: 'manual' });
    const cookie = first.headers.get('set-cookie').split(';')[0];
    const base = `http://127.0.0.1:${s.port}`;
    const get = async () => (await fetch(base + '/', { headers: { cookie } })).text();
    const post = (path, body, h = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie, origin: base, 'content-type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(body) });
    return { s, get, post, base, cookie };
  }
  test('the approved folder screen changes job decisions only for the selected hub', async () => {
    const home = mk();
    const primary = keys(home), secondary = keys(home, 'other-hub', 'https://127.0.0.1:10');
    const path = folderOf(home, 'job-destination');
    const { destination } = addDestination(home, path, 'Job workspace', { hubKey: primary, sourceRead: true });
    const original = sourceAccess(destination, primary);
    const { s, get, post } = await open(home);
    try {
      assert.match(await get(), /Let jobs decide within PC permissions/);
      assert.equal(resolveJobDecisionGrant(home, primary, destination.id), null);
      assert.equal((await post('/destination-add', { destination: destination.id, hub: primary, source_read: 'on', agent_decisions: 'on' })).status, 303);
      assert.ok(resolveJobDecisionGrant(home, primary, destination.id));
      assert.equal(resolveJobDecisionGrant(home, secondary, destination.id), null);
      assert.match(await get(), /name="agent_decisions" checked/);
      assert.equal((await post('/destination-add', { destination: destination.id, hub: primary, source_read: 'on' })).status, 303);
      assert.equal(resolveJobDecisionGrant(home, primary, destination.id), null);
      assert.deepEqual(sourceAccess(addDestination(home, path, 'Job workspace', { hubKey: primary, sourceRead: true }).destination, primary), original);
    } finally { s.close(); await s.closed; }
  });
  test('top to bottom: the status line, the teams, the settings with Disconnect last; nothing to allow means no Needs you card', async () => {
    const home = mk();
    keys(home);
    const { s, get } = await open(home, { io: { reveal() {}, running: () => true, pcName: 'Studio PC' } });
    try {
      const page = await get();
      const at = (re) => page.search(re);
      assert.ok(at(/class="card status"/) > 0 && at(/class="card status"/) < at(/id="teams"/), 'status, then teams');
      assert.ok(at(/id="teams"/) < at(/id="settings"/), 'teams, then settings');
      assert.match(page, /\d+\.\d+\.\d+/); assert.match(page, /closes after 1 h idle/); assert.match(page, /href="\/">Check now</);
      assert.doesNotMatch(page, /Needs you/, 'only when something waits');
      assert.match(page, /<h2>Teams<\/h2><p class="muted">Names and notes come from your hub\.<\/p>/);
      const rows = [...page.matchAll(/<div class="t">([^<]*)<\/div>/g)].map((m) => m[1]);
      assert.deepEqual(rows, ['Wake agents for new work', 'Update by itself', 'Check machines on this network', "Share this PC's hardware", 'Report token usage', 'Approved folders', 'Account profiles', 'Coding apps', 'Keys protected', 'Hubs', 'Disconnect this PC']);
      assert.doesNotMatch(page, /Allow all/i);
    } finally { s.close(); await s.closed; }
  });
  test('the status line: all good with the PC name, else what is wrong in one sentence and the one action that fixes it', () => {
    const ok = statusHtml({ pcName: 'Studio PC', connected: 3, hubState: [{ origin: 'https://hub.example', reachable: true }], idleMs: 3_600_000 });
    assert.match(ok, /All good on Studio PC/); assert.match(ok, /3 agents connected to your hub · connector \d+\.\d+\.\d+/); assert.match(ok, /href="\/">Check now/);
    const down = statusHtml({ running: false });
    assert.match(down, /The connector is not running on this PC/); assert.match(down, /conclave start/); assert.doesNotMatch(down, /All good/);
    const refused = statusHtml({ hubState: [{ origin: 'https://hub.example', reachable: false, hub: 'key_refused' }] });
    assert.match(refused, /no longer accepts this PC's key/); assert.match(refused, /href="\/\?pair">Pair again/);
    assert.match(statusHtml({ hubState: [{ origin: 'https://hub.example', reachable: false, hub: 'unreachable' }] }), /did not answer/);
    assert.match(statusHtml({ needs: 2 }), /2 chats wait for your Allow[\s\S]*href="#needs"/);
    assert.match(statusHtml({ look: 1 }), /One agent needs a look[\s\S]*href="#teams"/);
  });
  test('Keys protected says the level the PC is at: Standard, and Hardened once the marker is written; the key store is only in its details', () => {
    const home = mk();
    const row = (h) => /Keys protected<\/div><div class="muted">([^<]*)</.exec(h)[1];
    assert.match(row(settingsHtml(home)), /^Standard/);
    writeMarker(home, { address: 'pipe-or-socket', view: 'view', vault: null });
    assert.match(row(settingsHtml(home)), /^Hardened/);
    assert.doesNotMatch(row(settingsHtml(home)), /dpapi|DPAPI/);
  });
  test('Needs you: each row has the full path, the program, how long ago, Deny and Allow; there is no Allow all', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home, 'a-rather-long-folder-name');
    requestFolder(home, c, bind(c, { provider: 'codex' }));
    requestPickup(home, 'hub-scr@ca', 'obr_5', 'session keys for the Atlas team');
    const { s, get, post } = await open(home);
    try {
      const page = await get();
      assert.match(page, /Needs you · 2/);
      assert.ok(page.includes(esc(c)), 'full path on the row');
      assert.match(page, /class="chip ">codex</); assert.match(page, /asked just now/);
      assert.equal((page.match(/action="\/deny-folder"/g) ?? []).length, 1); assert.equal((page.match(/action="\/allow-folder"/g) ?? []).length, 1);
      assert.equal((page.match(/action="\/deny-pickup"/g) ?? []).length, 1); assert.equal((page.match(/action="\/allow-pickup"/g) ?? []).length, 1);
      assert.match(page, /Allow only chats you opened yourself/);
      assert.doesNotMatch(page, /Allow all/i);
      assert.doesNotMatch(page, /action="\/allow-all|action="\/allow-pickups|Allow [0-9]+ /);
      // Deny a folder: it moves to Denied and can still be allowed.
      assert.equal((await post('/deny-folder', { key: pendingList(home).folders[0].key })).status, 303);
      let after = await get();
      assert.match(after, /Denied · 1/); assert.match(after, /denied just now/); assert.match(after, /Needs you · 1/);
      assert.equal((after.match(/action="\/deny-folder"/g) ?? []).length, 0, 'a denied row has no Deny');
      assert.equal((after.match(/action="\/allow-folder"/g) ?? []).length, 1, 'but can still be allowed');
      assert.equal((await post('/deny-pickup', { key: pendingList(home).pickups[0].key })).status, 303);
      after = await get();
      assert.doesNotMatch(after, /Needs you/); assert.match(after, /Denied · 2/);
      assert.equal(unreportedDenials(home).length, 2);
      assert.equal((await post('/allow-folder', { key: pendingList(home).denied.find((d) => d.kind === 'folder').key })).status, 303);
      assert.equal(folderApproved(home, c, bind(c)), true);
    } finally { s.close(); await s.closed; }
  });
  test('Wake: on by default, also for an agent registered by hand; the switch asks first to turn off, and asks for "all" typed to turn on for every agent; Choose agents has one switch each', async () => {
    const home = mk();
    keys(home);
    const f = join(home, 'work', 'hand'); mkdirSync(f, { recursive: true });
    bindFolder(home, f, { hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: 'hand' });   // registered by hand: on by default
    const { s, get, post } = await open(home);
    try {
      let page = await get();
      assert.match(page, /Waking is on for every agent on this PC, however it was added/);
      assert.doesNotMatch(page, /registered by hand/i);
      assert.match(page, /Choose agents/); assert.match(page, /hand<\/span><\/b> <span class="muted">· wakes for new work/);
      assert.equal(wakeEnabled(home, 'hand'), true);
      assert.match(page, /<form method="post" action="\/setting" data-ask="Stop waking every agent[^"]*"><input type="hidden" name="name" value="wake"><input type="hidden" name="on" value="0"><button class="switch" role="switch" aria-checked="true"/, 'turning off asks first');
      assert.equal((await post('/setting', { name: 'wake', on: '0' })).status, 303);
      assert.equal(wakeEnabled(home, 'hand'), false, 'pausing needs no typed word');
      page = await get();
      assert.match(page, /<form method="post" action="\/setting" data-ask="[^"]+" data-type="all"><input type="hidden" name="name" value="wake"><input type="hidden" name="on" value="1"><input type="hidden" name="confirm" value=""><button class="switch" role="switch" aria-checked="false"/);
      assert.match(page, /hand<\/span><\/b> <span class="muted">· turned off by you/);
      assert.equal((await post('/setting', { name: 'wake', on: '1' })).status, 303);
      assert.equal(wakeEnabled(home, 'hand'), false, 'no typed word: nothing turned on');
      await post('/setting', { name: 'wake', on: '1', confirm: 'yes' });
      assert.equal(wakeEnabled(home, 'hand'), false, 'a wrong word: nothing turned on');
      await post('/setting', { name: 'wake', on: '1', confirm: ' All ' });
      assert.equal(wakeEnabled(home, 'hand'), true);
    } finally { s.close(); await s.closed; }
  });
  test('a folder whose settings changed shows a warning on its row', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home);
    writeFileSync(join(c, 'CLAUDE.md'), 'now');
    requestFolder(home, c, bind(c, { config_sha256: 'b'.repeat(64) }));
    const { s, get } = await open(home);
    try { assert.match(await get(), /settings of this folder changed since it was registered/); } finally { s.close(); await s.closed; }
  });
  test('with more than one hub, each row names its hub; with one it does not', () => {
    const p = { folders: [{ key: 'k', folder: '/x/y', agent: 'dev-1', hub_id: 'h1', program: 'claude', at: Date.now(), config_changed: false }], pickups: [], denied: [] };
    assert.doesNotMatch(needsHtml(p, new Map([['h1', 'https://one.example']])), /one\.example/);
    const two = needsHtml(p, new Map([['h1', 'https://one.example'], ['h2', 'https://two.example']]));
    assert.match(two, /one\.example/); assert.doesNotMatch(two, /two\.example/);
  });
  test('text from the hub is escaped, in a plain marker with no tooltip and no underline', () => {
    const evil = '<img src=x onerror=alert(1)>"\'';
    const html = needsHtml({ folders: [{ key: 'k', folder: '/x', agent: evil, hub_id: 'h', program: 'claude', at: Date.now(), config_changed: false }], pickups: [{ key: 'p', hub_key: 'h', request: 'r', what: evil, at: Date.now() }], denied: [] }, new Map());
    assert.ok(!html.includes('<img'), 'nothing from the hub is markup');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.match(html, /<span class="hub">/);
    assert.doesNotMatch(html, /Text from the hub|title=/);
  });
  test('the counts of a team are ready, waiting and error; agents the hub removed, retired or does not know are not counted', () => {
    assert.deepEqual(teamCounts([{ state: 'connected' }, { state: 'connected' }, { state: 'ready_to_open' }, { state: 'waiting_for_approval' }, { state: 'failed' }]), { ready: 2, waiting: 2, error: 1 });
    assert.deepEqual(teamCounts([{ state: 'connected' }, { state: 'retired' }, { state: 'removed' }, { state: 'unknown' }, { state: 'not_checked' }]), { ready: 1, waiting: 0, error: 0 });
    assert.deepEqual(teamCounts([]), { ready: 0, waiting: 0, error: 0 });
  });
  test('team cards start collapsed; chips have 3 px corners; nothing is underlined; light and dark', async () => {
    const home = mk();
    keys(home); keys(home, 'hub-two', 'https://127.0.0.2:9');
    const { s, get } = await open(home);
    try {
      const page = await get();
      assert.equal((page.match(/<details class="tcard[^"]*" data-box="team:/g) ?? []).length, 2);
      assert.doesNotMatch(page, /<details class="tcard[^"]*" data-box="[^"]*" open>/, 'every card starts collapsed');
      assert.match(page, /\.chip\{[^}]*border-radius:3px/);
      assert.doesNotMatch(page, /underline/, 'no text is underlined, and no style marks hub text');
      assert.doesNotMatch(page, /\.hub\{/);
      assert.match(page, /prefers-color-scheme:dark/);
      assert.doesNotMatch(page, /border-left/, 'no left accents');
      assert.doesNotMatch(page, /https?:\/\/(?!127\.0\.0\.[12]|git-scm|hub\.example)[^"' <)]*\.(?:js|css|png|woff2?)/, 'no external assets');
    } finally { s.close(); await s.closed; }
  });
  test('the checks stay: wrong host, no cookie, a wrong origin and a reused link allow and deny nothing; the CSP is kept', async () => {
    const home = mk();
    keys(home);
    const c = folderOf(home);
    requestFolder(home, c, bind(c));
    const { s, post, base, cookie } = await open(home);
    try {
      const key = pendingList(home).folders[0].key;
      assert.equal((await post('/deny-folder', { key }, { origin: 'http://evil.example' })).status, 403);
      assert.equal((await fetch(base + '/deny-folder', { method: 'POST', headers: { origin: base, 'content-type': 'application/x-www-form-urlencoded' }, body: `key=${encodeURIComponent(key)}` })).status, 403, 'no cookie');
      assert.equal(await new Promise((ok) => http.get(base + '/', { headers: { cookie, host: 'evil.example' } }, (r) => { r.resume(); ok(r.statusCode); })), 421, 'a wrong host');
      assert.equal(pendingList(home).folders.length, 1, 'nothing changed');
      assert.equal((await fetch(s.url, { redirect: 'manual' })).status, 403, 'the one-time link is spent');
      const r = await fetch(base + '/', { headers: { cookie } });
      assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
      assert.match(r.headers.get('content-security-policy'), /connect-src 'self';/, 'the in-place refresh may fetch this screen only');
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
    } finally { s.close(); await s.closed; }
  });
  test('it still closes after the idle time', async () => {
    const home = mk();
    keys(home);
    const s = await startScreen(home, { win: false, idleMs: 50 });
    await s.closed;
    assert.ok(true);
  });
});

test('team command approval is local, scoped to the roster, and does not carry to a changed binding', async () => {
  const home = mk();
  keys(home);
  const bindTeamMember = (name, team, provider = 'claude') => bindFolder(home, folderOf(home, name), {
    hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: name, agentId: name, provider, team: { id: team, name: team },
  });
  const a = bindTeamMember('one', 'fixture-team'), b = bindTeamMember('two', 'fixture-team');
  const other = bindTeamMember('outside', 'other-team');
  const codex = bindTeamMember('codex', 'fixture-team', 'codex');
  const screen = await startScreen(home, { io: { readAgentRows: async () => ({ agents: [], git: {} }) } });
  try {
    const origin = `http://127.0.0.1:${screen.port}`;
    const cookie = (await fetch(screen.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const page = async () => (await fetch(origin, { headers: { cookie } })).text();
    const roster = async () => /action="\/team-commands"[^>]+><input type="hidden" name="team" value="[^"]+fixture-team[^"]+"><input type="hidden" name="roster" value="([a-f0-9]+)"/.exec(await page())?.[1];
    const key = JSON.stringify([a.hub_id, a.ca_sha256, a.team]);
    const submit = (revision, on, confirm, standing = '0') => fetch(origin + '/team-commands', { method: 'POST', redirect: 'manual',
      headers: { cookie, origin }, body: new URLSearchParams({ team: key, roster: revision, on, confirm, standing }) });
    const first = await roster();
    assert.ok(first);
    await submit(first, '1', '');
    assert.equal(commandsOn(home, a), false);
    const newcomer = bindTeamMember('three', 'fixture-team');
    await submit(first, '1', 'commands');
    assert.equal(commandsOn(home, a), false);
    const next = await roster();
    assert.ok(next && next !== first);
    await submit(next, '1', 'commands');
    assert.equal(commandsOn(home, a), true);
    assert.equal(commandsOn(home, b), true);
    assert.equal(commandsOn(home, newcomer), true);
    assert.equal(commandsOn(home, other), false);
    assert.equal(commandsOn(home, codex), false);
    assert.equal(commandsOn(home, { ...a, team: 'another-team' }), false);
    await submit(next, '0', '');
    assert.equal(commandsOn(home, a), false);
    await submit(next, '1', 'commands', '1');
    const future = bindTeamMember('future', 'fixture-team');
    assert.equal(commandsOn(home, future), false);
    assert.equal(commandsOn(home, future, future.team), true);
    assert.equal(commandsOn(home, future, 'other-team'), false);
    assert.equal(commandsOn(home, { ...future, ca_sha256: 'b'.repeat(64) }, future.team), false);
    assert.equal(commandsOn(home, { ...future, identity: 'other-dir' }, future.team), false);
    assert.equal(commandsOn(home, a, a.team), false, 'an explicit local denial still applies');
    await submit(await roster(), '0', '', '1');
    assert.equal(commandsOn(home, future, future.team), false);
  } finally { screen.close(); await screen.closed; }
});

describe('refresh and the browser', () => {
  test('a slow opened page stays alive, and only waiting rows refresh without extending idle time', async () => {
    const home = mk();
    keys(home);
    const idleMs = 400;
    let first = true;
    const s = await startScreen(home, { win: false, idleMs, io: {
      async readAgentRows() {
        if (first) {
          first = false;
          await new Promise(resolve => setTimeout(resolve, idleMs + 100));
        }
        return { agents: [], git: {} };
      },
    } });
    try {
      const cookie = (await fetch(s.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
      const base = `http://127.0.0.1:${s.port}`;
      const get = async (p = '/') => (await fetch(base + p, { headers: { cookie } })).text();
      assert.doesNotMatch(await get(), /data-refresh="/, 'nothing waits');
      const c = folderOf(home);
      requestFolder(home, c, bind(c));
      const page = await get();
      const script = /<script data-screen data-refresh="5">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? '';
      assert.match(script, /^\(function screenClient[\s\S]*d\.activeElement[\s\S]*i\.value !== i\.defaultValue/, 'it skips while someone is typing');
      assert.match(script, /w\.fetch\('\/\?r=1', \{ credentials: 'same-origin'/, 'it fetches in place, with the cookie, no token in the address');
      assert.doesNotMatch(script, /location\.replace\('\/\?r=1'\)\s*;?\s*\}\s*,\s*\d+\)/, 'no timed reload any more');
      assert.match(page, /\(window,document,5\)<\/script>/);
      denyFolder(home, pendingList(home).folders[0].key);
      assert.doesNotMatch(await get(), /data-refresh="/, 'a denied row does not need a reload');
      requestFolder(home, folderOf(home, 'b'), bind(c));
      const end = Date.now() + 1500;
      while (Date.now() < end) { await get('/?r=1').catch(() => {}); await new Promise((r) => setTimeout(r, 100)); }
      await s.closed; // reloads alone did not keep it open
    } finally { s.close(); }
  });
  test('without a browser program the link is for the user to open, and nothing throws', async () => {
    const { openBrowser } = await import('./connector/screen.mjs');
    const was = process.env.PATH;
    process.env.PATH = '';
    try { assert.equal(openBrowser('http://127.0.0.1:1/', false), process.platform === 'darwin'); } finally { process.env.PATH = was; }
    await new Promise((r) => setTimeout(r, 50));
  });
});

describe('folders allowed with a pickup', () => {
  const built = (home, name = 'built') => {
    keys(home);
    const c = folderOf(home, name);
    writeFileSync(join(c, 'CLAUDE.md'), 'role');
    bindFolder(home, c, { hubId: 'hub-scr', caSha256: caFingerprint(pki.caPem), agent: 'dev-1' });
    return c;
  };
  const binding = (home, c) => resolveFolder(home, c).binding;
  test('a folder built inside an allowed pickup is allowed for that agent and hub; a change, another agent or an unbound folder is not', () => {
    const home = mk(), c = built(home);
    assert.equal(folderApproved(home, c, binding(home, c)), false, 'nothing yet');
    assert.equal(allowWithPickup(home, c, { agent: 'dev-1', agent_id: 'agt_1', hub_id: 'hub-scr', ref: 'opk_1' }), true);
    assert.equal(folderApproved(home, c, binding(home, c)), true);
    assert.equal(folderApproved(home, c, { ...binding(home, c), agent: 'dev-2' }), false, 'another agent');
    assert.equal(folderApproved(home, c, { ...binding(home, c), hub_id: 'other' }), false, 'another hub');
    writeFileSync(join(c, 'CLAUDE.md'), 'changed after the build');
    assert.equal(folderApproved(home, c, binding(home, c)), true, 'instructions change after registration: still allowed (guard.mjs)');
    writeFileSync(join(c, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'node', args: ['x.js'] } } }));
    assert.equal(folderApproved(home, c, binding(home, c)), false, 'another MCP server in the folder waits for a click');
    assert.equal(revokeFolder(home, c), true);
    const other = folderOf(home, 'unbound');
    assert.equal(allowWithPickup(home, other, { agent: 'dev-1', agent_id: 'agt_1', hub_id: 'hub-scr', ref: 'opk_1' }), false, 'a folder the registry does not hold');
    assert.equal(allowWithPickup(home, c, { agent: 'dev-9', agent_id: 'agt_9', hub_id: 'hub-scr', ref: 'opk_1' }), false, 'bound to a different agent');
  });
  test('each is audited once on the hub, under its own name, with the pickup it came with', () => {
    const home = mk(), c = built(home);
    allowWithPickup(home, c, { agent: 'dev-1', agent_id: 'agt_1', hub_id: 'hub-scr', ref: 'opk_7' });
    const todo = unauditedPickupAllowed(home, 'hub-scr');
    assert.deepEqual(todo.map((t) => [t.agent_id, t.ref]), [['agt_1', 'opk_7']]);
    assert.deepEqual(unauditedPickupAllowed(home, 'another-hub'), []);
    markPickupAudited(home, todo.map((t) => t.key));
    assert.deepEqual(unauditedPickupAllowed(home, 'hub-scr'), []);
  });
  test('before the click, the pickup row lists each folder and says the click also allows the first chat there', () => {
    const home = mk();
    requestPickup(home, 'hub-scr@ca', 'obr_9', 'session keys for the Atlas team', [{ agent: 'coordinator', path: '/work/Atlas/coordinator' }, { agent: 'dev-1<b>', path: '/work/Atlas/dev-1' }]);
    const html = needsHtml(pendingList(home), new Map());
    assert.match(html, /Allowing this also allows the first chat in these folders/);
    assert.ok(html.includes('/work/Atlas/coordinator') && html.includes('/work/Atlas/dev-1'));
    assert.ok(html.includes('dev-1&lt;b&gt;') && !html.includes('dev-1<b>'), 'hub names escaped');
    requestPickup(home, 'hub-scr@ca', 'obr_10', 'keys');
    assert.doesNotMatch(needsHtml({ ...pendingList(home), pickups: pendingList(home).pickups.filter((k) => k.request === 'obr_10') }, new Map()), /first chat/);
  });
});
