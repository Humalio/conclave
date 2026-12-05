/**
 * `conclave mcp <folder>`: the local stdio MCP server of one registered agent folder (docs/connector.md).
 *
 * Claude Code and Codex start it from the folder's own MCP entry. It answers `initialize` itself, at once, whatever the hub
 * or the connector are doing: a client gives a server about 30 seconds to answer and then calls it dead. The sign-in runs
 * beside that: it asks the connector's broker (broker.mjs) for a turn token, outside the model, then asks the hub for its
 * first answer, and from then on each JSON-RPC message is relayed to the hub over pinned HTTPS only, with that token and
 * nothing else: this process never opens a key file or holds a key. The agent never calls session_login and never sees a
 * token. While it is not connected the session has one tool, `conclave_status`, and every failure is one plain sentence in
 * the user's words (reasons.mjs `plain`); the process tries again by itself and tells the client to list the tools again.
 * stdout carries JSON-RPC only, one message per line; connector.log says how long each part of the start took and why a
 * chat is not connected (folder, reason code and times, never a key or token).
 *
 * task_submit and task_review calls without a request_id get one (docs/mcp.md), so a retried call after a lost reply
 * returns the first result instead of recording twice.
 *
 * A Codex agent's folder (registered with provider codex) also gets one local tool, `commit` (commit.mjs): Codex keeps
 * `.git` read-only in its sandbox, so this server commits the files the agent names, outside the sandbox, as the agent,
 * with hooks off and no push. It is answered here and never reaches the hub.
 */
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { post, connect } from './hubclient.mjs';
import { resolveFolder } from './registry.mjs';
import { askBroker } from './brokerclient.mjs';
import { plain } from './reasons.mjs';
import { HUB_INSTRUCTIONS, CONNECTING_NOTE } from './instructions.mjs';
import { oneLine } from './paths.mjs';
import { lineFor } from './hook.mjs';
import { TOOL as COMMIT_TOOL, TOOL_NAME as COMMIT, commitFiles, commitAnswer } from './commit.mjs';
import { clientFor } from './clients/index.mjs';
import { retryable } from './faults.mjs';
import { listenForNudges } from './openchat.mjs';
import { fileRequest, WORK_FILES_TOOL } from './workfiles.mjs';

export const VERSION = '1';
const CALL_TIMEOUT_MS = 10 * 60_000; // poll calls wait up to 45 s; tool calls can take longer
const HUB_MS = 10_000;     // the hub's first answer, and any request that is not a tool call
const CONNECT_MS = 10_000; // a hub that does not even take the connection
const STATUS_TOOL = 'conclave_status';
const STATUS_DEFINITION = { name: STATUS_TOOL, description: 'Whether Conclave is connected, in one sentence for the user. Read-only.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } };
// The protocol versions the hub speaks (the MCP SDK's), newest first: initialize is answered before the hub has said which.
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
/** The reasons that clear by themselves when the PC user clicks Allow. */
export const WAITING = new Set(['needs_click', 'allowance_changed']);
/** A chat in these states asks again at its next message: at most once every RETRY_MS. */
const RETRYABLE = { has: (c) => WAITING.has(c) || c === 'connector_not_running' || c === 'broker_error' || retryable(c) };
/** A chat in these states also asks again with no message: the cause passes by itself, or one click on this PC clears it. */
const BY_ITSELF = new Set([...WAITING, 'connector_not_running', 'broker_error', 'broker_unverified', 'keystore_unavailable', 'vault_unavailable', 'hub_unreachable', 'tls_refused']);
export const RETRY_MS = 10_000;     // a chat that is not connected asks again at most this often, once it has settled
const FIRST_RETRY_MS = 1_000;       // after a failure that passes by itself: 1 s, 2 s, 4 s, 8 s, then every RETRY_MS
const MIN_RETRY_MS = 200;
export const START_WAIT_MS = 8_000; // a listing or a call waits this long for the sign-in before answering
const CLOSE_WAIT_MS = 3_000;        // a session that ends while signing in waits this long, so the token is revoked
const SLOW_MS = 5_000;              // a part of the start still running after this gets its own log line
const ONCE_TOOLS = new Set(['task_submit', 'task_review']);
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const validToolList = (reply, id) => reply.status === 200 && reply.messages.some((m) => m?.jsonrpc === '2.0' && m.id === id && !m.error && Array.isArray(m.result?.tools));

/** The same call (tool and arguments) always gets the same request id; key order does not matter. */
export function withRequestId(msg) {
  const p = msg && !Array.isArray(msg) && msg.method === 'tools/call' ? msg.params : null;
  if (!p || !ONCE_TOOLS.has(p.name) || !p.arguments || typeof p.arguments !== 'object' || p.arguments.request_id !== undefined) return msg;
  const rid = 'cb-' + createHash('sha256').update(JSON.stringify([p.name, sorted(p.arguments)])).digest('hex').slice(0, 32);
  return { ...msg, params: { ...p, arguments: { ...p.arguments, request_id: rid } } };
}

/** The local answer to `initialize`, the same whatever the hub and the connector are doing. */
export function hello(msg) {
  const asked = msg?.params?.protocolVersion;
  return { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'conclave', version: VERSION }, instructions: HUB_INSTRUCTIONS + CONNECTING_NOTE } };
}

