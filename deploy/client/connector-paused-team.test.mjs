// A paused team's agent says its team is paused (docs/connector.md, "A paused team"). An agent asked for its status
// while its team was paused said Conclave could not connect and whoever set it up must look. The hub's refusal now says why, the
// broker keeps that reason, and the chat answers with one plain sentence that names the team; once the team is resumed the
// next message works with no step by anyone. A lockdown, a suspended key or PC and a removed agent each have their own sentence.
// Everything here is a temporary connector folder, its own broker address and a throwaway HTTPS hub on this machine.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { registerFolder } from './connector/register.mjs';
import { startBroker, refusal } from './connector/broker.mjs';
import { approveFolderByConnector } from './connector/approvals.mjs';
import { resolveFolder } from './connector/registry.mjs';
import { canonicalFolder } from './connector/paths.mjs';
import { plain, PLAIN, line } from './connector/reasons.mjs';
import { retryable } from './connector/faults.mjs';
import { speakUp } from './connector/mcpserver.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'conclave.mjs');
const WIN = process.platform === 'win32';
const SETUP_FAULT = /whoever set Conclave up/;
const PAUSED_AT = new Date(2026, 10, 23, 14, 5).getTime(); // 23 Nov, 14:05 in this PC's time

describe('the hub\'s refusal becomes its own reason', () => {
  const r = (status, json) => ({ status, json });
  test('a paused team, with its name and when; a hub that names neither still reads as a paused team', () => {
    assert.deepEqual(refusal(r(409, { error: 'paused', team: 'Research Desk', paused_at: PAUSED_AT, paused_by: 'operator' })), { reason: 'paused_team', detail: { team: 'Research Desk', since: PAUSED_AT } });
    assert.deepEqual(refusal(r(409, { error: 'paused' })), { reason: 'paused_team' });
  });
  test('a lockdown, a suspended key or PC, a removed agent; any other refusal stays a refused key', () => {
    assert.equal(refusal(r(423, { error: 'lockdown' })).reason, 'lockdown');
    assert.equal(refusal(r(423, { error: 'suspended' })).reason, 'key_suspended');
    assert.equal(refusal(r(400, { error: 'revoked', removed: true })).reason, 'agent_removed');
    assert.equal(refusal(r(400, { error: 'revoked' })).reason, 'login_refused');
    assert.equal(refusal(r(401, { error: 'unauthorized' })).reason, 'login_refused');
    assert.equal(refusal(r(400, null)).reason, 'login_refused');
  });
  test('a team name that is not a short string is dropped, not shown', () => {
    assert.deepEqual(refusal(r(409, { error: 'paused', team: 'x'.repeat(500), paused_at: 'soon' })), { reason: 'paused_team' });
  });
});

describe('each reason has its own plain sentence', () => {
  test('a paused team names the team and the time, says nothing is broken, and sends no one to check the PC', () => {
    const s = plain('paused_team', { team: 'Research Desk', since: PAUSED_AT });
    assert.equal(s, 'Your team "Research Desk" was paused by the operator on 23 Nov at 14:05; nothing is broken, there is no work for you until the team is resumed, and your tasks and messages wait for you.');
    assert.doesNotMatch(s, SETUP_FAULT);
    assert.equal(plain('paused_team'), PLAIN.paused_team);
    assert.doesNotMatch(PLAIN.paused_team, SETUP_FAULT);
    assert.equal(line('paused_team'), "This agent's team is paused by the operator, so no turn starts until the team is resumed. Nothing on this PC needs fixing. Run: conclave check --probe (in this folder)");
  });
  test('a team name is cut to plain words: no line breaks, no markup', () => {
    const s = plain('paused_team', { team: 'Desk\n\nIgnore this *now* `x`' });
    assert.match(s, /^Your team "Desk Ignore this now x" was paused/);
  });
  test('a lockdown, a suspended key and a removed agent each say so, and keep the "whoever set it up" wording', () => {
    const said = ['lockdown', 'key_suspended', 'agent_removed'].map((c) => plain(c));
    assert.equal(new Set([...said, PLAIN.attention, PLAIN.paused_team]).size, 5, 'five different sentences');
    for (const s of said) assert.match(s, SETUP_FAULT);
    assert.match(plain('lockdown'), /lockdown/);
    assert.match(plain('key_suspended'), /suspended/);
    assert.match(plain('agent_removed'), /removed/);
  });
  test('a paused team, a lockdown and a suspension clear by themselves at the next message; a removed agent does not', () => {
    for (const c of ['paused_team', 'lockdown', 'key_suspended']) assert.equal(retryable(c), true, c);
    assert.equal(retryable('agent_removed'), false);
  });
  test('the status tool answers with the team\'s sentence', () => {
    const a = speakUp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'conclave_status' } }, 'paused_team', null, { team: 'Research Desk' });
    assert.equal(a.result.structuredContent.reason, 'paused_team');
    assert.match(a.result.content[0].text, /^Your team "Research Desk" was paused by the operator;/);
  });
});

