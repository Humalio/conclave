// A chat's start (docs/connector.md, "A chat's start"): `conclave mcp` answers `initialize` at once whatever the hub and the
// connector are doing, signs in beside that, gets there by itself after a hub restart, says one plain sentence while it
// cannot, and logs how long each part took. A client gives a server about 30 seconds to answer and then calls it dead.
// Everything here is a temporary connector folder, its own broker address and a throwaway HTTPS hub on this machine.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import net from 'node:net';
import { putHub, putAgentKey, caFingerprint } from './connector/keyfile.mjs';
import { registerFolder } from './connector/register.mjs';
import { startBroker } from './connector/broker.mjs';
import { approveFolderByConnector } from './connector/approvals.mjs';
import { resolveFolder } from './connector/registry.mjs';
import { canonicalFolder } from './connector/paths.mjs';
import { brokerAddress, brokerSecretPath } from './connector/brokerclient.mjs';
import { post, connect } from './connector/hubclient.mjs';
import { HUB_INSTRUCTIONS } from './connector/instructions.mjs';
import { plain } from './connector/reasons.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'conclave.mjs');
const WIN = process.platform === 'win32';
const OPENSSL = (() => {
  for (const c of ['openssl', ...(WIN ? ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'] : [])]) {
    try { execFileSync(c, ['version'], { stdio: 'ignore' }); return c; } catch { /* next */ }
  }
  return null;
})();
const tlsOpts = { skip: OPENSSL ? false : 'openssl is not available', timeout: 60_000 };

const APP = 'ah_app_FAKEappKEYforSTARTtests000001', SES = 'ah_ses_FAKEsesKEYforSTARTtests000001';
const temporary = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cstart-')); temporary.push(d); return d; };
after(() => { for (const d of temporary) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a handle still open */ } } });

