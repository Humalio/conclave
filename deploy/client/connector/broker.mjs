/**
 * The connector's local broker (docs/connector.md, "Isolation levels"): the one process that loads a long-lived key.
 *
 * Every session (a hand-opened chat, the wake's runs, a Codex agent) talks to the hub with a TURN TOKEN and nothing else.
 * `conclave mcp` and the folder hook ask this broker, over a local pipe (Windows) or a 0600 socket (macOS, Linux), for
 * the token of their folder; the broker signs in with the agent's key, which no other process opens, and keeps the run:
 *
 * - **registered**: folder, process id, agent. A hand-opened chat's first registration in a folder waits for the PC
 *   user's click (approvals.mjs); a run the connector started itself does not.
 * - **renewed** every few minutes while its process lives, so a turn of any length keeps its token; a hub that refuses
 *   a renewal (paused team, lockdown, suspended key) ends the run's token, and the run's next call is refused.
 * - **ended** when its process is gone (or the session says so): the token is revoked on the hub and the run's
 *   transcript is scanned for a long-lived key.
 *
 * The broker's answers hold a token, the hub's origin and its public CA, never a key. Neither isolation level separates two
 * live agents of one OS user: registration is self-asserted, which is why the first one per folder needs a click and why the
 * hub alerts on two live bindings of one agent.
 */
