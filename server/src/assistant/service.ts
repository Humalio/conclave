/**
 * The Assistant as the hub holds it (docs/assistant.md): its role and requests, changes, cards and new PCs together, with
 * what the agent's tools and the operator's console ask of them.
 */
import type { Directives } from '../directives/directives.js';
import type { Library } from '../library/library.js';
import type { UndoKit } from './undo.js';
import { KeyError } from '../keys/keys.js';
import { Assistant, ASSISTANT_LIMITS, type AssistantDeps, type RequestRow, type RoleRow } from './assistant.js';
import { Cards } from './cards.js';
import { Changes, patternOf } from './changes.js';
import { explainDirectives } from './explain.js';
import { Onboarding } from './onboarding.js';
import { assistantRead, flushReads } from './read.js';
import { withoutSecrets } from './redact.js';

/** What a call may send, for the routes it changes; shown by assistant_routes. */
const SENDS: Readonly<Record<string, string>> = {
  'POST /api/directives': 'title, body, scope {kind: hub|project|team|role|agent, ref; a role is "team_id|role"}, category?, tags?',
  'PATCH /api/directives/:id': 'any of title, body, scope, category, tags, minor, note',
  'POST /api/directives/:id/retire': 'note?',
  'POST /api/directives/:id/exemptions': 'target_kind (agent|team|project), target_ref, note?',
  'DELETE /api/directives/:id/exemptions/:exemptionId': 'no body',
  'POST /api/projects': 'key, name, kind? (implementation|research), single_team?, parent_id?, keywords?',
  'PATCH /api/projects/:id': 'any of name, kind, status, parent_id, single_team, lead_team_id, external_systems, status_meanings, keywords',
  'POST /api/teams': 'name, goal, members [{agent_id, role: coordinator|worker|reviewer|stakeholder}], project_id?, more_teams?, keywords?, lease_minutes?, max_review_rounds?, stall_minutes?',
  'PATCH /api/teams/:id': 'any of name, keywords, lease_minutes, max_review_rounds, stall_minutes, close_on_approve, feedback_nudge, wake_all',
  'POST /api/teams/:id/pause': 'reason?, until? (epoch ms)',
  'POST /api/teams/:id/resume': 'no body',
  'POST /api/pcs/add': 'use assistant_onboarding',
};

export interface ChangeAsk { request_id: string; method: string; path: string; body?: Record<string, unknown>; summary: string }

export class AssistantService {
  readonly core: Assistant; readonly changes: Changes; readonly cards: Cards; readonly onboarding: Onboarding;
  private readonly directives: Directives;
  private readonly kit: UndoKit;
  private running: Promise<void> | null = null;

  /** The agent library, built after the Assistant (app.ts): its routes are undone through it. */
  setLibrary(library: Library): void { this.kit.library = library; }

  constructor(d: AssistantDeps & { directives: Directives }) {
    this.directives = d.directives;
    this.core = new Assistant(d);
    this.kit = { db: d.db, directives: d.directives };
    this.changes = new Changes(this.core, this.kit);
    this.cards = new Cards(this.core);
    this.onboarding = new Onboarding(this.core, this.changes);
    // What a restart cut off.
    this.changes.failInterrupted();
    this.cards.failInterrupted();
  }

  /** The module was switched off: held changes are cancelled and open requests voided, so nothing asked before happens later. */
  switchedOff(): void {
    this.changes.cancelHeld('The Assistant module was switched off.');
    this.core.voidRequests();
  }

  /** Whether the agent holds the role now: its tools are listed only then. */
  offers(agentId: string): boolean { return this.core.offers(agentId); }

  /** Apply the held changes that are due, expire cards and prompts, and record the reads. One round at a time. */
  upkeep(): Promise<void> {
    return (this.running ??= (async () => {
      this.core.current(); // ends a role that lapsed
      flushReads(this.core);
      await this.changes.releaseDue();
      this.cards.expire();
      this.onboarding.purge();
    })().finally(() => { this.running = null; }));
  }