function makePki() {
  const d = mk();
  const o = (...a) => execFileSync(OPENSSL, a, { cwd: d, stdio: 'ignore' });
  o('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=start tests', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  o('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 's.key', '-out', 's.csr', '-subj', '/CN=localhost');
  writeFileSync(join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n');
  o('x509', '-req', '-in', 's.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 's.pem', '-days', '2', '-extfile', 'ext.cnf');
  return { ca: readFileSync(join(d, 'ca.pem'), 'utf8'), cert: readFileSync(join(d, 's.pem'), 'utf8'), key: readFileSync(join(d, 's.key'), 'utf8') };
}

/**
 * A hub that can be stopped and started again on the same port. A restart forgets the turn tokens it gave. `hang` holds the
 * paths it names ('turn' or 'mcp') without an answer; `status` answers every request with that HTTP code; `noList` signs a
 * chat in and refuses its tool list; `cut` drops the connection after taking a tool call; `toolStatus` sends a failure
 * after recording the call, as a proxy might do after the hub took it.
 */
function stubHub(pki) {
  const sockets = new Set();
  const hub = { port: 0, hang: new Set(), status: null, initError: false, noList: false, cut: false, toolStatus: null,
    holdCall: null, failHeldCall: null, issued: new Set(), n: 0, seen: [], calls: [], server: null };
  const make = () => {
    const server = https.createServer({ key: pki.key, cert: pki.cert }, (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const msg = raw ? JSON.parse(raw) : {};
        const json = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
        const turn = req.url.startsWith('/connector/v1/turn-tokens');
        hub.seen.push(turn ? req.url : msg.method);
        if (hub.hang.has(turn ? 'turn' : 'mcp')) return;
        if (hub.status) return json(hub.status, { error: 'unavailable' });
        if (turn) {
          if (req.url.endsWith('/revoke') || req.url.endsWith('/renew')) return json(200, { ok: true });
          const t = `tok-${++hub.n}`; hub.issued.add(t);
          return json(200, { token: t, agent_id: 'agent-1', label: 'Stub', expires_at: Date.now() + 900_000 });
        }
        if (!hub.issued.has(req.headers['x-agent-hub-session'])) return json(401, { error: 'login_required' });
        if (msg.id === undefined) { res.writeHead(202); return res.end(); }
        const ok = (result) => json(200, { jsonrpc: '2.0', id: msg.id, result });
        if (msg.method === 'initialize') {
          if (hub.initError) return json(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Not ready' } });
          return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '0' } });
        }
        if (msg.method === 'tools/list') return hub.noList ? json(503, { error: 'unavailable' }) : ok({ tools: [{ name: 'session_whoami', inputSchema: { type: 'object' } }] });
        if (msg.method === 'tools/call') {
          hub.calls.push(msg.params.name);
          if (hub.holdCall === msg.params.name) { hub.failHeldCall = () => json(502, { error: 'unavailable' }); return; }
          if (hub.toolStatus) return json(hub.toolStatus, { error: 'unavailable' });
        }
        if (hub.cut) return req.socket.destroy();
        return ok({ content: [{ type: 'text', text: 'relayed' }] });
      });
    });
    server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
    return server;
  };
  hub.start = () => new Promise((r) => { hub.server = make(); hub.server.listen(hub.port, '127.0.0.1', () => { hub.port = hub.server.address().port; r(); }); });
  hub.stop = () => new Promise((r) => { if (!hub.server?.listening) return r(); for (const c of sockets) c.destroy(); hub.server.close(() => r()); });
  hub.restart = async (downMs = 0) => { await hub.stop(); hub.issued.clear(); if (downMs) await sleep(downMs); await hub.start(); };
  return hub;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(pki, hub) {
  const base = mk(), home = join(base, 'home'), folder = join(base, 'agent');
  mkdirSync(home); mkdirSync(folder);
  const hubKey = putHub(home, { hubId: 'hub-start', origin: `https://127.0.0.1:${hub.port}`, caPem: pki.ca, appKey: APP });
  putAgentKey(home, hubKey, 'dev-1', SES);
  writeFileSync(join(home, 'conclave.mjs'), '');
  registerFolder(home, folder, { hubId: 'hub-start', caSha256: caFingerprint(pki.ca), agent: 'dev-1', claudeJson: join(base, 'claude.json'), win: WIN });
  approveFolderByConnector(home, folder, resolveFolder(home, folder).binding);
  return { home, folder: canonicalFolder(folder) };
}

/** One `conclave mcp` process, driven a message at a time as a client does it. */
function chat(s, env = {}) {
  const started = Date.now();
  const child = spawn(process.execPath, [CLI, 'mcp', s.folder], { env: { ...process.env, CONCLAVE_HOME: s.home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const got = []; let buf = '', id = 0;
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { got.push({ ...JSON.parse(buf.slice(0, i)), at: Date.now() - started }); buf = buf.slice(i + 1); } });
  const closed = new Promise((r) => child.on('close', r));
  const until = async (what, ms = 20_000) => { const t0 = Date.now(); while (!got.some(what)) { assert.ok(Date.now() - t0 < ms, `no such message within ${ms} ms; got ${JSON.stringify(got)}\n${log()}`); await sleep(20); } return got.find(what); };
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const ask = async (method, params) => { const n = ++id; send({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) }); return until((m) => m.id === n); };
  const log = () => (existsSync(join(s.home, 'connector.log')) ? readFileSync(join(s.home, 'connector.log'), 'utf8') : '');
  return {
    got, log, until,
    initialize: async () => { const r = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } }); send({ jsonrpc: '2.0', method: 'notifications/initialized' }); return r; },
    tools: async () => (await ask('tools/list')).result.tools.map((t) => t.name),
    call: async (name, args = {}) => ask('tools/call', { name, arguments: args }),
    changed: (ms) => until((m) => m.method === 'notifications/tools/list_changed', ms),
    recovered: (ms) => until((m) => m.method === 'notifications/tools/list_changed' && got.filter((x) => x.method === m.method).length >= 2, ms),
    async end() { child.stdin.end(); const t = setTimeout(() => child.kill(), 20_000); await closed; clearTimeout(t); },
  };
}
// "At once": far inside the 30 seconds a client waits, with room for a slow test machine starting Node.
const AT_ONCE = 5_000;
const answeredAtOnce = (r) => {
  assert.equal(r.result.serverInfo.name, 'conclave');
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: true } });
  assert.ok(r.result.instructions.startsWith(HUB_INSTRUCTIONS));
  assert.ok(r.at < AT_ONCE, `initialize was answered after ${r.at} ms`);
};

