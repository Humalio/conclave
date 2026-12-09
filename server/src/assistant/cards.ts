/**
 * Cards (docs/assistant.md, "Cards"): a call of a confirm route does nothing until the operator confirms it in the
 * console. A card works once, for 24 hours, and only while what it changes still reads as it did when it was made.
 */
import { attribution } from '../audit/attribution.js';
import type { Actor } from '../audit/audit.js';
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import { randomToken, sha256Hex } from '../util/crypto.js';
import { Assistant, ASSISTANT_LIMITS, type RequestRow, type RoleRow } from './assistant.js';
import { methodOf, paramsOf, type Matched, type Operator } from './changes.js';
import { cardThings, withRecorded, type Thing } from './things.js';

export interface CardRow {
  id: string; request_id: string; role_id: string; agent_id: string; route: string; method: string; url: string; body: string | null; summary: string; state_hash: string;
  created_at: number; expires_at: number; status: 'open' | 'confirming' | 'confirmed' | 'declined' | 'withdrawn' | 'expired' | 'failed';
  decided_at: number | null; decided_by: string | null; outcome: string | null;
  /** What it acted on, by name, when it was made (JSON); null on a card from before this was recorded. */
  things: string | null;
}

type Params = Record<string, string>;
/** What a confirm route changes, as rows: the first query has to find something when `need` is set. */
export interface CardState { need: boolean; queries: (p: Params, body: Record<string, unknown>, query: URLSearchParams) => [string, ...string[]][] }

