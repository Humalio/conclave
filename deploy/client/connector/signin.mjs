/**
 * Is the Claude Code (or Codex) that the connector starts for wakes signed in? Asked of that very program, with the woken run's
 * environment (its account profile), and never with a model call: `claude auth status` and `codex login status` only read the
 * local sign-in. Claude Code on PATH and the copy bundled with Claude Desktop keep separate sign-ins, so the answer says which
 * one wakes use. The wake runs it at start and every few minutes (wake.mjs, checkSignIn); setup prints it (conclave.mjs).
 */
import { spawn } from 'node:child_process';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { readJson, atomicWrite } from './paths.mjs';
import { clientFor } from './clients/index.mjs';
import { readPathSetting } from './settings.mjs';

export const SIGNIN_CHECK_MS = 3 * 60_000;   // how often the wake asks again, so a sign-in clears the warning without a restart
const TIMEOUT_MS = 15_000;
const STATUS_ARGS = { claude: ['auth', 'status'], codex: ['login', 'status'] };

/** Which Claude Code a program is, in the PC user's words: they sign in separately. */
export function programSource(file, { setting = false } = {}) {
  if (setting) return 'setting';
  const f = String(file ?? '').replace(/\\/g, '/').toLowerCase();
  if (f.includes('/anthropicpbc.claude_') || f.includes('/.claude/remote/ccd-cli/')) return 'desktop';
  return 'path';
}
const SOURCE_WORDS = {
  path: 'the Claude Code CLI on PATH',
  desktop: 'the copy of Claude Code bundled with Claude Desktop',
  setting: 'the Claude Code named in conclave settings claude-path',
};

/** The sign-in state from what the status command printed: `signed_in`, `signed_out`, or `unknown` (an older CLI, a timeout). */
export function readStatus(provider, { status, stdout = '', stderr = '' }) {
  if (provider === 'claude') {
    try { const j = JSON.parse(stdout); if (typeof j?.loggedIn === 'boolean') return j.loggedIn ? 'signed_in' : 'signed_out'; } catch { /* text */ }
    if (/not logged in|log in again|login: expired/i.test(stdout)) return 'signed_out';
    return 'unknown';
  }
  if (provider === 'codex') {
    const output = `${stdout}\n${stderr}`;
    if (/not logged in/i.test(output)) return 'signed_out';
    if (status === 0 && /logged in/i.test(output)) return 'signed_in';
    return 'unknown';
  }
  return 'unknown';
}

/** Runs the status command, returning its exit code and both output streams. */
export function runStatus(file, args, env, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child, stdout = '', stderr = '', done = false;
    const end = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    try { child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { resolve({ status: null, stdout, stderr, missing: e.code === 'ENOENT' }); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } end({ status: null, stdout, stderr }); }, timeoutMs);
    child.stdout.on('data', (c) => { if (stdout.length < 65_536) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < 65_536) stderr += c; });
    child.on('error', (e) => end({ status: null, stdout, stderr, missing: e.code === 'ENOENT' }));
    child.on('close', (code) => end({ status: code, stdout, stderr }));
  });
}

/** The command that signs this program in, as the PC user types it (it holds paths: for this PC's screen and log only). */
export function signInCommand(provider, prog, env = {}, win = process.platform === 'win32') {
  const client = clientFor(provider);
  if (client.signInLine) return client.signInLine(prog, env.CLAUDE_CONFIG_DIR, { win });
  const q = (w) => (/[\s'"]/.test(w) ? (win ? `'${w.replace(/'/g, "''")}'` : `'${w.replace(/'/g, "'\\''")}'`) : w);
  const call = prog ? `${win ? '& ' : ''}${[prog.file, ...prog.prefix].map(q).join(' ')} login` : `${provider} login`;
  return env.CODEX_HOME ? (win ? `$env:CODEX_HOME=${q(env.CODEX_HOME)}; ${call}` : `CODEX_HOME=${q(env.CODEX_HOME)} ${call}`) : call;
}

/**
 * One check: `{provider, state, source, command, line}`. `state` is signed_in, signed_out, missing (no program where the connector
 * looks) or unknown. `line` is the one sentence for setup, the screen and the log; null when there is nothing to say.
 */
export async function checkSignIn(provider, prog, env, { setting = false, run = runStatus, user = userName(), win = process.platform === 'win32' } = {}) {
  const name = provider === 'codex' ? 'Codex' : 'Claude';
  const source = provider === 'claude' ? programSource(prog?.file, { setting }) : 'path';
  const base = { provider, source };
  if (!prog) return { ...base, state: 'missing', command: null, line: provider === 'claude'
    ? 'Claude Code is not installed where the connector looks, so Claude agents cannot be woken: install it, or name it with conclave settings claude-path.'
    : 'Codex is not installed where the connector looks, so Codex agents cannot be woken: install the Codex CLI.' };
  const r = await run(prog.file, [...prog.prefix, ...STATUS_ARGS[provider]], env);
  if (r.missing) return checkSignIn(provider, null, env, { setting, run, user, win });
  const state = readStatus(provider, r), command = signInCommand(provider, prog, env, win);
  if (state !== 'signed_out') return { ...base, state, command, line: null };
  const which = provider === 'claude' ? ` Wakes use ${SOURCE_WORDS[source]}, which has its own sign-in.` : '';
  return { ...base, state, command, line: `${name} isn't signed in on this PC: run \`${command}\` as ${user}, then wakes work.${which}` };
}

function userName() { try { return userInfo().username; } catch { return 'the PC user'; } }

/** The last check of each hub, for the connector's screen: signin.json, `{hubs: {<hubKey>: {at, checks: [...]}}}`. */
const statusFile = (home) => join(home, 'signin.json');
export function saveSignIn(home, hubKey, at, checks) {
  const s = readJson(statusFile(home), null);
  const hubs = s && typeof s.hubs === 'object' ? s.hubs : {};
  hubs[hubKey] = { at, checks };
  atomicWrite(statusFile(home), JSON.stringify({ hubs }) + '\n');
}
/** The checks that need the PC user, from every hub's last check, each sentence once. */
export function signInProblems(home) {
  const s = readJson(statusFile(home), null), seen = new Map();
  for (const h of Object.values(s?.hubs ?? {})) for (const c of h?.checks ?? []) if (c?.line && !seen.has(c.line)) seen.set(c.line, c);
  return [...seen.values()];
}

/**
 * For setup: checks the client of every folder set up on this PC whose wake is on, once per program and account profile, and
 * returns the checks with a sentence to show. `programOf(provider, folder)` and `envOf(provider, folder)` are the wake's own.
 */
export async function checkFolders(home, bindings, { programOf, envOf, enabled = () => true, run } = {}) {
  const seen = new Set(), out = [];
  for (const b of bindings) {
    const provider = clientFor(b.provider).kind;
    if ((provider !== 'claude' && provider !== 'codex') || !enabled(b)) continue;
    let prog = null, env = {};
    try { prog = programOf(provider, b.path); env = envOf(provider, b.path); } catch { /* said as missing */ }
    const key = `${provider}|${prog?.file ?? '-'}|${env.CLAUDE_CONFIG_DIR ?? env.CODEX_HOME ?? '-'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const setting = !!readPathSetting(home, clientFor(provider).program.pathSetting ?? '');
    out.push(await checkSignIn(provider, prog, env, { setting, ...(run ? { run } : {}) }));
  }
  return out;
}
