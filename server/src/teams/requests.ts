/**
 * Requests (docs/workflow-reference.md, "Requests"): one thing the operator asks one agent of a team. The request holds who
 * was asked, the operator's words and whether the operator closed or reopened it; everything that answers it is an existing
 * hub object carrying `request_id` (a task, a team question, a coordinator report) or a short reply (`request_replies`).
 * Its state is worked out from those links on every read, never stored by hand.
 */
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Teams, Who, DeliveryVia } from './teams.js';
import { tx } from '../db/db.js';
import { randomToken } from '../util/crypto.js';
import { KeyError } from '../keys/keys.js';

export type RequestState = 'waiting' | 'sent' | 'seen' | 'working' | 'needs_you' | 'done';
export const REQUEST_STATES: readonly RequestState[] = ['waiting', 'sent', 'seen', 'working', 'needs_you', 'done'];
/** What the operator asked an agent, as the console and the tools show it. */
export interface RequestView {
  id: string; team_id: string; team_name: string | null; project_id: string | null; agent_id: string; agent_label: string | null;
  text: string; author: 'operator'; created_at: number; updated_at: number; closed_at: number | null; closed_by: string | null; reopened_at: number | null;
  /** The operator took it out of the list (migration 0242); a flag, never a delete. */
  dismissed_at: number | null;
  state: RequestState; reason: string | null; done_by: 'final_reply' | 'closed' | 'tasks_done' | null; done_at: number | null; last_item_at: number;
  /** Where its wake went on the agent's PC, while nothing else has happened yet (Teams.requestReach): the console's "where it went" line. */
  via: DeliveryVia | null;
  needs_you: { decision_id: string; question: string; options: { key: string; label: string }[]; recommended: string | null; status: string; options_version: number; allows_text: boolean;
    /** A relayed question (status relayed): what the coordinator recorded as the operator's answer, for Confirm or Overturn. */
    relayed: { option: string | null; option_label: string | null; text: string | null; source: string | null; by: string | null; by_label: string | null; at: number | null } | null }[];
}
/** One thing that links back to a request, oldest first. */
export interface RequestItem {
  type: 'task' | 'question' | 'report' | 'reply'; id: string; title: string; status: string; created_at: number; updated_at: number;
  assignee?: string | null; assignee_label?: string | null; phase?: string | null; health?: string | null; text?: string; final?: boolean; agent_id?: string; agent_label?: string | null;
}
interface RequestRow { id: string; project_id: string | null; team_id: string; agent_id: string; author: string; text: string; created_at: number; updated_at: number; closed_at: number | null; closed_by: string | null; reopened_at: number | null; dismissed_at?: number | null; dismissed_by?: string | null }
interface RequestActivity extends Pick<RequestRow, 'id' | 'team_id' | 'agent_id' | 'created_at' | 'updated_at' | 'closed_at' | 'reopened_at'> {
  last_item_at: number | null;
  last_created_at: number | null;
  open_task: number | null;
  open_question: number | null;
  done_task_at: number | null;
  recent_done_task_at: number | null;
  recent_answer_at: number | null;
  final_reply_at: number | null;
}
type RequestStatus = Pick<RequestView, 'state' | 'reason' | 'done_by' | 'done_at' | 'last_item_at' | 'via'>;

const MAX_TEXT = 4000;
/** Items per request in the list (the latest); the request itself carries all of them. */
const LIST_ITEMS = 12;
const fail = (code: string, msg: string) => new KeyError(code as never, msg);
const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

export class Requests {
  constructor(private db: Db, private keys: Keys, private teams: Teams, private audit: Audit, private now: () => number = Date.now) {}

  private row(id: string): RequestRow | undefined { return this.db.prepare('SELECT * FROM requests WHERE id=?').get(id) as unknown as RequestRow | undefined; }
  private must(id: string): RequestRow { const r = this.row(id); if (!r) throw fail('not_found', 'request not found'); return r; }
  private label(agentId: string): string | null { return this.keys.agent(agentId)?.label ?? null; }