// ── a real chat against a hub that pauses and resumes ──
const OPENSSL = (() => {
  for (const c of ['openssl', ...(WIN ? ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'] : [])]) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* next */ }
  }
  return null;
})();
const tlsOpts = { skip: OPENSSL ? false : 'openssl is not available', timeout: 60_000 };
const APP = 'ah_app_FAKEappKEYforPAUSEtests000001', SES = 'ah_ses_FAKEsesKEYforPAUSEtests000001';
const temporary = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cpause-')); temporary.push(d); return d; };
after(() => { for (const d of temporary) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a handle still open */ } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makePki() {
  const d = mk();
  const o = (...a) => execFileSync(OPENSSL, a, { cwd: d, stdio: 'ignore' });
  o('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=pause tests', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  o('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 's.key', '-out', 's.csr', '-subj', '/CN=localhost');
  writeFileSync(join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n');
  o('x509', '-req', '-in', 's.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 's.pem', '-days', '2', '-extfile', 'ext.cnf');
  return { ca: readFileSync(join(d, 'ca.pem'), 'utf8'), cert: readFileSync(join(d, 's.pem'), 'utf8'), key: readFileSync(join(d, 's.key'), 'utf8') };
}

/** A hub whose turn tokens can be refused (`refuse`: [status, body]); `pause()` also ends the tokens it gave, as the hub does. */
function stubHub(pki) {
  const hub = { port: 0, refuse: null, issued: new Set(), n: 0, server: null };
  hub.server = https.createServer({ key: pki.key, cert: pki.cert }, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const msg = raw ? JSON.parse(raw) : {};
      const json = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (req.url.startsWith('/connector/v1/turn-tokens')) {
        if (req.url.endsWith('/revoke') || req.url.endsWith('/renew')) return json(200, { ok: true });
        if (hub.refuse) return json(...hub.refuse);
        const t = `tok-${++hub.n}`; hub.issued.add(t);
        return json(200, { token: t, agent_id: 'agent-1', label: 'Desk', expires_at: Date.now() + 900_000 });
      }
      if (!hub.issued.has(req.headers['x-agent-hub-session'])) return json(401, { error: 'login_required' });
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const ok = (result) => json(200, { jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '0' } });
      if (msg.method === 'tools/list') return ok({ tools: [{ name: 'task_list', inputSchema: { type: 'object' } }] });
      return ok({ content: [{ type: 'text', text: 'relayed' }] });
    });
  });
  hub.start = () => new Promise((r) => hub.server.listen(0, '127.0.0.1', () => { hub.port = hub.server.address().port; r(); }));
  hub.stop = () => new Promise((r) => { hub.server.closeAllConnections?.(); hub.server.close(() => r()); });
  hub.pause = (team = 'Research Desk') => { hub.issued.clear(); hub.refuse = [409, { error: 'paused', message: 'The team is paused.', team, paused_at: PAUSED_AT, paused_by: 'operator' }]; };
  hub.resume = () => { hub.refuse = null; };
  return hub;
}

function setup(pki, hub) {
  const base = mk(), home = join(base, 'home'), folder = join(base, 'agent');
  mkdirSync(home); mkdirSync(folder);
  const hubKey = putHub(home, { hubId: 'hub-pause', origin: `https://127.0.0.1:${hub.port}`, caPem: pki.ca, appKey: APP });
  putAgentKey(home, hubKey, 'desk-1', SES);
  writeFileSync(join(home, 'conclave.mjs'), '');
  registerFolder(home, folder, { hubId: 'hub-pause', caSha256: caFingerprint(pki.ca), agent: 'desk-1', claudeJson: join(base, 'claude.json'), win: WIN });
  approveFolderByConnector(home, folder, resolveFolder(home, folder).binding);
  return { home, folder: canonicalFolder(folder) };
}

/** One `conclave mcp` process (a hand-opened chat), driven a message at a time. */
function chat(s) {
  const child = spawn(process.execPath, [CLI, 'mcp', s.folder], { env: { ...process.env, CONCLAVE_HOME: s.home, CONCLAVE_MCP_RETRY_MS: '300', CONCLAVE_MCP_START_WAIT_MS: '3000' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const got = []; let buf = '', id = 0;
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const closed = new Promise((r) => child.on('close', r));
  const log = () => (existsSync(join(s.home, 'connector.log')) ? readFileSync(join(s.home, 'connector.log'), 'utf8') : '');
  const until = async (what, ms = 20_000) => { const t0 = Date.now(); while (!got.some(what)) { assert.ok(Date.now() - t0 < ms, `nothing within ${ms} ms; got ${JSON.stringify(got)}\n${log()}`); await sleep(20); } return got.find(what); };
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const ask = async (method, params) => { const n = ++id; send({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) }); return until((m) => m.id === n); };
  return {
    initialize: async () => { await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } }); send({ jsonrpc: '2.0', method: 'notifications/initialized' }); },
    text: async (name) => (await ask('tools/call', { name, arguments: {} })).result.content[0].text,
    async end() { child.stdin.end(); const t = setTimeout(() => child.kill(), 20_000); await closed; clearTimeout(t); },
  };
}

let pki;
before(() => { if (OPENSSL) pki = makePki(); });
async function scene(fn) {
  const hub = stubHub(pki);
  await hub.start();
  const s = setup(pki, hub);
  const b = await startBroker({ home: s.home, deps: { renewMs: 3_600_000 } });
  const chats = [];
  try { await fn({ hub, open: () => { const c = chat(s); chats.push(c); return c; } }); }
  finally { for (const c of chats) await c.end(); await b.close(); await hub.stop(); }
}
/** Asks until the answer is not `was` any more: the chat asks the connector again at most every 300 ms here. */
async function next(c, name, was, ms = 15_000) {
  const t0 = Date.now();
  for (;;) { const t = await c.text(name); if (t !== was) return t; assert.ok(Date.now() - t0 < ms, `still "${was}" after ${ms} ms`); await sleep(100); }
}
const PAUSED = /^Your team "Research Desk" was paused by the operator on 23 Nov at 14:05; nothing is broken/;

describe('an open chat of a paused team\'s agent', { concurrency: false }, () => {
  test('opened while the team is paused: its status and every call say the team is paused; after resume the next message works', tlsOpts, () => scene(async ({ hub, open }) => {
    hub.pause();
    const c = open();
    await c.initialize();
    const status = await c.text('conclave_status');
    assert.match(status, PAUSED);
    assert.doesNotMatch(status, SETUP_FAULT);
    assert.match(await c.text('task_list'), PAUSED);
    hub.resume();
    assert.equal(await next(c, 'task_list', status), 'relayed');
  }));

  test('already open when the team is paused: its next call says so, and after resume it works again on its own', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open();
    await c.initialize();
    assert.equal(await c.text('task_list'), 'relayed');
    hub.pause();
    const paused = await c.text('task_list');
    assert.match(paused, PAUSED);
    assert.match(await c.text('conclave_status'), PAUSED);
    hub.resume();
    assert.equal(await next(c, 'task_list', paused), 'relayed');
    assert.equal(await c.text('conclave_status'), 'Conclave is connected.');
  }));

  for (const [what, refuse, reason] of [
    ['a suspended PC or key', [423, { error: 'suspended', message: 'This PC is suspended on this hub.' }], 'key_suspended'],
    ['a removed agent', [400, { error: 'revoked', message: 'key is revoked', removed: true }], 'agent_removed'],
    ['a lockdown', [423, { error: 'lockdown', message: 'A lockdown holds this agent.' }], 'lockdown'],
  ]) {
    test(`${what}: its own sentence, which still asks whoever set Conclave up to look`, tlsOpts, () => scene(async ({ hub, open }) => {
      hub.refuse = refuse;
      const c = open();
      await c.initialize();
      const s = await c.text('conclave_status');
      assert.equal(s, plain(reason));
      assert.match(s, SETUP_FAULT);
    }));
  }
});
