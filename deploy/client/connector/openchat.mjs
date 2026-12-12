/**
 * Into the open chat (docs/connector.md, "Into the open chat"): the chat's own `conclave mcp` relay posts one fixed line into
 * its own Claude Code session, so a chat that is already open starts a turn for new work instead of a second session.
 *
 * - **The relay posts, not the connector.** Claude Code gives the processes it starts its inbox address and a per-session token
 *   (`CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`). They are read here, used for one write and never kept,
 *   logged, sent to the broker or the hub, or shown to a model. A message proven by that token comes from the session's own
 *   child, which Claude Code delivers even in a session that bypasses permission prompts.
 * - **UNDOCUMENTED FORMAT.** Claude Code documents the inbox and its auth line, not the message line. `inboxBytes` writes the one
 *   Claude Code's own help text gives. It may change with any Claude Code update: the relay only counts a post as a started turn
 *   when the chat calls a Conclave tool soon after (`CONFIRM_MS`), so a changed format falls back to the next prompt, and
 *   connector-open-chat.test.mjs pins these bytes.
 * - **Only an idle chat counts.** A chat that called a Conclave tool in the `QUIET_MS` before the post is busy: it would call
 *   its tools anyway, so a call after the post proves nothing. Its post is answered `not_confirmed`, which keeps the item for the
 *   next prompt rather than dropping that reminder.
 * - **Fixed words only.** The line is the prompt hook's (deliveries.mjs): kinds, counts and a validated id for a single task. It carries no item text.
 */
import net from 'node:net';
import { askBroker } from './brokerclient.mjs';

export const SOCKET_VAR = 'CLAUDE_CODE_MESSAGING_SOCKET';
export const TOKEN_VAR = 'CLAUDE_CODE_MESSAGING_TOKEN';
export const CONFIRM_MS = 20_000;   // a post counts as a started turn when the chat calls a Conclave tool within this
export const QUIET_MS = 30_000;    // a chat with no Conclave tool call in this before the post is idle; otherwise it is busy
export const LISTEN_MS = 25_000;    // the broker answers a relay's `listen` within this (its sockets close after 30 s idle)
const POST_MS = 5_000;              // the inbox takes the line within this, or the post failed
const IDLE_MS = 10_000;             // a relay the broker does not know yet (not signed in, connector down) asks again after this
const MAX_LINE = 1000;              // the fixed line is short; anything longer is not ours

/** Whether this process was given an inbox (an older Claude Code, another client or a test gets none). Reads no value out. */
export const hasInbox = (env = process.env) => typeof env[SOCKET_VAR] === 'string' && !!env[SOCKET_VAR] && typeof env[TOKEN_VAR] === 'string' && !!env[TOKEN_VAR];

/**
 * The bytes written to the inbox: the documented auth line, then the message line (undocumented, from Claude Code's help
 * text), in one write. Exported for the test that pins them.
 */
export const inboxBytes = (token, content) => `${JSON.stringify({ type: 'auth', token })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;

/**
 * Posts `content` into this process's own session. Resolves `posted` once the inbox took the bytes and closed cleanly,
 * `no_inbox` when this process has none, `failed` otherwise. The token is passed to the write and nowhere else.
 */
export function postToOwnSession(content, { env = process.env, connect = net.connect, timeoutMs = POST_MS } = {}) {
  if (!hasInbox(env)) return Promise.resolve('no_inbox');
  if (typeof content !== 'string' || !content || content.length > MAX_LINE) return Promise.resolve('failed');
  return new Promise((resolve) => {
    let done = false, sock = null;
    const end = (v) => { if (done) return; done = true; clearTimeout(t); try { sock?.destroy(); } catch { /* gone */ } resolve(v); };
    const t = setTimeout(() => end('failed'), timeoutMs);
    try { sock = connect(env[SOCKET_VAR]); } catch { return end('failed'); }
    sock.on('connect', () => sock.end(inboxBytes(env[TOKEN_VAR], content)));
    sock.on('error', () => end('failed'));
    sock.on('close', (hadError) => end(hadError ? 'failed' : 'posted'));
  });
}

/**
 * The relay's side: while the chat is signed in, keep one `listen` open with the broker; a nudge is posted into the session and
 * answered with `turn_started` (the chat was idle for QUIET_MS and then called a Conclave tool within CONFIRM_MS), `not_confirmed`
 * (busy before the post, or no call in time) or `failed`.
 * `calledSince(t)`: whether the chat called a Conclave tool after `t`. `ready()`: whether the relay is signed in now.
 * Returns `stop()`. Does nothing at all in a process with no inbox.
 */
export function listenForNudges({ home, ready, calledSince, reconnect, log = () => {}, env = process.env, pid = process.pid, ask = askBroker, post = postToOwnSession, confirmMs = CONFIRM_MS, quietMs = QUIET_MS, idleMs = IDLE_MS, now = Date.now }) {
  if (!hasInbox(env)) return () => {};
  let stopped = false, wakeUp = null;
  const pause = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wakeUp = () => { clearTimeout(t); r(); }; });
  const confirm = async (since) => {
    const end = now() + confirmMs;
    while (!stopped && now() < end) { if (calledSince(since)) return true; await pause(200); }
    return calledSince(since);
  };
  (async () => {
    while (!stopped) {
      if (!ready()) { await pause(1000); continue; }
      const r = await ask(home, { op: 'listen', pid }, { timeoutMs: LISTEN_MS + 5_000 });
      if (stopped) break;
      if (!r?.ok) {
        if (r?.reason === 'not_signed_in' && reconnect && (await reconnect()).ok) continue;
        await pause(idleMs);
        continue;
      }
      const n = r.nudge;
      if (!n || typeof n.id !== 'string' || typeof n.line !== 'string') continue;
      const at = now();
      // Busy is read before the post: a call after it proves nothing for a chat that was calling its tools anyway.
      const busy = calledSince(at - quietMs);
      const posted = await post(n.line, { env });
      const outcome = posted !== 'posted' ? 'failed' : busy ? 'not_confirmed' : (await confirm(at)) ? 'turn_started' : 'not_confirmed';
      log(`open chat: ${outcome === 'turn_started' ? 'the chat started a turn for the waiting work' : posted !== 'posted' ? 'the line could not be posted (it shows at the next message)' : busy ? 'the line was posted to a chat that was busy (it also shows at the next message)' : 'the line was posted, but the chat did not start a turn in time (it shows at the next message)'}`);
      await ask(home, { op: 'nudged', pid, id: n.id, outcome }, { timeoutMs: 5_000 });
    }
  })().catch(() => { /* the chat goes on without it */ });
  return () => { stopped = true; wakeUp?.(); };
}