/** The local answers of a chat that is not connected: initialize, tools/list, the one status tool, ping. */
export function speakUp(msg, reason, blocked = null, detail = null) {
  const id = msg?.id;
  if (id === undefined || id === null) return null; // a notification: nothing to answer
  const text = plain(reason, detail);
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (msg.method) {
    case 'initialize': return hello(msg);
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [STATUS_DEFINITION] });
    // `changed`: what changed since the folder was allowed (broker), said only with allowance_changed.
    case 'tools/call': return ok({ content: [{ type: 'text', text }], structuredContent: { connected: false, reason: reason ?? 'connecting', message: text, ...(reason === 'allowance_changed' && blocked ? { changed: blocked } : {}) }, isError: true });
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: text } };
  }
}

/** The author line of a commit: the agent's label from the hub (no angle brackets or line breaks) and an address that never resolves. */
export const commitAuthor = (label, agentId) => label ? { name: String(label).replace(/[<>\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200), email: `${String(agentId ?? 'agent').replace(/[^A-Za-z0-9_.-]/g, '')}@agents.conclave.invalid` } : null;

/** Resolves when `p` settles or after `ms`, whichever comes first. */
const within = (p, ms) => new Promise((res) => { const t = setTimeout(res, ms); const done = () => { clearTimeout(t); res(); }; p.then(done, done); });

/** A number of milliseconds from the environment (tests shorten the waits), else `otherwise`. */
const msFrom = (name, otherwise) => (process.env[name] !== undefined && Number.isFinite(Number(process.env[name])) ? Number(process.env[name]) : otherwise);

export async function runMcp(folderArg, { home, input = process.stdin, output = process.stdout, err = process.stderr, gitBin, retryMs = msFrom('CONCLAVE_MCP_RETRY_MS', RETRY_MS), startWaitMs = msFrom('CONCLAVE_MCP_START_WAIT_MS', START_WAIT_MS) } = {}) {
  const sinceStart = () => Math.round(process.uptime() * 1000);
  const startedAfter = sinceStart(); // Node, the launcher's check of the build and the imports
  const logLine = (what) => { try { mkdirSync(home, { recursive: true }); appendFileSync(join(home, 'connector.log'), `${new Date().toISOString()} mcp ${oneLine(what)}\n`); } catch { /* logging is best effort */ } };
  const write = (m) => output.write(JSON.stringify(m) + '\n');
  const toolsChanged = () => write({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  const rpcError = (id, text) => { if (id !== undefined && id !== null) write({ jsonrpc: '2.0', id, error: { code: -32000, message: oneLine(text) } }); };
  const asks = (m) => m?.id !== undefined && m?.id !== null;

  // Identity comes from the connector's registry (no key in it). The session holds a turn token and nothing else: no session key, no app key.
  let reg = resolveFolder(home, folderArg);
  let folder = reg.ok ? reg.folder : folderArg;
  const workRef = process.env.CONCLAVE_WORK_REF;
  let workFiles = false;
  let token = null, hub = null, mode = 'speak', reason = null, agentLabel = null, agentId = null, blocked = null;
  // What the hub said with a paused team (its name and when), kept for this agent's sentence until the next sign-in works.
  let detail = null;
  let codexFolder = reg.ok && clientFor(reg.binding.provider).hasCommitTool;
  let protocolVersion = null, sessionId = null, relogin = null, clientParams = null, relayEpoch = 0;
  // The sign-in in progress, when the last one began, how many failed in a row, the next try, and what the log last said.
  let connecting = null, askedAt = 0, failures = 0, timer = null, said = null;
  let told = false;   // the client was answered as not connected: it is told to list the tools again once connected
  let issued = false; // the connector gave this process a turn token: it is asked to revoke it at the end
  let closed = false;

  /** Asks the connector's broker for this folder's turn token (a new one when `fresh`). `{ok: true}` or `{ok: false, reason}`. */
  const getToken = async (fresh, ms = {}) => {
    const asked = Date.now();
    const r = await askBroker(home, { op: 'turn', folder, pid: process.pid, program: process.execPath, script: process.argv[1] ?? null, ...(workRef ? { work_ref: workRef } : {}), ...(fresh ? { fresh: true } : {}) });
    ms.broker = Date.now() - asked;
    ms.keys = r.ms?.keys; ms.token = r.ms?.token;
    if (!r.ok) return { ok: false, reason: typeof r.reason === 'string' ? r.reason : 'connector_not_running', blocked: typeof r.blocked === 'string' ? r.blocked : null, detail: r.detail && typeof r.detail === 'object' ? r.detail : null };
    issued = true;
    // The hub is pinned by what the registry recorded when the folder was bound: its CA (the broker's certificate must be
    // exactly that one) and its origin. A binding from an older connector has no origin yet; the verified broker's is used.
    if (reg.binding.origin && r.origin !== reg.binding.origin) return { ok: false, reason: 'ca_changed' };
    const c = connect({ origin: reg.binding.origin ?? r.origin, ca_pem: r.ca_pem, ca_sha256: reg.binding.ca_sha256 });
    if (!c.ok) return { ok: false, reason: c.reason };
    workFiles = !!workRef && r.work_files === true;
    hub = c.hub; token = r.token; agentLabel = r.label ?? null; agentId = r.agent_id ?? null;
    return { ok: true };
  };
  const refresh = (stale) => {
    if (token !== stale) return Promise.resolve({ ok: true });
    relogin ??= getToken(true).finally(() => { relogin = null; });
    return relogin;
  };
  const headers = () => ({ 'X-Agent-Hub-Session': token, ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}), ...(sessionId ? { 'mcp-session-id': sessionId } : {}) });

  // ── the sign-in ──
  /** One log line for a part of the start that is taking long: a client that gives up leaves it behind. */
  const slow = async (what, p) => {
    const t = setTimeout(() => logLine(`still waiting for ${what} after ${SLOW_MS / 1000} s folder=${folder}`), SLOW_MS);
    try { return await p; } finally { clearTimeout(t); }
  };
  /** The hub's first answer: the client's own `initialize`, with the turn token. */
  const askHub = async (ms) => {
    const asked = Date.now();
    const params = clientParams ?? { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 'conclave', version: VERSION } };
    try { return await post(hub, JSON.stringify({ jsonrpc: '2.0', id: 'conclave-start', method: 'initialize', params }), { 'X-Agent-Hub-Session': token }, HUB_MS, { connectMs: CONNECT_MS }); }
    finally { ms.hub = Date.now() - asked; }
  };
  async function signIn(ms) {
    // A folder that was not registered when the chat started: read the registry again, so registering or repairing it needs no restart.
    if (!reg.ok) {
      const again = resolveFolder(home, folderArg);
      if (!again.ok) return { ok: false, reason: again.reason };
      reg = again; folder = again.folder; codexFolder = clientFor(again.binding.provider).hasCommitTool;
    }
    if (relogin) await relogin; // An older relay request may still be refreshing its token.
    let r = await slow('the connector', getToken(false, ms));
    if (!r.ok) return r;
    try {
      let a = await slow('the hub', askHub(ms));
      if (a.status === 401) { // a token the hub no longer knows (it restarted, or the run was ended): one new one
        r = await getToken(true, ms);
        if (!r.ok) return r;
        a = await slow('the hub', askHub(ms));
        if (a.status === 401) return { ok: false, reason: 'login_refused' };
      }
      if (a.status !== 200) { logLine(`fail the hub answered HTTP ${a.status} at the start folder=${folder}`); return { ok: false, reason: 'hub_unreachable' }; }
      const result = a.messages.find((m) => m?.jsonrpc === '2.0' && m.id === 'conclave-start' && !m.error)?.result;
      if (!PROTOCOLS.includes(result?.protocolVersion) || !result.capabilities || typeof result.capabilities !== 'object' ||
          Array.isArray(result.capabilities) || typeof result.serverInfo?.name !== 'string' || typeof result.serverInfo?.version !== 'string') {
        logLine(`fail the hub did not initialize the session folder=${folder}`);
        return { ok: false, reason: 'hub_unreachable' };
      }
      protocolVersion = result.protocolVersion;
      sessionId = a.sessionId;
      // An initialize response proves that the endpoint answers. After a relay failure, also check that it can list tools.
      if (relayEpoch) {
        const id = 'conclave-reconnect';
        const list = await slow('the tool list', post(hub, JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }), headers(), HUB_MS, { connectMs: CONNECT_MS }));
        if (!validToolList(list, id)) return { ok: false, reason: 'hub_unreachable' };
      }
      return { ok: true };
    } catch (e) { return { ok: false, reason: e.reason ?? 'hub_unreachable' }; }
  }
  /** How long each part took, in milliseconds: the process start, the broker (with its key store and the hub's token), the hub. */
  const phases = (ms) => ` process=${startedAfter}ms${['broker', 'keys', 'token', 'hub'].filter((k) => Number.isFinite(ms[k])).map((k) => ` ${k}=${ms[k]}ms`).join('')} after=${sinceStart()}ms`;

  /** Marks the chat as not connected, says why in the log when that changes, and books the next try. */
  function lose(why, ms = {}, d = null) {
    mode = 'speak'; reason = why; detail = d; failures++; askedAt = Date.now();
    if (said !== why) { said = why; logLine(`speaking-up ${why} folder=${folder}${phases(ms)}`); }
    clearTimeout(timer);
    if (closed || !BY_ITSELF.has(why)) return;
    const wait = WAITING.has(why) ? retryMs : Math.min(retryMs, FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 10));
    timer = setTimeout(connectNow, Math.max(wait, MIN_RETRY_MS));
    timer.unref?.();
  }
  /** Signs in, once at a time. */
  function connectNow() {
    connecting ??= (async () => {
      askedAt = Date.now(); clearTimeout(timer);
      const ms = {}, before = reason;
      const r = await signIn(ms).catch((e) => ({ ok: false, reason: e.reason ?? 'broker_error' }));
      if (!r.ok) { blocked = r.blocked ?? null; return lose(r.reason, ms, r.detail ?? null); }
      mode = 'relay'; relayEpoch++; reason = null; blocked = null; detail = null; said = null;
      logLine(`${WAITING.has(before) ? 'allowed' : 'ok'} folder=${folder}${phases(ms)}`);
      if (told && !closed) { told = false; toolsChanged(); }
    })().finally(() => { connecting = null; });
    return connecting;
  }
  /** Before a request is answered: waits a short while for the sign-in, starting one again when it is time. */
  async function ensure() {
    if (mode === 'relay') return;
    if (!connecting && RETRYABLE.has(reason) && Date.now() - askedAt >= retryMs) connectNow();
    if (connecting) await within(connecting, startWaitMs);
  }

  // ── the relay ──
  // Codex gets the one reminder line at the start of each woken turn (docs/connector.md): a woken turn is a new process,
  // so the first tool result of this process carries it. Claude Code has the folder hook instead.
  let codexClient = false, lineDone = false;
  // The digest of the tools the client last listed: when an answer carries another one, the client is told to list again
  // (docs/connector.md, "The tool list follows the session"). The hub is stateless and cannot send this itself.
  let listed = null;

  /** A request the hub did not answer: a tool call gets a plain tool answer (never a protocol error), a listing the status tool. */
  function unanswered(msg, why, { hubSaid, mayHaveRun = false } = {}) {
    if (Array.isArray(msg)) return msg.forEach((m) => unanswered(m, why, { hubSaid, mayHaveRun }));
    if (!asks(msg) || !msg.method) return;
    const d = why === reason ? detail : null;
    if (msg.method === 'tools/list') return write(speakUp(msg, why, null, d));
    if (msg.method !== 'tools/call') return rpcError(msg.id, plain(why, d));
    if (msg.params?.name === STATUS_TOOL) return write(speakUp(msg, why, null, d));
    if (mayHaveRun) why = 'lost';
    const text = plain(why, d);
    write({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], structuredContent: { reason: why, message: text, ...(hubSaid ? { hub: hubSaid } : {}) }, isError: true } });
  }

  async function relay(msg) {
    const epoch = relayEpoch;
    const isCurrent = () => mode === 'relay' && relayEpoch === epoch;
    const one = !Array.isArray(msg);
    const id = one ? msg?.id : null;
    const call = one && msg?.method === 'tools/call', listing = one && msg?.method === 'tools/list';
    const status = call && msg.params?.name === STATUS_TOOL;
    if (status && !asks(msg)) return;
    if (codexFolder && call && msg.params?.name === COMMIT) {
      if (!asks(msg)) return;
      const a = msg.params.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
      const r = commitFiles({ home, folder, paths: a.paths, message: a.message, branch: a.branch ?? null, author: commitAuthor(agentLabel, agentId), gitBin });
      logLine(`commit ${r.ok ? `ok ${r.commit.slice(0, 12)} on ${r.branch}, ${r.files.length} file(s)` : 'refused'} folder=${folder}`);
      return write({ jsonrpc: '2.0', id, result: commitAnswer(r) });
    }
    if (call && msg.params?.name === WORK_FILES_TOOL.name) {
      if (!asks(msg)) return;
      const args = fileRequest(msg.params.arguments);
      const r = !workFiles ? { ok: false, reason: 'work_files_unavailable' }
        : !args ? { ok: false, reason: 'invalid_file_request' }
        : await askBroker(home, { op: 'work_files', pid: process.pid, work_ref: workRef, args });
      const text = r.ok ? r.text ?? (r.entries ? JSON.stringify(r.entries) : 'Saved in work/.')
        : r.reason === 'missing_work_file' ? 'This path does not exist in work/ yet.'
        : r.reason === 'invalid_file_request' ? 'Use a valid relative path in work/ and keep writes within 8 KiB.'
        : r.reason === 'file_too_large' ? 'This file is larger than the 64 KiB read limit.'
        : 'The work file is unavailable. Check that you still hold the task and that the path is a plain file or folder in work/.';
      return write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: r, ...(!r.ok ? { isError: true } : {}) } });
    }
    // The status tool stays local, but checks a read-only tool list before reporting a live connection.
    const body = JSON.stringify(status ? { jsonrpc: '2.0', id, method: 'tools/list' } : withRequestId(msg));
    const send = () => post(hub, body, headers(), (call && !status) || !one ? CALL_TIMEOUT_MS : HUB_MS, { connectMs: CONNECT_MS });
    const interrupted = (why, options, d = null) => {
      const current = isCurrent();
      if (current) lose(why, {}, d);
      unanswered(msg, why, options);
      if (current) { told = true; if (!closed) toolsChanged(); }
      else if (listing && mode === 'relay' && !closed) toolsChanged(); // The old listing got the fallback after recovery.
    };
    try {
      const sent = token;
      let r = await send();
      if (r.status === 401) {
        if (!isCurrent()) return interrupted(reason ?? 'hub_unreachable');
        const f = await refresh(sent);
        if (f.ok === false) return interrupted(f.reason, undefined, f.detail ?? null);
        if (!isCurrent()) return interrupted(reason ?? 'hub_unreachable');
        // The hub rejects this token before dispatch, so this is the one response that is safe to send again.
        r = await send();
        if (r.status === 401) return interrupted('login_refused');
      }
      if (r.status === 202 || r.status === 204) {
        if (status) return interrupted('hub_unreachable');
        return; // a notification or a response: nothing comes back
      }
      if (r.status !== 200) {
        logLine(`fail the hub answered HTTP ${r.status} folder=${folder}`);
        if (r.status >= 500 || r.status === 408) return interrupted('hub_unreachable', { mayHaveRun: true });
        if (listing || status) return interrupted('hub_unreachable');
        if (r.status === 429) return unanswered(msg, 'busy');
        const b = r.body && typeof r.body === 'object' && !Array.isArray(r.body) ? r.body : null;
        if (b && b.jsonrpc === '2.0' && b.error && typeof b.error === 'object' && b.id === id && asks(msg)) return write(b);
        const code = typeof b?.error === 'string' ? b.error : null;
        const message = typeof b?.message === 'string' ? b.message : typeof b?.error?.message === 'string' ? b.error.message : null;
        return unanswered(msg, 'refused', { hubSaid: { status: r.status, ...(code ? { error: code.slice(0, 100) } : {}), ...(message ? { message: message.slice(0, 500) } : {}) } });
      }
      if (status && (!isCurrent() || !validToolList(r, id))) return interrupted(reason ?? 'hub_unreachable');
      // Only a request the hub answered ends the backoff: a hub that signs a chat in and refuses its requests is not asked every second.
      const changed = isCurrent() && !listing && r.tools && listed && r.tools !== listed;
      if (isCurrent()) {
        failures = 0;
        if (r.sessionId) sessionId = r.sessionId;
        if (r.tools && (listing || changed)) listed = r.tools;
      }
      if (status) {
        const text = 'Conclave is connected.';
        write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], structuredContent: { connected: true, message: text } } });
        if (changed) toolsChanged();
        return;
      }
      for (const m of r.messages) {
        if (workFiles && listing && m?.id === id && Array.isArray(m?.result?.tools) && !msg.params?.cursor && !m.result.tools.some(t => t?.name === WORK_FILES_TOOL.name)) m.result.tools = [...m.result.tools, WORK_FILES_TOOL];
        if (codexFolder && listing && m?.id === id && Array.isArray(m?.result?.tools) && !msg.params?.cursor && !m.result.tools.some((t) => t?.name === COMMIT)) m.result.tools = [...m.result.tools, COMMIT_TOOL];
        if (codexClient && !lineDone && call && m?.id === id && Array.isArray(m?.result?.content) && !m.result.isError) {
          lineDone = true;
          const l = await lineFor(home, folder, { timeoutMs: 3000 });
          if (l) m.result.content = [...m.result.content, { type: 'text', text: l }];
        }
        write(m);
      }
      if (changed && isCurrent()) { logLine(`tools changed folder=${folder}`); toolsChanged(); }
    } catch (e) {
      const why = e.reason ?? 'hub_unreachable';
      logLine(`fail ${why} folder=${folder}`);
      // A call that was on its way when the connection broke may have been carried out: it is not offered as a plain retry.
      return interrupted(why, { mayHaveRun: e.sent });
    }
  }

  // When the chat last called a tool: a line posted into the chat counts as a started turn only once it calls one (openchat.mjs).
  let lastCallAt = 0;
  async function handle(msg) {
    const one = !Array.isArray(msg);
    if (one && msg?.method === 'tools/call') lastCallAt = Date.now();
    if (one && msg?.method === 'initialize') {
      clientParams = msg.params && typeof msg.params === 'object' ? msg.params : null;
      codexClient = /codex/i.test(String(msg.params?.clientInfo?.name ?? ''));
      if (!asks(msg)) return;
      write(hello(msg));
      return logLine(`initialize answered folder=${folder} after=${sinceStart()}ms`);
    }
    if (one && msg?.method === 'ping') return asks(msg) ? write({ jsonrpc: '2.0', id: msg.id, result: {} }) : undefined;
    if (one && !asks(msg)) return mode === 'relay' ? relay(msg) : undefined; // a notification: passed on when connected
    await ensure();
    if (mode === 'relay') return relay(msg);
    const a = one ? speakUp(msg, reason, blocked, detail) : msg.map((m) => speakUp(m, reason, blocked, detail)).filter(Boolean);
    if (a && (!Array.isArray(a) || a.length)) { told = true; write(a); }
  }

  const pending = new Set();
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', (text) => {
    if (!text.trim()) return;
    const p = (async () => {
      let msg;
      try { msg = JSON.parse(text); } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'conclave: not JSON' } }); }
      return handle(msg);
    })().finally(() => pending.delete(p));
    pending.add(p);
  });
  const ended = new Promise((res) => rl.on('close', res));
  connectNow();
  // Into the open chat (openchat.mjs): while signed in, this relay can be asked to post one fixed line into its own session.
  const stopListening = listenForNudges({ home, ready: () => mode === 'relay' && !closed, calledSince: (t) => lastCallAt > t, log: (w) => logLine(`${w} folder=${folder}`) });
  await ended;
  stopListening();
  await Promise.allSettled([...pending]);
  if (connecting) await within(connecting, CLOSE_WAIT_MS);
  closed = true;
  clearTimeout(timer);
  // The session is over: the connector revokes its turn token now instead of waiting for it to notice.
  if (issued) await askBroker(home, { op: 'end', pid: process.pid }, { timeoutMs: 3000 });
  void err;
}