  /** The operator asks: the recipient (the team's coordinator unless another member is named) is woken at once with the words. */
  create(a: { team_id: string; agent_id?: string; text: string }, actor: Actor): RequestView {
    const team = this.teams.team(a.team_id);
    if (!team) throw fail('not_found', 'team not found');
    if (team.status !== 'running' && team.status !== 'paused') throw fail('invalid_state', 'A request goes to a running or paused team: start this team first.');
    const text = a.text.trim();
    if (!text) throw fail('invalid_argument', 'Write what you ask.');
    if (text.length > MAX_TEXT) throw fail('invalid_argument', `A request holds at most ${MAX_TEXT} characters.`);
    const members = this.teams.members(team.id);
    const agent = a.agent_id ?? members.find((m) => m.role === 'coordinator')?.agent_id;
    if (!agent) throw fail('invalid_argument', 'This team has no coordinator: name the member to ask (agent_id).');
    const member = members.find((m) => m.agent_id === agent);
    if (!member) throw fail('invalid_argument', 'Ask a member of this team.');
    if (member.role !== 'coordinator') this.mustRun(team, member);
    const id = `req_${randomToken(10)}`, now = this.now();
    tx(this.db, () => {
      this.db.prepare('INSERT INTO requests(id,project_id,team_id,agent_id,author,text,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, team.project_id ?? null, team.id, agent, actor.id ?? actor.kind, text, now, now);
    });
    this.audit.event(actor, 'request.create', { kind: 'request', id }, { team: team.id, agent });
    this.wake(id);
    return this.view(this.must(id));
  }

  /**
   * A request to one agent rather than the team's coordinator (ADR-028): the agent must be running in the team now, so the
   * ask is never dropped silently. A paused team wakes nobody; an archived agent or one whose team key is off cannot answer.
   * A request to the coordinator is held while the team is paused instead, and sent when it resumes (wake).
   */
  private mustRun(team: { name: string; status: string }, member: { agent_id: string; credential_id: string }) {
    const who = this.label(member.agent_id) ?? 'This agent';
    if (team.status === 'paused') throw fail('invalid_state', `${team.name} is paused, so ${who} can't take a request now. Resume the team, or ask the team instead: its coordinator reads it when the team resumes.`);
    // create() lets only a running or paused team through; any other state is said as it is, never as "paused".
    if (team.status !== 'running') throw fail('invalid_state', `${team.name} isn't running, so ${who} can't take a request. Start the team first.`);
    const agent = this.keys.agent(member.agent_id), cred = this.keys.credential(member.credential_id);
    if (!agent || agent.status !== 'active' || !cred || this.keys.effectiveStatus(cred, this.now()) !== 'active')
      throw fail('invalid_state', `${who} isn't running in ${team.name}, so it can't take a request. Ask the team instead.`);
  }

  /** The request's wake: its words and id, and how to answer it. A paused team holds it; the resume wakes for it (waitingWork). */
  private wake(id: string) {
    const r = this.must(id), team = this.teams.team(r.team_id);
    this.keys.notify(r.agent_id, 'request', `The operator asks you (request ${r.id}, team "${team?.name ?? r.team_id}"): "${r.text}" `
      + 'Answer with the real thing, giving request_id: a task for work (task_create), a question when you need a decision (team_ask), a report for status (bp_report). '
      + `Use request_reply {request_id: "${r.id}", text} only for a short answer, with final: true once the ask is answered.`);
  }

  /** Close (the operator is done with it) or reopen it: a reopen asks again, so what came before no longer makes it done. */
  close(id: string, actor: Actor): RequestView {
    const r = this.must(id), now = this.now();
    if (r.closed_at) return this.view(r);
    this.db.prepare('UPDATE requests SET closed_at=?, closed_by=?, updated_at=? WHERE id=?').run(now, actor.id ?? actor.kind, now, id);
    this.audit.event(actor, 'request.close', { kind: 'request', id }, {});
    return this.view(this.must(id));
  }
  reopen(id: string, actor: Actor): RequestView {
    const r = this.must(id), now = this.now();
    const current = this.view(r);
    if (current.state !== 'done') return current;
    this.db.prepare('UPDATE requests SET closed_at=NULL, closed_by=NULL, reopened_at=?, updated_at=? WHERE id=?').run(now, now, id);
    this.audit.event(actor, 'request.reopen', { kind: 'request', id }, {});
    this.wake(id);
    return this.view(this.must(id));
  }

  /**
   * Dismiss: take the request out of the operator's list. A flag, never a delete: the request, its answers and its links stay,
   * and the audit records it. A request still open is closed first (the close is audited as one), so a dismissed request never
   * waits on anyone; `closed` says so, and the console's Undo reopens it.
   */
  dismiss(id: string, actor: Actor): RequestView & { closed: boolean } {
    const r = this.must(id);
    if (r.dismissed_at) return { ...this.view(r), closed: false };
    const closed = this.view(r).state !== 'done';
    if (closed) this.close(id, actor);
    const now = this.now();
    this.db.prepare('UPDATE requests SET dismissed_at=?, dismissed_by=?, updated_at=? WHERE id=?').run(now, actor.id ?? actor.kind, now, id);
    this.audit.event(actor, 'request.dismiss', { kind: 'request', id }, { closed });
    return { ...this.view(this.must(id)), closed };
  }
  /** Bring a dismissed request back into the list. With reopen (the console's Undo after a dismiss closed it) it is asked again. */
  restore(id: string, actor: Actor, o: { reopen?: boolean } = {}): RequestView {
    const r = this.must(id);
    if (r.dismissed_at) {
      this.db.prepare('UPDATE requests SET dismissed_at=NULL, dismissed_by=NULL, updated_at=? WHERE id=?').run(this.now(), id);
      this.audit.event(actor, 'request.restore', { kind: 'request', id }, { reopen: !!o.reopen });
    }
    return o.reopen ? this.reopen(id, actor) : this.view(this.must(id));
  }

  /** The operator's list: newest activity first, with counts per state (the filter does not change the counts). */
  list(o: { teams?: string[]; team?: string; state?: RequestState | 'done_today'; limit?: number; dismissed?: boolean } = {}): { requests: (RequestView & { items: RequestItem[] })[]; counts: Record<string, number>; teams: Record<string, { paused: boolean }>; dismissed: number } {
    const counts: Record<string, number> = Object.fromEntries(['all', ...REQUEST_STATES, 'done_today'].map((k) => [k, 0]));
    if (o.teams && !o.teams.length) return { requests: [], counts, teams: {}, dismissed: 0 };
    const where: string[] = [], args: string[] = [];
    if (o.teams) { where.push(`team_id IN (${o.teams.map(() => '?').join(',')})`); args.push(...o.teams); }
    if (o.team) { where.push('team_id=?'); args.push(o.team); }
    // The list and its counts leave dismissed requests out; dismissed: true lists only those (Show dismissed).
    const dismissed = (this.db.prepare(`SELECT COUNT(*) n FROM requests WHERE ${[...where, 'dismissed_at IS NOT NULL'].join(' AND ')}`).get(...args) as { n: number }).n;
    where.push(o.dismissed ? 'dismissed_at IS NOT NULL' : 'dismissed_at IS NULL');
    const now = this.now(), today = day(now);
    const matching: { id: string; created_at: number; status: RequestStatus }[] = [];
    for (const row of this.activities(where.join(' AND '), args)) {
      const status = this.status(row, now);
      const doneToday = status.state === 'done' && (status.done_at ?? 0) >= today;
      counts['all']!++;
      counts[status.state]!++;
      if (doneToday) counts['done_today']!++;
      if (!o.state || o.state === status.state || (o.state === 'done_today' && doneToday)) matching.push({ id: row.id, created_at: row.created_at, status });
    }
    const shown = matching.sort((a, b) => b.status.last_item_at - a.status.last_item_at || b.created_at - a.created_at).slice(0, o.limit ?? 200);
    if (!shown.length) return { requests: [], counts, teams: {}, dismissed };
    const rows = this.db.prepare(`SELECT * FROM requests WHERE id IN (${shown.map(() => '?').join(',')})`).all(...shown.map((r) => r.id)) as unknown as RequestRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const requests = shown.map(({ id, status }) => {
      const r = byId.get(id)!;
      return { ...this.view(r, status), items: this.items(r).slice(-LIST_ITEMS) };
    });
    // Each row with its latest items (oldest first), so the list draws every line without a fetch per row; the teams shown, paused or not.
    const teams = Object.fromEntries([...new Set(requests.map((v) => v.team_id))].map((t) => [t, { paused: this.teams.team(t)?.status === 'paused' }]));
    return { requests, counts, teams, dismissed };
  }

  /** One request with everything that links to it, oldest first. `teams` limits it to those teams (a member's view). */
  get(id: string, teams?: string[]): RequestView & { items: RequestItem[] } {
    const r = this.must(id);
    if (teams && !teams.includes(r.team_id)) throw fail('not_found', 'request not found');
    return { ...this.view(r), items: this.items(r) };
  }

  /** Read just the linked facts used for state and sorting. Item text, labels and task phases are expanded only for displayed requests. */
  private activities(where: string, args: string[]): RequestActivity[] {
    return this.db.prepare(`WITH matching AS (
      SELECT id, team_id, agent_id, created_at, updated_at, closed_at, reopened_at FROM requests ${where ? `WHERE ${where}` : ''}
    ), items AS (
      SELECT m.id, m.reopened_at, 'task' kind, t.status, t.created_at, t.updated_at
      FROM matching m JOIN tasks t ON t.request_id=m.id
      UNION ALL
      SELECT m.id, m.reopened_at, 'question', CASE WHEN d.relay_state='pending' THEN 'open' ELSE d.status END, d.created_at, d.updated_at
      FROM matching m JOIN decisions d ON d.request_id=m.id
      UNION ALL
      SELECT m.id, m.reopened_at, 'report', NULL, b.created_at, b.updated_at
      FROM matching m JOIN bp_items b ON b.request_id=m.id WHERE b.kind='report' AND b.deleted_at IS NULL
      UNION ALL
      SELECT m.id, m.reopened_at, 'reply', CASE WHEN r.final=1 THEN 'final' END, r.created_at, r.created_at
      FROM matching m JOIN request_replies r ON r.request_id=m.id
    ), activity AS (
      SELECT id, MAX(updated_at) last_item_at, MAX(created_at) last_created_at,
        MAX(kind='task' AND status NOT IN ('done','cancelled','discarded')) open_task,
        MAX(kind='question' AND status='open') open_question,
        MAX(CASE WHEN kind='task' AND status='done' THEN updated_at END) done_task_at,
        MAX(CASE WHEN kind='task' AND status='done' AND created_at>=COALESCE(reopened_at,0) THEN updated_at END) recent_done_task_at,
        MAX(CASE WHEN kind IN ('reply','report') AND created_at>=COALESCE(reopened_at,0) THEN created_at END) recent_answer_at,
        MIN(CASE WHEN kind='reply' AND status='final' AND created_at>=COALESCE(reopened_at,0) THEN created_at END) final_reply_at
      FROM items GROUP BY id
    )
    SELECT m.*, a.last_item_at, a.last_created_at, a.open_task, a.open_question, a.done_task_at,
      a.recent_done_task_at, a.recent_answer_at, a.final_reply_at
    FROM matching m LEFT JOIN activity a ON a.id=m.id`).all(...args) as unknown as RequestActivity[];
  }

  private items(r: RequestRow): RequestItem[] {
    const tasks = (this.db.prepare(`SELECT t.id, t.title, t.status, t.created_at, t.updated_at, t.assignee_agent_id a, (SELECT phase FROM task_turns WHERE task_id=t.id AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1) phase FROM tasks t WHERE t.request_id=?`).all(r.id) as { id: string; title: string; status: string; created_at: number; updated_at: number; a: string | null; phase: string | null }[])
      .map((t): RequestItem => ({ type: 'task', id: t.id, title: t.title, status: t.status, created_at: t.created_at, updated_at: t.updated_at, assignee: t.a, assignee_label: t.a ? this.label(t.a) : null, phase: t.phase }));
    const questions = (this.db.prepare('SELECT id, question, status, relay_state, created_at, updated_at FROM decisions WHERE request_id=?').all(r.id) as { id: string; question: string; status: string; relay_state: string | null; created_at: number; updated_at: number }[])
      .map((d): RequestItem => ({ type: 'question', id: d.id, title: d.question, status: d.relay_state === 'pending' ? 'relayed' : d.status, created_at: d.created_at, updated_at: d.updated_at }));
    const reports = (this.db.prepare("SELECT key, title, status, json_extract(fields,'$.health') health, created_at, updated_at, created_by_id FROM bp_items WHERE request_id=? AND kind='report' AND deleted_at IS NULL").all(r.id) as { key: string; title: string; health: string | null; created_at: number; updated_at: number; created_by_id: string | null }[])
      .map((b): RequestItem => ({ type: 'report', id: b.key, title: b.title, status: 'filed', health: b.health, created_at: b.created_at, updated_at: b.updated_at, agent_id: b.created_by_id ?? undefined, agent_label: b.created_by_id ? this.label(b.created_by_id) : null }));
    const replies = (this.db.prepare('SELECT id, agent_id, text, final, created_at FROM request_replies WHERE request_id=?').all(r.id) as { id: string; agent_id: string; text: string; final: number; created_at: number }[])
      .map((x): RequestItem => ({ type: 'reply', id: x.id, title: x.text.length > 200 ? `${x.text.slice(0, 199)}…` : x.text, status: x.final ? 'final' : 'reply', text: x.text, final: !!x.final, created_at: x.created_at, updated_at: x.created_at, agent_id: x.agent_id, agent_label: this.label(x.agent_id) }));
    return [...tasks, ...questions, ...reports, ...replies].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  private view(r: RequestRow, status = this.status(this.activities('id=?', [r.id])[0]!, this.now())): RequestView {
    const team = this.teams.team(r.team_id);
    const qs = this.db.prepare("SELECT id, question, options, recommended, status, relay_state, relayed_by, relayed_source, relayed_option, relayed_text, relayed_at FROM decisions WHERE request_id=? AND (status='open' OR relay_state='pending') ORDER BY created_at").all(r.id) as { id: string; question: string; options: string; recommended: string | null; status: string; relay_state: string | null; relayed_by: string | null; relayed_source: string | null; relayed_option: string | null; relayed_text: string | null; relayed_at: number | null }[];
    const needs_you = qs.map((q) => ({ decision_id: q.id, question: q.question, options: (JSON.parse(q.options) as { key: string; label: string }[]).map((o) => ({ key: o.key, label: o.label })), recommended: q.recommended, status: q.relay_state === 'pending' ? 'relayed' : q.status,
      // The answer route's stale check (options_version) and whether words may go with the answer (always: with an option, or alone).
      options_version: (this.db.prepare('SELECT MAX(version) v FROM decision_versions WHERE decision_id=?').get(q.id) as { v: number | null }).v ?? 1, allows_text: true,
      relayed: q.relay_state === 'pending' ? { option: q.relayed_option, option_label: q.relayed_option ? (JSON.parse(q.options) as { key: string; label: string }[]).find((o) => o.key === q.relayed_option)?.label ?? null : null,
        text: q.relayed_text, source: q.relayed_source, by: q.relayed_by, by_label: q.relayed_by ? this.label(q.relayed_by) : null, at: q.relayed_at } : null }));
    return {
      id: r.id, team_id: r.team_id, team_name: team?.name ?? null, project_id: r.project_id, agent_id: r.agent_id, agent_label: this.label(r.agent_id),
      text: r.text, author: 'operator', created_at: r.created_at, updated_at: r.updated_at, closed_at: r.closed_at, closed_by: r.closed_by ? 'operator' : null, reopened_at: r.reopened_at, dismissed_at: r.dismissed_at ?? null,
      ...status, needs_you,
    };
  }

  /**
   * The state, from the links (precedence done > needs_you > working > waiting > seen > sent):
   * done: the operator closed it, a final reply with no linked task open, or every linked task is done with at least one reply or report (since a reopen);
   * needs_you: a linked question waits on the operator; working: a linked task is open; waiting: the team is paused or the
   * recipient's last wake failed (reason says why); seen: its wake reached the agent; sent: not yet.
   */
  private status(r: RequestActivity, now: number): RequestStatus {
    let state: RequestState, reason: string | null = null, done_by: RequestView['done_by'] = null, done_at: number | null = null, via: DeliveryVia | null = null;
    if (r.closed_at) { state = 'done'; done_by = 'closed'; done_at = r.closed_at; }
    // A final reply ends it only once no linked task is open: the work it announced is still under way until then.
    else if (r.final_reply_at !== null && !r.open_task) { state = 'done'; done_by = 'final_reply'; done_at = Math.max(r.final_reply_at, r.done_task_at ?? r.final_reply_at); }
    // After a reopen, only tasks and answers made since count toward done.
    else if (!r.open_task && r.recent_done_task_at !== null && r.recent_answer_at !== null) {
      state = 'done'; done_by = 'tasks_done'; done_at = Math.max(r.recent_done_task_at, r.recent_answer_at);
    } else if (r.open_question) state = 'needs_you';
    else if (r.open_task) state = 'working';
    else {
      const since = r.reopened_at ?? 0;
      const reach = this.teams.requestReach(r.team_id, [r.agent_id], 'request', Math.max(r.created_at, since), r.id, now);
      const anyAnswer = r.last_created_at !== null && r.last_created_at >= since;
      if (reach.state === 'held') { state = 'waiting'; reason = 'team_paused'; }
      else if (reach.state === 'not_delivered' && reach.problem) { state = 'waiting'; reason = reach.problem; }
      else state = reach.seen_at || anyAnswer ? 'seen' : 'sent';
      if (state === 'sent') via = reach.via ?? null;
    }
    return { state, reason, done_by, done_at, via, last_item_at: Math.max(r.updated_at, r.last_item_at ?? r.updated_at) };
  }

  // ───────────── agents ─────────────

  /** The agent's open requests (not done), oldest first. */
  forAgent(agentId: string): RequestView[] {
    return (this.db.prepare('SELECT * FROM requests WHERE agent_id=? AND closed_at IS NULL ORDER BY created_at').all(agentId) as unknown as RequestRow[]).map((r) => this.view(r)).filter((v) => v.state !== 'done');
  }

  /** A short answer from the agent the request was sent to; final: true says the ask is answered (the request is done). */
  reply(w: Who, a: { request_id: string; text: string; final?: boolean }): RequestView {
    const r = this.row(a.request_id);
    if (!r || r.agent_id !== w.agentId) throw fail('not_found', 'No request with this id was sent to you: request_list lists yours.');
    if (this.view(r).state === 'done') throw fail('invalid_state', 'This request is done: the operator reopens it if they need more.');
    const text = a.text.trim();
    if (!text) throw fail('invalid_argument', 'Write the answer.');
    const now = this.now();
    tx(this.db, () => {
      this.db.prepare('INSERT INTO request_replies(id,request_id,agent_id,text,final,created_at) VALUES (?,?,?,?,?,?)').run(`rqr_${randomToken(10)}`, r.id, w.agentId, text, a.final ? 1 : 0, now);
      this.db.prepare('UPDATE requests SET updated_at=? WHERE id=?').run(now, r.id);
    });
    return this.view(this.must(r.id));
  }

  /**
   * The request a new task, question or report answers. Given: it must be open, in the same team, and sent to this agent (or
   * the agent coordinates that team). Left out: on a connector turn, the one request that was open for this agent when the
   * turn began, if there is exactly one and that turn is the one its wake reached; never on a login of the agent's own, nor
   * on a turn woken for something else, and nothing when two or more were open.
   */
  resolve(w: Who, teamId: string, requestId: string | undefined): string | null {
    if (requestId) {
      const r = this.row(requestId);
      if (!r || (r.agent_id !== w.agentId && this.teams.roleOf(r.team_id, w.agentId) !== 'coordinator')) throw fail('not_found', 'No request with this id was sent to you or your team: request_list lists yours.');
      if (r.team_id !== teamId) throw fail('invalid_argument', `Request ${r.id} belongs to another team: link it from a task, question or report of that team.`);
      if (this.view(r).state === 'done') throw fail('invalid_state', `Request ${r.id} is done: the operator reopens it if they need more.`);
      return r.id;
    }
    const t = this.db.prepare("SELECT created_at, scope FROM session_tokens WHERE token_hash=?").get(w.tokenHash) as { created_at: number; scope: string } | undefined;
    if (!t || t.scope !== 'turn') return null;
    const open = (this.db.prepare('SELECT * FROM requests WHERE agent_id=? AND team_id=? AND closed_at IS NULL AND MAX(created_at, COALESCE(reopened_at,0))<=?').all(w.agentId, teamId, t.created_at) as unknown as RequestRow[])
      .filter((r) => this.view(r).state !== 'done');
    if (open.length !== 1) return null;
    // Only a turn the request woke: its own wake (since it was last opened) reached the agent in this turn, or has not reached
    // it yet. A request the agent already saw in an earlier turn is not what a turn for a review or a message is about.
    const r = open[0]!;
    const wake = this.db.prepare("SELECT 1 FROM agent_notices WHERE agent_id=? AND kind='request' AND created_at>=? AND instr(body, ?)>0 AND (delivered_at IS NULL OR delivered_at>=?) LIMIT 1")
      .get(w.agentId, Math.max(r.created_at, r.reopened_at ?? 0), r.id, t.created_at);
    return wake ? r.id : null;
  }

  /** Links a task, question or report to a request (after it was made; resolve() checked the request first). */
  link(kind: 'task' | 'question' | 'report', id: string, requestId: string | null, projectId?: string | null): void {
    if (!requestId) return;
    if (kind === 'task') this.db.prepare('UPDATE tasks SET request_id=? WHERE id=?').run(requestId, id);
    else if (kind === 'question') this.db.prepare('UPDATE decisions SET request_id=? WHERE id=?').run(requestId, id);
    else this.db.prepare("UPDATE bp_items SET request_id=? WHERE project_id=? AND key=? AND kind='report'").run(requestId, projectId ?? null, id);
    this.db.prepare('UPDATE requests SET updated_at=? WHERE id=?').run(this.now(), requestId);
  }

  /** Open requests of the agent in this team made while it was paused: the resume wakes for them (teams.waitingWork). */
  waitingSince(teamId: string, agentId: string, since: number): number {
    return (this.db.prepare('SELECT * FROM requests WHERE team_id=? AND agent_id=? AND closed_at IS NULL AND MAX(created_at, COALESCE(reopened_at,0))>=?').all(teamId, agentId, since) as unknown as RequestRow[])
      .filter((r) => this.view(r).state !== 'done').length;
  }
}
