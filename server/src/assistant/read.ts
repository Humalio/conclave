/** How the Assistant reads (docs/assistant.md, "Reading"): capped pages without secrets, counted, and bulk or content reads only with a request. */
import type { Assistant, RoleRow } from './assistant.js';
import { ASSISTANT_LIMITS } from './assistant.js';
import { KeyError } from '../keys/keys.js';
import { withoutSecrets } from './redact.js';

const HOUR = 3_600_000;
const KEEP_READS_MS = 30 * 24 * HOUR;
const TEXT = /^(text\/|application\/(json|x-ndjson|ndjson|csv|xml|yaml|x-yaml|markdown|javascript))/i;

export interface ReadResult {
  route: string; status: number; text: string; offset: number; total: number;
  /** The offset that reads on; null at the end. */
  next: number | null;
}

export async function assistantRead(a: Assistant, r: RoleRow, o: { path: string; method?: 'GET' | 'POST'; body?: unknown; offset?: number; request_id?: string }): Promise<ReadResult> {
  const method = o.method ?? 'GET';
  const to = a.route(method, o.path);
  if (to.tag === 'undo' || to.tag === 'confirm') throw new KeyError('invalid_argument', `${to.key} changes something: use assistant_change.`);
  if (to.tag === 'never') throw new KeyError('denied', `${to.key} is not open to the Assistant. assistant_routes lists what is; the operator does the rest in the console.`);
  const q = to.tag === 'read_request' ? a.cite(r, o.request_id, false) : null;
  const res = await a.call(r, { method, url: to.url, pattern: to.key.slice(to.key.indexOf(' ') + 1), body: o.body, ...(q ? { details: a.details(q) } : {}) });
  if (res.status >= 400) throw (res.json ? (a.constructor as typeof Assistant).refusal(res) : new KeyError('invalid_argument', `The hub refused the read (${res.status}).`));
  const hour = Math.floor(a.clock() / HOUR);
  a.db.prepare('INSERT INTO assistant_reads(hour,role_id,agent_id,route,n) VALUES (?,?,?,?,1) ON CONFLICT(hour,agent_id,route) DO UPDATE SET n=n+1, flushed=0')
    .run(hour, r.id, r.agent_id, to.key);
  if (q) a.audit.event({ kind: 'agent', id: r.agent_id }, 'assistant.read', { kind: 'route', id: to.key }, { url: to.url, ...a.details(q) });
  const all = readable(res);
  const offset = Math.max(0, Math.min(o.offset ?? 0, all.length));
  const text = all.slice(offset, offset + ASSISTANT_LIMITS.readChars);
  return { route: to.key, status: res.status, text, offset, total: all.length, next: offset + text.length < all.length ? offset + text.length : null };
}

/** The answer as the agent may see it: JSON and text without secrets; anything else is not shown. */
function readable(res: { text: string; contentType: string; json: unknown }): string {
  if (res.json !== undefined) return JSON.stringify(withoutSecrets(res.json));
  if (TEXT.test(res.contentType) && !res.text.includes('\u0000')) return String(withoutSecrets(res.text));
  return '(The answer is a file that is not text, so it is not shown.)';
}

/** Write each finished hour's read counts to the audit, once. */
export function flushReads(a: Assistant): void {
  const hour = Math.floor(a.clock() / HOUR);
  const rows = a.db.prepare(`SELECT x.hour, x.agent_id, x.route, x.n, o.granted_by FROM assistant_reads x LEFT JOIN assistant_roles o ON o.id=x.role_id
      WHERE x.flushed=0 AND x.hour<? ORDER BY x.hour, x.agent_id, x.route`).all(hour) as { hour: number; agent_id: string; route: string; n: number; granted_by: string | null }[];
  const groups = new Map<string, typeof rows>();
  for (const x of rows) { const k = `${x.hour}|${x.agent_id}`; const l = groups.get(k) ?? []; l.push(x); groups.set(k, l); }
  for (const l of groups.values()) {
    const first = l[0]!;
    // An audit event keeps 20 entries of a list, so a busy hour takes several.
    for (let i = 0; i < l.length; i += 20) {
      const part = l.slice(i, i + 20);
      a.audit.event({ kind: 'agent', id: first.agent_id }, 'assistant.reads', { kind: 'agent', id: first.agent_id },
        { hour: new Date(first.hour * HOUR).toISOString(), reads: part.reduce((n, x) => n + x.n, 0), routes: part.map((x) => `${x.route} × ${x.n}`), on_behalf_of: 'operator', operator: first.granted_by });
    }
    a.db.prepare('UPDATE assistant_reads SET flushed=1 WHERE hour=? AND agent_id=?').run(first.hour, first.agent_id);
  }
  a.db.prepare('DELETE FROM assistant_reads WHERE flushed=1 AND hour<?').run(hour - KEEP_READS_MS / HOUR);
}