let pki;
before(() => { if (OPENSSL) pki = makePki(); });

/** A hub, a connector folder and its broker; everything is closed afterwards, the chats first. */
async function scene(fn, { broker = true } = {}) {
  const hub = stubHub(pki);
  await hub.start();
  const s = setup(pki, hub);
  const b = broker ? await startBroker({ home: s.home, deps: { renewMs: 3_600_000 } }) : null;
  const chats = [];
  try { await fn({ hub, s, open: (env) => { const c = chat(s, env); chats.push(c); return c; } }); }
  finally { hub.hang.clear(); for (const c of chats) await c.end(); await b?.close(); await hub.stop(); }
}

describe('initialize is answered here and at once, whatever the hub or the connector are doing', { concurrency: false }, () => {
  test('a healthy hub: initialize, then the hub\'s tools, with no change notice; the log says how long each part took', tlsOpts, () => scene(async ({ open }) => {
    const c = open();
    answeredAtOnce(await c.initialize());
    assert.deepEqual(await c.tools(), ['session_whoami']);
    assert.equal((await c.call('session_whoami')).result.content[0].text, 'relayed');
    assert.equal(c.got.some((m) => m.method), false);
    assert.match(c.log(), /mcp initialize answered folder=.* after=\d+ms\n/);
    assert.match(c.log(), /mcp ok folder=.* process=\d+ms broker=\d+ms keys=\d+ms token=\d+ms hub=\d+ms after=\d+ms\n/);
    assert.ok(!c.log().includes(APP) && !c.log().includes(SES) && !c.log().includes('tok-'));
  }));

  for (const [name, hang] of [['takes the sign-in and says nothing', 'turn'], ['signs the chat in and then says nothing', 'mcp']]) {
    test(`a hub that ${name}: the chat starts, says one plain sentence, and gets its tools by itself when the hub answers again`, tlsOpts, () => scene(async ({ hub, open }) => {
      hub.hang.add(hang);
      const c = open({ CONCLAVE_MCP_START_WAIT_MS: '500' });
      answeredAtOnce(await c.initialize());
      assert.deepEqual(await c.tools(), ['conclave_status']);
      const status = (await c.call('conclave_status')).result;
      assert.deepEqual([status.isError, status.content[0].text], [true, 'Conclave is reconnecting; try again in a minute.']);
      hub.hang.clear();
      await c.changed(40_000); // nothing else is sent: the chat tries again by itself
      assert.deepEqual(await c.tools(), ['session_whoami']);
    }));
  }

  test('a connector that accepts and never answers: the chat starts and says one plain sentence', tlsOpts, () => scene(async ({ s, open }) => {
    mkdirSync(join(s.home, 'run'), { recursive: true });
    writeFileSync(brokerSecretPath(s.home), 'a'.repeat(64) + '\n');
    const held = [], stuck = net.createServer((sock) => { held.push(sock); sock.on('error', () => {}); });
    await new Promise((r) => stuck.listen(brokerAddress(s.home), r));
    try {
      const c = open({ CONCLAVE_MCP_START_WAIT_MS: '6000' });
      answeredAtOnce(await c.initialize());
      assert.equal((await c.call('task_list')).result.content[0].text, plain('connecting'));
      assert.match(c.log(), /mcp still waiting for the connector after 5 s folder=/);
    } finally { for (const sock of held) sock.destroy(); await new Promise((r) => stuck.close(r)); }
  }, { broker: false }));
});