import net from 'node:net';
import { join } from 'node:path';
import { mkdirSync, rmSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { WIN, pathKey, oneLine, atomicWrite } from './paths.mjs';
import { brokerAddress, brokerSecretPath, brokerProof, proofMatches } from './brokerclient.mjs';
import { resolveContext } from './context.mjs';
import { resolveFolder } from './registry.mjs';
import { programFor } from './entries.mjs';
import { request } from './hubclient.mjs';
import { alive, liveRelays, markRunning } from './run.mjs';
import { folderApproved, requestFolder, folderDenied, allowanceChanges } from './approvals.mjs';
import { changesLine } from './guard.mjs';
import { scanTranscript } from './leak.mjs';
import { lineForLocal } from './hook.mjs';
import { readIsolation } from './isolation.mjs';
import { askVault } from './vaultclient.mjs';

/** Renew a turn token this often (it lives 15 minutes unless renewed). */
export { brokerAddress, askBroker } from './brokerclient.mjs';
export const RENEW_MS = 5 * 60_000;
/** The most one request line may be. */
const MAX_LINE = 16 * 1024;
// A session waits 15 s for its token (brokerclient.mjs): ending the run it replaces and asking for the new token both fit inside that.
const REPLACE_REVOKE_MS = 3_000;
const TOKEN_MS = 10_000;
/** A hub's 400 for a turn-token request that refuses the `access` field it does not know yet (before migration 0271). */
export const refusesAccess = (r) => r?.status === 400 && /unrecognized key/i.test(String(r.json?.message ?? '')) && /["'`]access["'`]/.test(String(r.json?.message ?? ''));
/** An answer that says nothing about the key: a hub that is starting, restarting, overloaded or behind a proxy that cannot reach it. */
const passing = (status) => status >= 500 || status === 408 || status === 429;
const MAX_ROLE_TEXT = 128 * 1024;

/**
 * Why the hub refused a turn token, as a reason code (reasons.mjs), from the code in its answer: a paused team (with the team's name
 * and when it was paused, kept for the chat's sentence), a lockdown, a suspended key or PC, a removed agent. Anything else is a refused
 * key, as before. A hub older than these codes answers `paused` without the team, which still reads as a paused team.
 */
export function refusal(r) {
  const j = r?.json && typeof r.json === 'object' ? r.json : {};
  switch (j.error) {
    case 'paused': {
      const team = typeof j.team === 'string' && j.team.length <= 200 ? j.team : null;
      const since = Number.isSafeInteger(j.paused_at) && j.paused_at > 0 ? j.paused_at : null;
      return { reason: 'paused_team', ...(team || since ? { detail: { ...(team ? { team } : {}), ...(since ? { since } : {}) } } : {}) };
    }
    case 'lockdown': return { reason: 'lockdown' };
    case 'suspended': return { reason: 'key_suspended' };
    case 'revoked': return { reason: j.removed === true ? 'agent_removed' : 'login_refused' };
    default: return { reason: 'login_refused' };
  }
} // the longest role text taken from the hub for `conclave repair`
/** Into the open chat (openchat.mjs): a relay's `listen` is answered within this; a nudge waits this long for the relay's answer. */
export const LISTEN_MS = 25_000;
export const NUDGE_MS = 30_000;
const NUDGE_OUTCOMES = new Set(['turn_started', 'not_confirmed', 'failed']);

/**
 * Starts the broker. `deps` replaces the renewal interval (`renewMs`), the clock-free pieces tests need (`alive`, `lineFor`, `program`),
 * and `launcherRuns` (a Set of folder keys the connector started itself, so they need no click).
 * Returns `{address, runs, close, endRun, renewAll}`.
 */
export async function startBroker({ home, log = () => {}, deps = {} }) {
  const address = deps.address ?? brokerAddress(home);
  if (!address) throw new Error('the connector folder path is too long for a local socket, and there is no private runtime folder (XDG_RUNTIME_DIR) to use instead');
  // A new secret at each start (brokerclient.mjs), readable by this OS user only. It is written once this broker listens, so a
  // second start that cannot take the address never replaces the secret of the broker that holds it.
  const secret = randomBytes(32).toString('hex');
  const isAlive = deps.alive ?? alive;
  const runs = new Map(); // pid -> run
  const req = deps.request ?? request; // tests watch what is sent
  const launcherRuns = deps.launcherRuns ?? new Set();
  const taskLaunches = new Map(); // hub and folder -> admitted wake ID
  // folder -> what a run the connector started there may do, {shell, folders}: sent with its turn key so the hub knows a run that
  // cannot do code work (migration 0271). A chat a person opens is not in it and says nothing.
  const launchAccess = deps.launchAccess ?? new Map();
  const accessRefused = new Set(); // hubs that refused the access field
  const auth = (run) => ({ Authorization: `Bearer ${run.appKey}` });
  const fresh = () => `r-${randomBytes(6).toString('hex')}`;
  // Into the open chat: the one open `listen` of each signed-in relay (pid -> answer), and each nudge waiting for its relay (id -> settle).
  const listeners = new Map();
  const nudges = new Map();
  const listenMs = deps.listenMs ?? LISTEN_MS, nudgeMs = deps.nudgeMs ?? NUDGE_MS;
  const release = (pid, a = { ok: true }) => { const l = listeners.get(pid); if (l) { listeners.delete(pid); clearTimeout(l.timer); l.answer(a); } };

  /** The end-of-turn scan. At the hardened level the exact keys are only in the key service, so it is asked (a yes or no); the key-shaped text is looked for here. */
  async function scan(run) {
    const iso = readIsolation(home);
    if (iso.level !== 'hardened') return scanTranscript(run.transcript, [run.sessionKey, run.appKey]);
    const local = scanTranscript(run.transcript, []);
    if (!local.ok || local.found) return local;
    const v = await askVault(iso.address, 'scan', { path: run.transcript, hubKey: run.hubKey, label: run.label }, { timeoutMs: 10_000 });
    return v.ok ? { ok: true, found: v.found === true, kind: v.kind ?? null } : { ok: false };
  }

  /** Ends one run: revokes its token on the hub (after scanning its transcript) and forgets it. */
  async function endRun(run, why = 'turn_ended', { revoke = true, timeoutMs, keepLiveRelay = false } = {}) {
    if (runs.get(run.pid) !== run) return;
    runs.delete(run.pid);
    // A chat can outlive the connector. Keep its process marker across broker shutdown so a wake cannot take its place.
    if (!keepLiveRelay || !isAlive(run.pid)) run.unmark?.();
    release(run.pid);
    let reason = why;
    if (run.transcript) {
      const r = await scan(run);
      if (r.ok && r.found) { reason = 'leak_found'; log(`broker: a long-lived key was found in the transcript of ${run.label} (${r.kind})`); }
      else if (!r.ok) log(`broker: the transcript of ${run.label} could not be scanned`);
    }
    run.sessionKey = null;
    // Even an already-ended token can carry a new transcript leak alert to the hub.
    if (revoke || reason === 'leak_found') {
      const receipt = await req(run.hub, 'POST', '/connector/v1/turn-tokens/revoke', {
        body: { token: run.token, reason: reason === 'leak_found' ? 'leak_found' : 'turn_ended' }, headers: auth(run), timeoutMs
      }).catch(e => ({ status: 0, reason: e.reason ?? 'unreachable' }));
      if (receipt.status !== 200 || typeof receipt.json?.ended !== 'boolean') {
        log(`broker: the hub did not confirm the end of the turn token of ${run.label} (${receipt.reason ?? receipt.status})`);
      }
    }
    run.token = null;
  }

  /** Renews every live run's token; ends the runs whose process is gone. */
  async function renewAll() {
    for (const run of [...runs.values()]) {
      if (!isAlive(run.pid)) { await endRun(run); continue; }
      const r = await req(run.hub, 'POST', '/connector/v1/turn-tokens/renew', { body: { token: run.token }, headers: auth(run) }).catch((e) => ({ status: 0, reason: e.reason }));
      if (runs.get(run.pid) !== run) continue;
      if (r.status === 200) run.expires_at = r.json?.expires_at ?? run.expires_at;
      else if (r.status >= 400 && r.status < 500 && !passing(r.status)) {
        // A pause, a lockdown or a suspended key: a run the wake started is ended (its process tree, after the tool it is in), and its transcript is scanned either way.
        log(`broker: the hub refused to renew the turn token of ${run.label} (${r.status}, ${refusal(r).reason}); the run ends`);
        let ended = false;
        try { ended = (await api.onRefused?.(run)) === true; } catch (e) { log(`broker: ${oneLine(e.message)}`); }
        if (ended) log(`broker: the woken run of ${run.label} was stopped`);
        await endRun(run, 'refused', { revoke: false });
      }
      // A hub that cannot be reached keeps the run: its token simply runs out in at most 15 minutes if the hub stays away.
    }
  }

  /**
   * The program and script of the relay that asked, as it says (`conclave mcp` sends its own): never the broker's, which is another
   * program on an installed PC (the connector's own executable, while a chat's relay runs under node). A relay that does not say
   * (one started before this update) is marked by its process id alone, as older marks were. A wrong claim only makes the mark
   * read as ended, the safe side: the wake then starts a run as before.
   */
  const relayProgram = (q) => {
    const word = (v) => (typeof v === 'string' && v && v.length <= 1000 ? v : null);
    const program = word(q.program);
    return program ? [program, word(q.script)] : [null, null];
  };

  async function turn(q) {
    if (typeof q.folder !== 'string' || !Number.isSafeInteger(q.pid) || q.pid <= 0) return { ok: false, reason: 'bad_request' };
    // `ms` in the answer: how long opening the keys and the hub's answer took, for the session's line in connector.log.
    const t0 = Date.now();
    let ctx = resolveContext(home, q.folder);
    const ms = { keys: Date.now() - t0 };
    if (!ctx.ok) return { ok: false, reason: ctx.reason };
    const bound = ctx.binding;
    if (!launcherRuns.has(pathKey(ctx.folder)) && !folderApproved(home, ctx.folder, bound)) {
      // A chat the PC user denied is told so for ten minutes and is not put back on the screen; after that it asks again.
      if (folderDenied(home, ctx.folder)) return { ok: false, reason: 'denied' };
      // A lapsed allowance names what changed since it was made (docs/connector.md): names and folder-relative files only, never a value.
      const changes = allowanceChanges(home, ctx.folder, bound);
      requestFolder(home, ctx.folder, bound);
      if (!changes) return { ok: false, reason: 'needs_click' };
      const w = changesLine(changes);
      return { ok: false, reason: 'allowance_changed', ...(w ? { blocked: `Blocked: ${w}` } : {}) };
    }
    const have = runs.get(q.pid);
    if (have && !q.fresh && have.folderKey === pathKey(ctx.folder)) return answer(have);
    if (have) await endRun(have, 'turn_ended', { timeoutMs: REPLACE_REVOKE_MS });
    for (let attempt = 0; attempt < 2; attempt++) {
      const asked = Date.now();
      const taskLaunch = taskLaunches.get(`${ctx.hubKey}|${pathKey(ctx.folder)}`);
      const access = launcherRuns.has(pathKey(ctx.folder)) && !accessRefused.has(ctx.hubKey) ? launchAccess.get(pathKey(ctx.folder)) : undefined;
      let r = await req(ctx.hub, 'POST', '/connector/v1/turn-tokens', { body: { session_key: ctx.sessionKey, run: fresh(), ...(taskLaunch ? { task_launch: taskLaunch } : {}), ...(access ? { access } : {}) }, headers: { Authorization: `Bearer ${ctx.appKey}` }, timeoutMs: TOKEN_MS }).catch((e) => ({ status: 0, reason: e.reason }));
      // A hub from before 0271 refuses the unknown field (its 400 names `access` as an unrecognized key): ask again without it,
      // with the same time limit, and do not send it to that hub again. Any other 400 is that request's own answer.
      if (access && refusesAccess(r)) {
        accessRefused.add(ctx.hubKey);
        r = await req(ctx.hub, 'POST', '/connector/v1/turn-tokens', { body: { session_key: ctx.sessionKey, run: fresh(), ...(taskLaunch ? { task_launch: taskLaunch } : {}) }, headers: { Authorization: `Bearer ${ctx.appKey}` }, timeoutMs: TOKEN_MS }).catch((e) => ({ status: 0, reason: e.reason }));
      }
      ms.token = Date.now() - asked;
      if (r.status === 200 && typeof r.json?.token === 'string') {
        const run = { pid: q.pid, folder: ctx.folder, folderKey: pathKey(ctx.folder), label: bound.agent, hubKey: ctx.hubKey, hub: ctx.hub, caPem: ctx.caPem, appKey: ctx.appKey, sessionKey: ctx.sessionKey, token: r.json.token, agentId: r.json.agent_id ?? null, agentLabel: r.json.label ?? null, expires_at: r.json.expires_at ?? null, transcript: null, startedAt: Date.now() };
        run.unmark = markRunning(home, ctx.hubKey, bound.agent, run.agentId, q.pid, process.env, ...relayProgram(q));
        runs.set(q.pid, run);
        return { ...answer(run), ms };
      }
      if (r.status === 0) return { ok: false, reason: r.reason ?? 'hub_unreachable', ms };
      if (passing(r.status)) return { ok: false, reason: 'hub_unreachable', ms };
      // A refusal the hub explains (a paused team, a lockdown, a suspension, a removed agent) is said as it is: no key to read again.
      const why = refusal(r);
      if (why.reason !== 'login_refused') return { ok: false, ...why, ms };
      // The hub refused the key: the key file may have been rotated since this context was read; read it once more.
      const again = resolveContext(home, q.folder);
      if (attempt === 0 && again.ok && again.sessionKey !== ctx.sessionKey) { ctx = again; continue; }
      return { ok: false, reason: 'login_refused', ms };
    }
    return { ok: false, reason: 'login_refused', ms };
  }
  const answer = (run) => ({ ok: true, token: run.token, origin: run.hub.origin, ca_pem: run.caPem, agent_id: run.agentId, label: run.agentLabel, expires_at: run.expires_at });

  const signingIn = new Set();
  let closing = false;
  async function handle(q) {
    if (closing) return { ok: false, reason: 'connector_not_running' };
    switch (q?.op) {
      case 'turn': {
        const pending = turn(q);
        signingIn.add(pending);
        try { return await pending; } finally { signingIn.delete(pending); }
      }
      case 'probe': {
        // `conclave check --probe`: can this folder's agent sign in? One turn token is issued and revoked at once; nothing is kept.
        if (typeof q.folder !== 'string') return { ok: false, reason: 'bad_request' };
        const ctx = resolveContext(home, q.folder);
        if (!ctx.ok) return { ok: false, reason: ctx.reason };
        const r = await req(ctx.hub, 'POST', '/connector/v1/turn-tokens', { body: { session_key: ctx.sessionKey, run: fresh() }, headers: { Authorization: `Bearer ${ctx.appKey}` } }).catch((e) => ({ status: 0, reason: e.reason }));
        if (r.status === 0) return { ok: false, reason: r.reason ?? 'hub_unreachable' };
        if (r.status !== 200 || typeof r.json?.token !== 'string') return passing(r.status) ? { ok: false, reason: 'hub_unreachable' } : { ok: false, ...refusal(r) };
        await req(ctx.hub, 'POST', '/connector/v1/turn-tokens/revoke', { body: { token: r.json.token, reason: 'turn_ended' }, headers: { Authorization: `Bearer ${ctx.appKey}` } }).catch(() => {});
        return { ok: true };
      }
      case 'program': {
        // Can a woken run of this folder start? This process is asked because the run starts from its environment.
        if (typeof q.folder !== 'string') return { ok: false, reason: 'bad_request' };
        const f = resolveFolder(home, q.folder);
        if (!f.ok) return { ok: false, reason: f.reason };
        const find = deps.program ?? ((provider, folder) => programFor(home, provider, folder));
        return { ok: true, found: !!find(f.binding.provider, f.binding.path) };
      }
      case 'brief':
      case 'role': {
        // `conclave repair` asks for the folder agent's brief (op `brief`, docs/agent-library.md §7) or, from an older hub, its role text, as
        // the hub holds it now. Read only; the text, never a key.
        if (typeof q.folder !== 'string') return { ok: false, reason: 'bad_request' };
        const ctx = resolveContext(home, q.folder);
        if (!ctx.ok) return { ok: false, reason: ctx.reason };
        const headers = { Authorization: `Bearer ${ctx.appKey}` };
        let agentId = ctx.binding.agent_id ?? null;
        if (!agentId) {
          // A folder registered without the agent's id: one turn token says who it is, and is revoked at once.
          const t = await req(ctx.hub, 'POST', '/connector/v1/turn-tokens', { body: { session_key: ctx.sessionKey, run: fresh() }, headers }).catch((e) => ({ status: 0, reason: e.reason }));
          if (t.status !== 200 || typeof t.json?.token !== 'string') return { ok: false, reason: t.status === 0 ? t.reason ?? 'hub_unreachable' : 'login_refused' };
          agentId = t.json.agent_id;
          await req(ctx.hub, 'POST', '/connector/v1/turn-tokens/revoke', { body: { token: t.json.token, reason: 'turn_ended' }, headers }).catch(() => {});
        }
        if (q.op === 'brief') {
          const b = await req(ctx.hub, 'GET', `/connector/v1/brief/${encodeURIComponent(agentId)}`, { headers }).catch((e) => ({ status: 0, reason: e.reason }));
          if (b.status === 0) return { ok: false, reason: b.reason ?? 'hub_unreachable' };
          // 404 is also what a hub older than the brief answers: the caller asks for the role text instead.
          if (b.status !== 200) return { ok: false, reason: b.status === 404 ? 'no_brief' : 'login_refused' };
          return { ok: true, agent_id: agentId, hub_id: ctx.binding.hub_id, brief: b.json ?? null };
        }
        const r = await req(ctx.hub, 'POST', '/connector/v1/agent-role', { body: { agent_id: agentId }, headers }).catch((e) => ({ status: 0, reason: e.reason }));
        if (r.status === 0) return { ok: false, reason: r.reason ?? 'hub_unreachable' };
        // 404 is also what a hub older than the route answers: there is nothing to refresh from.
        if (r.status !== 200) return { ok: false, reason: r.status === 404 ? 'no_role_text' : 'login_refused' };
        const text = r.json?.instructions;
        return { ok: true, instructions: typeof text === 'string' && text.length <= MAX_ROLE_TEXT ? text : null };
      }
      case 'end': { const r = runs.get(q.pid); if (r) await endRun(r); return { ok: true }; }
      case 'listen': {
        // A signed-in chat's relay waits here for a nudge (openchat.mjs). It names no address and no token: those stay in the chat.
        if (!Number.isSafeInteger(q.pid) || !runs.has(q.pid)) return { ok: false, reason: 'not_signed_in' };
        release(q.pid);
        return new Promise((answer) => { const timer = setTimeout(() => release(q.pid), listenMs); timer.unref?.(); listeners.set(q.pid, { answer, timer }); });
      }
      case 'nudged': {
        // The relay's answer to a nudge: only the relay it was handed to settles it.
        const n = typeof q.id === 'string' ? nudges.get(q.id) : null;
        if (n && n.pid === q.pid && NUDGE_OUTCOMES.has(q.outcome)) n.settle(q.outcome);
        return { ok: true };
      }
      case 'transcript': {
        // The hook reports where a chat's transcript is: the run of that folder keeps it for the end-of-turn scan.
        if (typeof q.folder !== 'string' || typeof q.path !== 'string' || q.path.length > 1024) return { ok: false, reason: 'bad_request' };
        const k = pathKey(q.folder);
        for (const r of runs.values()) if (r.folderKey === k || pathKey(r.folder) === k) r.transcript = q.path;
        return { ok: true };
      }
      case 'reminder': {
        if (typeof q.folder !== 'string') return { ok: false, reason: 'bad_request' };
        const line = await (deps.lineFor ?? lineForLocal)(home, q.folder, { timeoutMs: Math.min(Number(q.timeoutMs) || 3000, 10_000), report: q.report !== false });
        return { ok: true, line: line ?? null };
      }
      default: return { ok: false, reason: 'bad_request' };
    }
  }

  if (!WIN) {
    try { mkdirSync(join(address, '..'), { recursive: true, mode: 0o700 }); } catch { /* listen reports it */ }
    // A socket file left by a broker that died is removed; one a live broker still answers on is not: a second start fails and leaves it (and its secret) alone.
    const live = await new Promise((res) => { const c = net.connect(address); c.once('connect', () => { c.destroy(); res(true); }); c.once('error', () => res(false)); });
    if (live) throw Object.assign(new Error('the broker address is taken by a running broker'), { code: 'EADDRINUSE' });
    try { rmSync(address, { force: true }); } catch { /* listen reports it */ }
  }
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.setTimeout(30_000, () => sock.destroy());
    sock.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_LINE) return sock.destroy();
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let q = null;
      try { q = JSON.parse(buf.slice(0, i)); } catch { /* answered below */ }
      buf = '';
      // A request that does not prove it holds the secret gets nothing: no token, no origin, no proof of this broker.
      const nonce = typeof q?.nonce === 'string' && /^[0-9a-f]{32}$/.test(q.nonce) ? q.nonce : null;
      if (!nonce || !proofMatches(brokerProof(secret, 'client', nonce), q.auth)) return sock.end(JSON.stringify({ ok: false, reason: 'bad_request' }) + '\n');
      handle(q).catch((e) => { log(`broker: ${oneLine(e.message)}`); return { ok: false, reason: 'broker_error' }; })
        .then((a) => sock.end(JSON.stringify({ ...a, proof: brokerProof(secret, 'broker', nonce) }) + '\n'));
    });
    sock.on('error', () => { /* the client went away */ });
  });
  await new Promise((ok, no) => { server.once('error', no); server.listen(address, () => { server.off('error', no); ok(); }); });
  if (!WIN) { try { chmodSync(address, 0o600); } catch { /* best effort */ } }
  try {
    mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 });
    atomicWrite(brokerSecretPath(home), secret + '\n', true);
  } catch (e) { await new Promise((ok) => server.close(() => ok())); throw e; }
  const timer = setInterval(() => { renewAll().catch((e) => log(`broker: renewal failed (${oneLine(e.message)})`)); }, deps.renewMs ?? RENEW_MS);
  timer.unref?.();

  // `onRefused(run)` is set by the worker: it stops the wake's run in that folder and answers true when there was one.
  const api = {
    address, runs, endRun, renewAll, launcherRuns, taskLaunches, launchAccess, onRefused: deps.onRefused ?? null,
    /**
     * Asks the open chat of that agent to post `line` into its own session. Resolves `turn_started`, `not_confirmed`, `failed`,
     * `multiple_chats` (the agent has several possible destinations), `no_listener` (no signed-in relay is listening), or
     * `no_answer` (the relay did not answer within NUDGE_MS). The line is fixed words; nothing else is handed over.
     */
    nudge(hubKey, agentId, line) {
      // Orders identify an agent. When several chats own that identity none is an unambiguous destination.
      const candidates = [...runs.values()].filter(r => r.hubKey === hubKey && r.agentId === agentId && (listeners.has(r.pid) || isAlive(r.pid)));
      if (candidates.length > 1) return Promise.resolve('multiple_chats');
      const [run] = candidates;
      if (!run || !listeners.has(run.pid)) return Promise.resolve('no_listener');
      if (liveRelays(home, hubKey).some(r => r.agent_id === agentId && r.pid !== run.pid)) return Promise.resolve('multiple_chats');
      const id = randomBytes(8).toString('hex');
      return new Promise((resolve) => {
        const settle = (outcome) => { if (!nudges.delete(id)) return; clearTimeout(timer); resolve(outcome); };
        const timer = setTimeout(() => settle('no_answer'), nudgeMs); timer.unref?.();
        nudges.set(id, { pid: run.pid, settle });
        release(run.pid, { ok: true, nudge: { id, line } });
      });
    },
    hasOpenChat: (hubKey, agentId) => [...runs.values()].some(r => r.hubKey === hubKey && r.agentId === agentId && isAlive(r.pid)),
    hasListener: (hubKey, agentId) => [...runs.values()].some((r) => r.hubKey === hubKey && r.agentId === agentId && listeners.has(r.pid)),
    async close() {
      closing = true;
      clearInterval(timer);
      // A token issued during shutdown belongs to the old broker and must be included in revocation.
      await Promise.allSettled(signingIn);
      for (const n of [...nudges.values()]) n.settle('no_answer');
      for (const r of [...runs.values()]) await endRun(r, 'turn_ended', { keepLiveRelay: true });
      await new Promise((ok) => server.close(() => ok()));
      if (!WIN) rmSync(address, { force: true });
    },
  };
  return api;
}
