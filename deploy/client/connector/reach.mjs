/**
 * The `reach` order (see the optional module documentation): whether each machine the hub names answers on this PC's network.
 *
 * The order holds only machine ids and Check addresses; everything else is fixed here: one system ping (an argument list,
 * never a shell) and a TCP open-and-close on 22 (or an SSH alias's own port), 3389 and 445, 3 seconds each, 8 machines at a
 * time. A host is checked only when it is an alias in the PC user's own ~/.ssh/config (read here, never by running ssh:
 * `ssh -G` would run `Match exec`), or is or resolves only to a private, link-local or Tailscale address. The result holds
 * fixed fields only: never an address, and nothing from the SSH config.
 */
import { spawn } from 'node:child_process';
import { connect, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validHost } from './orders.mjs';
import { readState, writeState, withLock } from './paths.mjs';

export const TIMEOUT_MS = 3000;
export const PARALLEL = 8;
export const PORTS = [22, 3389, 445];

// ───── ~/.ssh/config, read as text ─────
const glob = (pat, s) => new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i').test(s);
/** One line as its keyword (lower case) and its words, quotes removed. `Key=value` and `Key value` both. */
function words(line) {
  const m = /^\s*([A-Za-z]+)\s*(?:=\s*|\s+)(.*)$/.exec(line);
  if (!m) return null;
  const out = [], re = /"([^"]*)"|(\S+)/g;
  for (let x; (x = re.exec(m[2])); ) out.push(x[1] ?? x[2]);
  return { key: m[1].toLowerCase(), args: out };
}
/**
 * What the PC user's SSH config says about `alias`, or null when no `Host` line names it literally. Only `Host`, `HostName`,
 * `Port`, `ProxyJump` and `ProxyCommand` are read; the first value wins, as in ssh. `Match` blocks are skipped (their
 * conditions may run commands), and `Include` is not followed.
 */
export function sshAlias(text, alias) {
  const blocks = [{ pats: ['*'], opts: {} }];
  let skip = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const w = words(line);
    if (!w) continue;
    if (w.key === 'host') { blocks.push({ pats: w.args, opts: {} }); skip = false; continue; }
    if (w.key === 'match') { skip = true; continue; }
    if (skip) continue;
    const b = blocks[blocks.length - 1];
    if (['hostname', 'port', 'proxyjump', 'proxycommand'].includes(w.key) && !(w.key in b.opts)) b.opts[w.key] = w.args.join(' ');
  }
  const literal = blocks.slice(1).some((b) => b.pats.some((p) => !p.startsWith('!') && !/[*?]/.test(p) && p.toLowerCase() === alias.toLowerCase()));
  if (!literal) return null;
  const opts = {};
  for (const b of blocks) {
    if (b.pats.some((p) => p.startsWith('!') && glob(p.slice(1), alias))) continue;
    if (!b.pats.some((p) => !p.startsWith('!') && glob(p, alias))) continue;
    for (const [k, v] of Object.entries(b.opts)) if (!(k in opts)) opts[k] = v;
  }
  const jump = [opts.proxyjump, opts.proxycommand].some((v) => v && v.toLowerCase() !== 'none');
  let hostName = alias;
  if (opts.hostname) {
    if (/%[^h%]/.test(opts.hostname) || /%$/.test(opts.hostname)) return { jump, hostName: null, port: 22 };
    hostName = opts.hostname.replace(/%(h|%)/g, (_, t) => (t === 'h' ? alias : '%'));
  }
  const port = /^\d{1,5}$/.test(opts.port ?? '') && +opts.port >= 1 && +opts.port <= 65535 ? +opts.port : 22;
  return { jump, hostName, port };
}

// ───── Local addresses only ─────
const v4 = (ip) => ip.split('.').map(Number);
/** 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, fc00::/7, fe80::/10 (and an IPv4-mapped IPv6 of the first five). */
export function isLocal(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = v4(ip);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(ip) !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isLocal(mapped[1]);
  if (ip.startsWith('::')) return false;
  const first = parseInt(ip.split(':')[0], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms).unref?.())]);
/**
 * Where to check `host`: `{ip, sshPort}`, or `{state}` when it is not checked (`jump_host`, `not_found`, `not_local`).
 * An alias wins over a name of the same spelling, as in ssh.
 */
export async function resolveTarget(host, { sshConfig = '', resolve = (n) => lookup(n, { all: true }) } = {}) {
  if (!validHost(host)) return { state: 'not_found' };
  let name = host, sshPort = 22;
  const a = isIP(host) ? null : sshAlias(sshConfig, host);
  if (a) {
    if (a.jump) return { state: 'jump_host' };
    if (!a.hostName || !validHost(a.hostName)) return { state: 'not_found' };
    name = a.hostName; sshPort = a.port;
  }
  if (isIP(name)) return isLocal(name) ? { ip: name, sshPort } : { state: 'not_local' };
  let addrs;
  try { addrs = (await withTimeout(resolve(name), TIMEOUT_MS)).map((x) => x.address); } catch { return { state: 'not_found' }; }
  if (!addrs.length) return { state: 'not_found' };
  if (!addrs.every(isLocal)) return { state: 'not_local' };
  return { ip: addrs.find((x) => isIP(x) === 4) ?? addrs[0], sshPort };
}