const cardRow = (sql: string, ...names: string[]): CardState => ({ need: true, queries: (p) => [[sql, ...names.map((n) => p[n]!)]] });
const setting = (like: string): CardState => ({ need: false, queries: () => [['SELECT key, value FROM system_settings WHERE key LIKE ? ORDER BY key', like]] });
export const CARD_STATES: Readonly<Record<string, CardState>> = {
  'PUT /api/agent-owners/enforcement': setting('agent_owner.%'),
  'PUT /api/connector/auto-approve': setting('connector.auto_approve'),
  'POST /api/connector/versions/:version/approve': cardRow('SELECT * FROM connector_versions WHERE version=?', 'version'),
  'POST /api/directive-reports/:id/adopt': { need: true, queries: (p, b) => [
    ['SELECT * FROM directive_reports WHERE id=?', p['id']!],
    ...(typeof b['directive_id'] === 'string' ? [['SELECT status, version FROM directives WHERE id=?', b['directive_id']] as [string, string]] : []),
  ] },
  'DELETE /api/feedback/:id': cardRow('SELECT * FROM feedback_reports WHERE id=?', 'id'),
  // Taking a library item off a scope, or giving it back where it was kept off, changes what agents are told (docs/agent-library.md).
  'DELETE /api/library/:id/assignments/:assignmentId': { need: true, queries: (p) => [
    ['SELECT * FROM library_assignments WHERE id=? AND item_id=? AND removed_at IS NULL', p['assignmentId']!, p['id']!], ['SELECT status, version FROM library_items WHERE id=?', p['id']!],
  ] },
  'DELETE /api/library/:id/exemptions/:exemptionId': { need: true, queries: (p) => [
    ['SELECT * FROM library_exemptions WHERE id=? AND item_id=? AND removed_at IS NULL', p['exemptionId']!, p['id']!], ['SELECT status, version FROM library_items WHERE id=?', p['id']!],
  ] },
  'POST /api/lockdown': setting('emergency.%'),
  'POST /api/onboarding/:id/approve': cardRow('SELECT state, version, body, approved_body, team_id, proposal_id FROM onboarding_requests WHERE id=?', 'id'),
  'POST /api/pairings/:id/keep': cardRow('SELECT * FROM connector_pairings WHERE id=?', 'id'),
  'POST /api/pcs/:id/folders/:path/approve': cardRow('SELECT * FROM machine_folders WHERE machine_id=? AND path=?', 'id', 'path'),
  'DELETE /api/projects/:id': { need: true, queries: (p) => [
    ['SELECT * FROM projects WHERE id=?', p['id']!], ['SELECT id, status FROM teams WHERE project_id=? ORDER BY id', p['id']!],
  ] },
  'PUT /api/projects/:id/walls': { need: true, queries: (p) => [
    ['SELECT walls, status, single_team FROM projects WHERE id=?', p['id']!], ['SELECT id, status FROM teams WHERE project_id=? ORDER BY id', p['id']!],
  ] },
  'POST /api/recruits/:id/approve': cardRow('SELECT * FROM recruit_requests WHERE id=?', 'id'),
  'POST /api/requests/:id/approve': cardRow('SELECT * FROM access_requests WHERE id=?', 'id'),
  'DELETE /api/shares/:id': { need: true, queries: (p) => [
    ['SELECT * FROM shares WHERE id=?', p['id']!], ['SELECT version, status FROM share_versions WHERE share_id=? ORDER BY version', p['id']!],
  ] },
  'DELETE /api/vault/files': { need: true, queries: (_p, _b, q) => [
    ['SELECT current_revision, deleted_at FROM files WHERE path=?', (q.get('path') ?? '').replace(/^(path:)?\/*/, '')],
  ] },
};

const INTERRUPTED = 'The hub restarted while running this; check whether it took effect.';

export class Cards {
  private readonly db: Db;
  constructor(private readonly a: Assistant) {
    this.db = a.db;
    a.onEnd((r) => this.withdraw(r.id));
  }

  get(id: string): CardRow | null { return (this.db.prepare('SELECT * FROM assistant_cards WHERE id=?').get(id) as unknown as CardRow) ?? null; }
  /** Cards that still wait on the operator. */
  open(): CardRow[] { return this.db.prepare("SELECT * FROM assistant_cards WHERE status='open' AND expires_at>? ORDER BY created_at, rowid").all(this.a.clock()) as unknown as CardRow[]; }
  /** Open cards first, then the latest decided ones. */
  list(limit = 50): CardRow[] {
    return this.db.prepare("SELECT * FROM assistant_cards ORDER BY (status='open') DESC, created_at DESC, rowid DESC LIMIT ?").all(limit) as unknown as CardRow[];
  }
  forRequest(id: string): CardRow[] { return this.db.prepare('SELECT * FROM assistant_cards WHERE request_id=? ORDER BY created_at, rowid').all(id) as unknown as CardRow[]; }
  view(c: CardRow) {
    const q = this.a.request(c.request_id), body = c.body === null ? null : (JSON.parse(c.body) as unknown);
    const things = withRecorded(cardThings(this.db, c.route, c.url, body, this.a.contributions.assistantThings), c.things === null ? [] : (JSON.parse(c.things) as Thing[]));
    return { id: c.id, request_id: c.request_id, request_text: q?.text ?? null, agent_id: c.agent_id, route: c.route, method: c.method, url: c.url,
      body, things, summary: c.summary, created_at: c.created_at, expires_at: c.expires_at,
      status: c.status === 'open' && c.expires_at <= this.a.clock() ? 'expired' : c.status, decided_at: c.decided_at, outcome: c.outcome };
  }

  /** A fingerprint of what the call changes now. */
  private stateOf(route: string, url: string, body: Record<string, unknown>): string {
    const s = CARD_STATES[route] ?? this.a.contributions.assistantCardStates[route];
    if (!s) throw new KeyError('denied', `${route} is not open to the Assistant.`);
    const u = new URL(url, 'http://hub');
    const found = s.queries(paramsOf(route, u.pathname), body, u.searchParams).map(([sql, ...args]) => this.db.prepare(sql).all(...args));
    if (s.need && !found[0]!.length) throw new KeyError('not_found', 'There is nothing at that address to change.');
    return sha256Hex(JSON.stringify(found, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64') : (v as unknown))));
  }

  make(r: RoleRow, q: RequestRow, to: Matched, body: Record<string, unknown> | undefined, summary: string): CardRow {
    const now = this.a.clock();
    this.expire();
    if (this.open().length >= ASSISTANT_LIMITS.openCards) throw new KeyError('rate_limited', `${ASSISTANT_LIMITS.openCards} cards already wait on the operator. Ask them to confirm or decline some first.`);
    const hash = this.stateOf(to.key, to.url, body ?? {});
    this.a.spend(q);
    const id = `card_${randomToken(10)}`;
    this.db.prepare('INSERT INTO assistant_cards(id,request_id,role_id,agent_id,route,method,url,body,summary,state_hash,created_at,expires_at,things) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, q.id, r.id, r.agent_id, to.key, methodOf(to.key), to.url, body === undefined ? null : JSON.stringify(body), summary, hash, now, now + ASSISTANT_LIMITS.cardMs,
        JSON.stringify(cardThings(this.db, to.key, to.url, body, this.a.contributions.assistantThings)));
    this.a.audit.event({ kind: 'agent', id: r.agent_id }, 'assistant.card', { kind: 'assistant_card', id }, { route: to.key, summary, ...this.a.details(q) });
    return this.get(id)!;
  }

  private settle(id: string, status: CardRow['status'], by: string | null, outcome: string | null): void {
    this.db.prepare("UPDATE assistant_cards SET status=?, decided_at=?, decided_by=?, outcome=? WHERE id=? AND status IN ('open','confirming')").run(status, this.a.clock(), by, outcome, id);
  }
  private mustOpen(id: string): CardRow {
    const c = this.get(id);
    if (!c) throw new KeyError('not_found', 'No such card.');
    if (c.status === 'open' && c.expires_at <= this.a.clock()) { this.settle(id, 'expired', null, null); throw new KeyError('invalid_state', 'This card is older than 24 hours. Ask the Assistant again.'); }
    if (c.status !== 'open') throw new KeyError('invalid_state', c.status === 'expired' ? 'This card is older than 24 hours. Ask the Assistant again.' : `This card is ${c.status === 'confirming' ? 'being run' : c.status}: a card works once.`);
    return c;
  }

  /** The operator confirms: the call runs with their own console session, so its answer goes to their screen only. */
  async confirm(id: string, op: Operator): Promise<{ card: CardRow; result: unknown }> {
    const c = this.mustOpen(id);
    const r = this.a.current();
    if (!r || r.id !== c.role_id) { this.settle(id, 'withdrawn', null, 'The Assistant role ended.'); throw new KeyError('invalid_state', 'The Assistant role this card was made under ended, so it was withdrawn.'); }
    if (!this.db.prepare("UPDATE assistant_cards SET status='confirming' WHERE id=? AND status='open'").run(id).changes) throw new KeyError('conflict', 'This card is being run.');
    const fail = (why: string) => { this.settle(id, 'failed', op.adminId, why); return why; };
    const body = c.body === null ? undefined : (JSON.parse(c.body) as Record<string, unknown>);
    let hash: string | null = null;
    try { hash = this.stateOf(c.route, c.url, body ?? {}); } catch (e) { if (!(e instanceof KeyError)) { fail('The hub could not check this card.'); throw e; } }
    if (hash !== c.state_hash) throw new KeyError('conflict', fail('What it changes has changed since the card was made, so nothing was done. Ask the Assistant again.'));
    const q = this.a.request(c.request_id)!;
    let res;
    try {
      res = await attribution.run({ operatorId: op.adminId, agentId: c.agent_id, details: this.a.details(q, { card: c.id, confirmed_by: op.adminId }) },
        async () => await this.a.send_(c.method, c.url, op.headers, body));
    } catch (e) { fail(INTERRUPTED.replace('The hub restarted', 'Something failed')); throw e; }
    if (res.status >= 400) { const e = Assistant.refusal(res); fail(e.message); throw e; }
    this.settle(id, 'confirmed', op.adminId, null);
    this.a.audit.event(op.actor, 'assistant.card_confirm', { kind: 'assistant_card', id }, { route: c.route, summary: c.summary, request: c.request_id, agent: c.agent_id });
    return { card: this.get(id)!, result: res.json };
  }

  decline(id: string, op: { actor: Actor; adminId: string }): CardRow {
    const c = this.mustOpen(id);
    this.settle(id, 'declined', op.adminId, null);
    this.a.audit.event(op.actor, 'assistant.card_decline', { kind: 'assistant_card', id }, { route: c.route, summary: c.summary, request: c.request_id, agent: c.agent_id });
    return this.get(id)!;
  }

  expire(): void { this.db.prepare("UPDATE assistant_cards SET status='expired', decided_at=? WHERE status='open' AND expires_at<=?").run(this.a.clock(), this.a.clock()); }
  failInterrupted(): void { this.db.prepare("UPDATE assistant_cards SET status='failed', outcome=? WHERE status='confirming'").run(INTERRUPTED); }
  private withdraw(roleId: string): void {
    this.db.prepare("UPDATE assistant_cards SET status='withdrawn', decided_at=?, outcome='The Assistant role ended.' WHERE role_id=? AND status='open'").run(this.a.clock(), roleId);
  }
}