describe('after a hub restart a chat works with no user action', { concurrency: false }, () => {
  test('the hub restarts while a chat is starting', tlsOpts, () => scene(async ({ hub, open }) => {
    hub.hang.add('mcp'); // the hub is up enough to sign the chat in, then goes down before it answers
    const c = open({ CONCLAVE_MCP_START_WAIT_MS: '300' });
    answeredAtOnce(await c.initialize());
    for (const t0 = Date.now(); !hub.seen.includes('initialize');) { assert.ok(Date.now() - t0 < 10_000); await sleep(20); }
    await hub.stop();
    assert.deepEqual(await c.tools(), ['conclave_status']);
    hub.hang.clear();
    await hub.restart(1500);
    await c.changed();
    assert.deepEqual(await c.tools(), ['session_whoami']);
    assert.equal((await c.call('session_whoami')).result.content[0].text, 'relayed');
    assert.match(c.log(), /mcp speaking-up hub_unreachable folder=[\s\S]*mcp ok folder=/);
  }));

  test('the hub is down when the chat starts and comes back: the tools arrive with no message from the client', tlsOpts, () => scene(async ({ hub, open }) => {
    await hub.stop();
    const c = open();
    answeredAtOnce(await c.initialize());
    assert.deepEqual(await c.tools(), ['conclave_status']);
    await sleep(1500);
    await hub.start();
    await c.changed();
    assert.deepEqual(await c.tools(), ['session_whoami']);
  }));

  test('a hub that answers 503 while it starts is waited for, not read as a refused key', tlsOpts, () => scene(async ({ hub, open }) => {
    hub.status = 503;
    const c = open();
    await c.initialize();
    const status = (await c.call('conclave_status')).result;
    assert.equal(status.structuredContent.reason, 'hub_unreachable');
    hub.status = null;
    await c.changed();
    assert.deepEqual(await c.tools(), ['session_whoami']);
  }));

  test('an HTTP 200 with an initialize error does not connect the chat', tlsOpts, () => scene(async ({ hub, open }) => {
    hub.initError = true;
    const c = open();
    answeredAtOnce(await c.initialize());
    assert.deepEqual(await c.tools(), ['conclave_status']);
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, false);
    hub.initError = false;
    await c.changed();
    assert.deepEqual(await c.tools(), ['session_whoami']);
  }));

  test('a restart in the middle of a chat switches to reconnecting and restores tools without a client request', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open();
    await c.initialize();
    assert.deepEqual(await c.tools(), ['session_whoami']);
    await hub.stop();
    const down = await c.call('session_whoami');
    assert.equal(down.error, undefined, 'a tool answer, not a protocol error');
    assert.deepEqual([down.result.isError, down.result.content[0].text], [true, 'Conclave is reconnecting; try again in a minute.']);
    await c.changed();
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, false);
    await hub.restart();
    await c.recovered();
    assert.equal((await c.call('session_whoami')).result.content[0].text, 'relayed');
  }));

  test('the status tool detects an outage before another tool has been called', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open();
    await c.initialize();
    await c.tools();
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, true);
    await hub.stop();
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, false);
    await c.changed();
    await hub.start();
    await c.recovered();
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, true);
    assert.deepEqual(hub.calls, [], 'status only makes the read-only tools/list request');
  }));

  test('a hub that signs a chat in and refuses its tool list is asked less and less often', tlsOpts, () => scene(async ({ hub, open }) => {
    hub.noList = true;
    const c = open();
    await c.initialize();
    // A client lists the tools at the start and again each time it is told to.
    for (let listed = 0, t0 = Date.now(); Date.now() - t0 < 5_000; await sleep(20)) {
      if (listed <= c.got.filter((m) => m.method === 'notifications/tools/list_changed').length) { listed++; await c.tools(); }
    }
    const signIns = hub.seen.filter((x) => x === 'initialize').length; // at 0, 1 and 3 seconds; every second would be five or more
    assert.ok(signIns >= 2 && signIns <= 3, `${signIns} sign-ins in five seconds`);
  }));

  test('a connection lost after a call was sent is not offered as a plain retry', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open();
    await c.initialize();
    await c.tools();
    hub.cut = true;
    const lost = (await c.call('message_send')).result;
    assert.deepEqual([lost.isError, lost.content[0].text], [true, plain('lost')]);
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, false);
    hub.cut = false;
    await c.recovered();
    assert.deepEqual(hub.calls, ['message_send']);
  }));

  test('a server error after accepting a call is ambiguous and an initialize alone cannot restore tools', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open({ CONCLAVE_MCP_RETRY_MS: '250' });
    await c.initialize();
    await c.tools();
    hub.toolStatus = 502;
    hub.noList = true;
    const lost = (await c.call('message_send')).result;
    assert.equal(lost.structuredContent.reason, 'lost');
    await c.changed();
    for (const t0 = Date.now(); hub.seen.filter((method) => method === 'tools/list').length < 2;) {
      assert.ok(Date.now() - t0 < 5000, 'reconnect did not probe the tool list');
      await sleep(20);
    }
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, false);
    assert.equal(c.got.filter((m) => m.method === 'notifications/tools/list_changed').length, 1);
    hub.noList = false;
    hub.toolStatus = null;
    await c.recovered();
    assert.deepEqual(await c.tools(), ['session_whoami']);
    assert.deepEqual(hub.calls, ['message_send'], 'the connector never replays a call with an unknown outcome');
  }));

  test('a late error from an earlier connection does not disconnect a recovered chat', tlsOpts, () => scene(async ({ hub, open }) => {
    const c = open({ CONCLAVE_MCP_RETRY_MS: '250' });
    await c.initialize();
    await c.tools();
    hub.holdCall = 'session_whoami';
    const held = c.call(hub.holdCall);
    for (const t0 = Date.now(); !hub.failHeldCall;) {
      assert.ok(Date.now() - t0 < 5000, 'the first call did not reach the hub');
      await sleep(20);
    }
    hub.toolStatus = 502;
    assert.equal((await c.call('message_send')).result.structuredContent.reason, 'lost');
    hub.toolStatus = null;
    await c.recovered();
    hub.failHeldCall();
    assert.equal((await held).result.structuredContent.reason, 'lost');
    assert.equal((await c.call('conclave_status')).result.structuredContent.connected, true);
    assert.equal(c.got.filter((m) => m.method === 'notifications/tools/list_changed').length, 2);
  }));
});