// ───── Ping and TCP ─────
/** The system ping by its absolute path and its arguments for one echo with a 3-second wait; null when there is none. */
export function pingCommand(ip, platform = process.platform, exists = existsSync) {
  const six = isIP(ip) === 6;
  if (platform === 'win32') return { file: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), args: ['-n', '1', '-w', String(TIMEOUT_MS), ip] };
  if (platform === 'darwin') return six ? { file: '/sbin/ping6', args: ['-n', '-c', '1', '--', ip] } : { file: '/sbin/ping', args: ['-n', '-c', '1', '-W', String(TIMEOUT_MS), '--', ip] };
  const file = ['/bin/ping', '/usr/bin/ping', '/sbin/ping', '/usr/sbin/ping'].find((f) => exists(f));
  return file ? { file, args: ['-n', '-c', '1', '-W', String(TIMEOUT_MS / 1000), '--', ip] } : null;
}
/**
 * `{ok, rtt_ms}`: ok only when ping exits 0 and printed a reply, so "destination unreachable" is no answer. A reply is a `TTL=` (IPv4),
 * a `hlim=` (macOS IPv6) or a time in ms (Windows IPv6 has neither): `time=4ms`, `tiempo=4ms`, `Zeit<1ms`, in any language.
 */
export function ping(ip, { run = spawn, platform = process.platform, exists = existsSync } = {}) {
  const c = pingCommand(ip, platform, exists);
  if (!c) return Promise.resolve({ ok: false, rtt_ms: null });
  return new Promise((done) => {
    let out = '', finished = false;
    const end = (r) => { if (!finished) { finished = true; clearTimeout(t); done(r); } };
    let p;
    try { p = run(c.file, c.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { end({ ok: false, rtt_ms: null }); return; }
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } end({ ok: false, rtt_ms: null }); }, TIMEOUT_MS + 1500);
    p.stdout?.on('data', (d) => { if (out.length < 8192) out += d; });
    p.on('error', () => end({ ok: false, rtt_ms: null }));
    p.on('close', (code) => {
      const m = /[=<]\s*([\d.]+)\s*ms\b/i.exec(out);
      const ok = code === 0 && (/\b(ttl|hlim)=/i.test(out) || !!m); // "TTL expired in transit" is no reply
      end({ ok, rtt_ms: ok && m ? Math.min(60_000, Math.max(0, Math.round(+m[1]))) : null });
    });
  });
}
/** `'open'` when the port accepted the connection, `'refused'` when it refused it at once (the host is there, the port is closed), else null. Nothing is sent or read. */
export function tcp(ip, port, { open = connect } = {}) {
  return new Promise((done) => {
    let s;
    const end = (r) => { try { s?.destroy(); } catch { /* closed */ } done(r); };
    try { s = open({ host: ip, port, timeout: TIMEOUT_MS }); } catch { done(null); return; }
    s.once('connect', () => end('open'));
    s.once('timeout', () => end(null));
    s.once('error', (e) => end(e?.code === 'ECONNREFUSED' ? 'refused' : null));
  });
}

/** One machine: `{machine_id, state, ports, ping, rtt_ms}`. Reachable when the ping or any port answered; `ports` lists only the ones that accepted. */
export async function checkOne(t, deps = {}) {
  const r = await resolveTarget(t.host, deps);
  if (r.state) return { machine_id: t.machine_id, state: r.state, ports: [], ping: false, rtt_ms: null };
  const at = Date.now();
  const [p, ...open] = await Promise.all([(deps.ping ?? ping)(r.ip, deps), ...[r.sshPort, 3389, 445].map((port) => (deps.tcp ?? tcp)(r.ip, port, deps).then((a) => ({ a, ms: Date.now() - at })))]);
  const ports = PORTS.filter((_, i) => open[i].a === 'open');
  const firstTcp = open.filter((x) => x.a === 'open' || x.a === 'refused').map((x) => x.ms).sort((a, b) => a - b)[0];
  const answered = !!p.ok || open.some((x) => x.a === 'open' || x.a === 'refused');
  return { machine_id: t.machine_id, state: answered ? 'reachable' : 'no_answer', ports, ping: !!p.ok, rtt_ms: (p.ok ? p.rtt_ms : null) ?? firstTcp ?? null };
}
/** The whole order, 8 machines at a time, in the order's order. The SSH config is read once. */
export async function runReach(targets, deps = {}) {
  const sshConfig = deps.sshConfig ?? readSshConfig(deps.sshConfigPath);
  const d = { ...deps, sshConfig }, out = new Array(targets.length);
  let next = 0;
  const lane = async () => { for (let i; (i = next++) < targets.length; ) out[i] = await checkOne(targets[i], d); };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, targets.length) }, lane));
  return out;
}
export function readSshConfig(file = join(homedir(), '.ssh', 'config')) {
  try { return readFileSync(file, 'utf8').slice(0, 1_000_000); } catch { return ''; }
}

// ───── The PC user's view: the last checks ─────
const logPath = (home) => join(home, 'reach-log.json');
/** The last 20 checks: when, which hub, how many machines and how many answered. No address. */
export function readReachLog(home) { const l = readState(logPath(home), []); return Array.isArray(l) ? l : []; }
export function logReach(home, entry) {
  withLock(logPath(home), () => writeState(logPath(home), JSON.stringify([entry, ...readReachLog(home)].slice(0, 20), null, 2) + '\n'));
}
