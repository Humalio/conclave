/**
 * How the hub calls its own admin routes for the Assistant (docs/assistant.md, "How a call is made"). The call is a
 * request injected into the same server, marked with a pass the hub made for exactly that method and address. The admin
 * routes' auth step accepts a pass once, instead of a console session; nobody outside the process can make one.
 */
import { randomBytes } from 'node:crypto';
import { KeyError } from '../keys/keys.js';

export const PASS_HEADER = 'x-conclave-assistant';
const PASS_MS = 60_000;

export interface Pass {
  method: string;
  url: string;
  /** The route the address was matched to; the server's own match has to be this one. */
  pattern: string;
  /** The administrator the call runs as. */
  adminId: string;
  until: number;
}

export class Passes {
  private readonly open = new Map<string, Pass>();
  constructor(private readonly now: () => number) {}

  issue(p: Omit<Pass, 'until'>): string {
    const now = this.now();
    for (const [t, x] of this.open) if (x.until < now) this.open.delete(t);
    const token = randomBytes(24).toString('base64url');
    this.open.set(token, { ...p, until: now + PASS_MS });
    return token;
  }

  /** The pass behind this header, for this method and address only. It is gone after one look, whatever the answer. */
  take(token: string, method: string, url: string): Pass | null {
    const p = this.open.get(token);
    this.open.delete(token);
    return p && p.until >= this.now() && p.method === method && p.url === url ? p : null;
  }
}

export interface Address {
  /** The path and query as the server will see them. */
  url: string;
  pathname: string;
}

const bad = (why: string) => new KeyError('invalid_argument', `Not a path of this hub's console routes: ${why}`);
const CONTROL = /[\u0000-\u001f\u007f]/;

/** An address the Assistant may ask for: a plain path under /api/ with an optional query. Anything that could be read two ways is refused. */
export function parseAddress(path: string): Address {
  if (typeof path !== 'string' || !path.startsWith('/api/')) throw bad('it starts with /api/.');
  if (CONTROL.test(path) || path.includes('#') || path.includes(' ')) throw bad('no spaces, # or control characters (percent-encode them).');
  const raw = path.split('?', 1)[0]!;
  if (raw.includes('\\') || raw.includes('//')) throw bad('no backslashes or doubled slashes.');
  for (const s of raw.split('/')) {
    let d: string;
    try { d = decodeURIComponent(s); } catch { throw bad('the percent-encoding is broken.'); }
    if (d === '.' || d === '..' || CONTROL.test(d)) throw bad('no . or .. segments.');
  }
  const u = new URL(path, 'http://hub');
  return { url: u.pathname + u.search, pathname: u.pathname };
}

/**
 * The tagged route an address names, as "METHOD /api/pattern", or null. A fixed segment wins over a parameter, as in the
 * server's own router.
 */
export function matchRoute(method: string, pathname: string, keys: Iterable<string>): string | null {
  const parts = pathname.split('/');
  let best: { key: string; rank: string } | null = null;
  for (const key of keys) {
    const at = key.indexOf(' ');
    if (key.slice(0, at) !== method) continue;
    const pat = key.slice(at + 1).split('/');
    if (pat.length !== parts.length) continue;
    if (!pat.every((s, i) => (s.startsWith(':') ? parts[i] !== '' : s === parts[i]))) continue;
    const rank = pat.map((s) => (s.startsWith(':') ? '0' : '1')).join('');
    if (!best || rank > best.rank) best = { key, rank };
  }
  return best?.key ?? null;
}