describe('the pieces', () => {
  test('a connection that does not open is given up on, and says nothing was sent', tlsOpts, async () => {
    const mute = net.createServer(() => {}); const held = [];
    mute.on('connection', (c) => held.push(c));
    await new Promise((r) => mute.listen(0, '127.0.0.1', r));
    try {
      const c = connect({ origin: `https://127.0.0.1:${mute.address().port}`, ca_pem: pki.ca, ca_sha256: caFingerprint(pki.ca) });
      await assert.rejects(() => post(c.hub, '{}', {}, 60_000, { connectMs: 300 }), (e) => e.reason === 'hub_unreachable' && e.sent === false);
    } finally { for (const sock of held) sock.destroy(); await new Promise((r) => mute.close(r)); }
  });

  test("the instructions given at once are the hub's own for a signed-in session, word for word", () => {
    const read = (f) => readFileSync(join(here, '..', '..', 'server', 'src', 'mcp', f), 'utf8').replace(/\r\n/g, '\n');
    // The right-hand side of `export const NAME = …;`, which in these two files is string literals and other constants.
    const value = (source, name, scope = {}) => {
      const m = new RegExp(`export const ${name} = ([\\s\\S]*?);\\n`).exec(source);
      assert.ok(m, `${name} is in the hub's source`);
      return new Function(...Object.keys(scope), `return ${m[1]}`)(...Object.values(scope));
    };
    const writing = read('writing.ts');
    const hub = value(read('tools.ts'), 'HEADER_INSTRUCTIONS', { WRITING: value(writing, 'WRITING'), FEEDBACK_HABIT: value(writing, 'FEEDBACK_HABIT') });
    assert.equal(HUB_INSTRUCTIONS, hub);
  });
});