  // ───── what the holder's tools ask ─────
  private requestView(q: RequestRow) {
    return { id: q.id, conversation_id: q.conversation_id, text: q.text, allow_changes: !!q.allow_changes, sent_at: q.created_at, usable_until: this.core.until(q), changes_left: q.allow_changes ? ASSISTANT_LIMITS.requestChanges - q.changes : 0,
      replies: (this.core.db.prepare('SELECT COUNT(*) n FROM assistant_replies WHERE request_id=?').get(q.id) as { n: number }).n };
  }
  /** The holder's open requests (now received), its cards that wait and its latest changes. */
  requests(agentId: string) {
    const r = this.core.require(agentId);
    return { role_until: r.expires_at, requests: this.core.open(r).map((q) => this.requestView(q)),
      open_cards: this.cards.open().filter((c) => c.role_id === r.id).map((c) => ({ id: c.id, request_id: c.request_id, summary: c.summary, expires_at: c.expires_at })),
      recent_changes: this.changes.recent(r.id).map((c) => ({ id: c.id, request_id: c.request_id, route: c.route, summary: c.summary, status: c.status, target: c.target, apply_at: c.status === 'held' ? c.release_at : null, note: c.note })) };
  }

  /** The routes the Assistant may use, filtered by words. */
  routes(agentId: string, q?: string) {
    this.core.require(agentId);
    const words = (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const rows = this.core.tagged().filter(([, t]) => t !== 'never').map(([route, tag]) => ({ route, tag, ...(SENDS[route] ? { sends: SENDS[route] } : {}) }))
      .filter((x) => words.every((w) => `${x.route} ${x.tag}`.toLowerCase().includes(w)))
      .sort((a, b) => patternOf(a.route).localeCompare(patternOf(b.route)) || a.route.localeCompare(b.route));
    return { routes: rows };
  }

  read(agentId: string, o: { path: string; method?: 'GET' | 'POST'; body?: unknown; offset?: number; request_id?: string }) {
    return assistantRead(this.core, this.core.require(agentId), o);
  }

  explain(agentId: string, a: { agent?: string; team?: string; project?: string }) {
    this.core.require(agentId);
    return withoutSecrets(explainDirectives({ db: this.core.db, directives: this.directives }, a)) as ReturnType<typeof explainDirectives>;
  }

  /** A change with Undo, or a card, by what the route is tagged. */
  async change(agentId: string, a: ChangeAsk) {
    const r = this.core.require(agentId);
    const to = this.core.route(a.method.toUpperCase(), a.path);
    if (to.tag === 'never') throw new KeyError('denied', `${to.key} is not open to the Assistant. assistant_routes lists what is; the operator does the rest in the console.`);
    if (to.tag === 'read' || to.tag === 'read_request') throw new KeyError('invalid_argument', `${to.key} only reads: use assistant_read.`);
    if (to.key === 'POST /api/pcs/add') throw new KeyError('invalid_argument', 'Adding a PC gives a prompt only the operator may see: use assistant_onboarding.');
    const q = this.core.cite(r, a.request_id, true);
    const summary = a.summary.trim().slice(0, 300);
    if (!summary) throw new KeyError('invalid_argument', 'Say in summary what the change does: the operator reads it.');
    if (to.tag === 'confirm') {
      const card = this.cards.make(r, q, to, a.body, summary);
      return { card: { id: card.id, expires_at: card.expires_at }, note: 'Nothing happened yet: the operator confirms this card in the console. Tell them what it does.' };
    }
    const { change } = await this.changes.make(r, q, to, a.body ?? {}, summary);
    return { change: { id: change.id, status: change.status, target: change.target, apply_at: change.release_at },
      note: change.status === 'held' ? 'Held: nothing agents read has changed yet. It applies in 10 minutes, or when the operator presses Apply now; the operator can undo it.' : 'Done. The operator can undo it in the console.' };
  }

  async addPc(agentId: string, a: { request_id: string; name: string; description?: string; relay_id?: string }) {
    const r = this.core.require(agentId);
    return this.onboarding.addPc(r, this.core.cite(r, a.request_id, true), a);
  }

  reply(agentId: string, requestId: string, text: string) {
    const r: RoleRow = this.core.require(agentId);
    return { reply_id: this.core.reply(r, requestId, text) };
  }
}
