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
import { STATUS_NO_REPLY_MS } from './teams.js';
import type { DecisionOption } from './decisions.js';
import { tx } from '../db/db.js';
import { randomToken } from '../util/crypto.js';
import { KeyError } from '../keys/keys.js';
import { REQUEST_NOTICE_ATTEMPT_SQL } from '../notices/operatorRequest.js';

export type RequestState = 'waiting' | 'sent' | 'seen' | 'working' | 'needs_you' | 'done';
export const REQUEST_STATES: readonly RequestState[] = ['waiting', 'sent', 'seen', 'working', 'needs_you', 'done'];
/** What the operator asked an agent, as the console and the tools show it. */
export interface RequestView {
  id: string; team_id: string; team_name: string | null; project_id: string | null; agent_id: string; agent_label: string | null;
  text: string; author: 'operator'; created_at: number; updated_at: number; closed_at: number | null; closed_by: string | null; reopened_at: number | null;
  /** The operator took it out of the list (migration 0242); a flag, never a delete. */
  dismissed_at: number | null;
  team_ended?: true;
  state: RequestState; reason: string | null; done_by: 'final_reply' | 'closed' | 'tasks_done' | null; done_at: number | null; last_item_at: number;
  /** Where its wake went on the agent's PC, while nothing else has happened yet (Teams.requestReach): the console's "where it went" line. */
  via: DeliveryVia | null;
  recovery: { action: 'retry' | 'reassign'; recipient_id?: string; recipient_label?: string | null } | null;
  waiting_task_id?: string;
  needs_you: { decision_id: string; question: string; context: string | null; options: DecisionOption[]; recommended: string | null; status: string; options_version: number; allows_text: boolean;
    /** A relayed question (status relayed): what the coordinator recorded as the operator's answer, for Confirm or Overturn. */
    relayed: { option: string | null; option_label: string | null; text: string | null; source: string | null; by: string | null; by_label: string | null; at: number | null } | null }[];
}
/** One thing that links back to a request, oldest first. */
export interface RequestItem {
  type: 'task' | 'question' | 'report' | 'reply'; id: string; title: string; status: string; created_at: number; updated_at: number;
  assignee?: string | null; assignee_label?: string | null; phase?: string | null; health?: string | null; text?: string; final?: boolean; agent_id?: string; agent_label?: string | null;
}
interface RequestRow { id: string; project_id: string | null; team_id: string; agent_id: string; author: string; text: string; created_at: number; updated_at: number; closed_at: number | null; closed_by: string | null; reopened_at: number | null; dismissed_at?: number | null; dismissed_by?: string | null; dismissed_closed?: number }
interface RequestActivity extends Pick<RequestRow, 'id' | 'team_id' | 'agent_id' | 'created_at' | 'updated_at' | 'closed_at' | 'reopened_at'> {
  team_status: string | null;
  last_item_at: number | null;
  last_created_at: number | null;
  open_task: number | null;
  blocked_task: number | null;
  oldest_task_overdue_at: number | null;
  open_question: number | null;
  question_needs_info: number | null;
  last_cancellation_at: number | null;
  last_correction_at: number | null;
  last_decision_at: number | null;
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
const teamEnded = (status: string | null | undefined) => status === 'stopped' || status === 'done';
const day = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** A settlement must cover answers already recorded, including replies ahead of the wall clock. */
export function requestSettlementTime(db: Db, requestId: string | null | undefined): number {
  const now = Date.now();
  if (!requestId) return now;
  const row = db.prepare(`SELECT MAX(created_at) AS latest FROM (
    SELECT created_at FROM request_replies WHERE request_id=?
    UNION ALL
    SELECT created_at FROM bp_items WHERE request_id=? AND kind='report' AND deleted_at IS NULL
  )`).get(requestId, requestId) as { latest: number | null };
  return Math.max(now, row.latest ?? 0);
}

export class Requests {
  wakeIssue: ((team: string, agent: string, id: string, attempt: number) => string | null) | null = null;
  constructor(private db: Db, private keys: Keys, private teams: Teams, private audit: Audit, private now: () => number = () => Date.now()) {}

  private row(id: string): RequestRow | undefined { return this.db.prepare('SELECT * FROM requests WHERE id=?').get(id) as unknown as RequestRow | undefined; }
  private must(id: string): RequestRow { const r = this.row(id); if (!r) throw fail('not_found', 'request not found'); return r; }
  private label(agentId: string): string | null { return this.keys.agent(agentId)?.label ?? null; }

  /** The same team membership and eligibility as create(), with placement from the membership's own key. */
  recipients() {
    const members = this.db.prepare(`SELECT t.id team_id, t.name team_name, t.status, m.role, m.agent_id, m.credential_id, a.label agent_label
      FROM teams t JOIN team_members m ON m.team_id=t.id AND m.removed_at IS NULL JOIN agents a ON a.id=m.agent_id
      WHERE t.status IN ('running','paused') ORDER BY a.label COLLATE NOCASE,t.name COLLATE NOCASE,t.id,m.agent_id`).all() as
      { team_id: string; team_name: string; status: string; role: string; agent_id: string; credential_id: string; agent_label: string }[];
    return members.filter(m => m.role === 'coordinator' || (m.status === 'running' && this.activeMember(m))).map(m => {
      const pc = this.keys.teamMemberPc(m.team_id, m.agent_id, this.now());
      return { team_id: m.team_id, team_name: m.team_name, agent_id: m.agent_id, agent_label: m.agent_label,
        pc_name: pc ? this.keys.machine(pc)?.name ?? null : null, pc, paused: m.status === 'paused' };
    });
  }

  private activeMember(member: { agent_id: string; credential_id: string }) {
    const cred = this.keys.credential(member.credential_id);
    return this.keys.agent(member.agent_id)?.status === 'active' && !!cred && this.keys.effectiveStatus(cred, this.now()) === 'active';
  }

  /** The operator asks: the recipient (the team's coordinator unless another member is named) is woken at once with the words. */
  create(a: { team_id: string; agent_id?: string; text: string; submission_key?: string; answer_only?: boolean; recover_existing?: true }, actor: Actor): RequestView {
    const text = a.text;
    if (!text.trim()) throw fail('invalid_argument', 'Write what you ask.');
    if (text.length > MAX_TEXT) throw fail('invalid_argument', `A request holds at most ${MAX_TEXT} characters.`);
    const author = actor.id ?? actor.kind;
    return tx(this.db, () => {
      if (a.submission_key) {
        const receipt = this.db.prepare('SELECT * FROM requests WHERE author=? AND submission_key=?')
          .get(author, a.submission_key) as unknown as RequestRow | undefined;
        if (receipt) {
          const recipient = a.agent_id && receipt.agent_id !== a.agent_id && receipt.reopened_at
            ? this.db.prepare("SELECT json_extract(details,'$.agent') AS agent FROM audit_events WHERE action='request.create' AND target_kind='request' AND target_id=? ORDER BY id LIMIT 1").get(receipt.id) as { agent: string } | undefined
            : null;
          if (receipt.team_id !== a.team_id || (receipt.text !== text && !a.recover_existing) ||
              (a.agent_id && receipt.agent_id !== a.agent_id && recipient?.agent !== a.agent_id) ||
              !!(receipt as RequestRow & { answer_only?: number }).answer_only !== !!a.answer_only)
            throw fail('conflict', 'This submission key already belongs to a different request.');
          return this.view(receipt);
        }
      }
      return this.createRequest(a, actor, author, text);
    });
  }

  private createRequest(a: { team_id: string; agent_id?: string; submission_key?: string; answer_only?: boolean }, actor: Actor, author: string, text: string): RequestView {
    const team = this.teams.team(a.team_id);
    if (!team) throw fail('not_found', 'team not found');
    if (team.status !== 'running' && team.status !== 'paused') throw fail('invalid_state', 'A request goes to a running or paused team: start this team first.');
    const members = this.teams.members(team.id);
    const agent = a.agent_id ?? members.find((m) => m.role === 'coordinator')?.agent_id;
    if (!agent) throw fail('invalid_argument', 'This team has no coordinator: name the member to ask (agent_id).');
    const member = members.find((m) => m.agent_id === agent);
    if (!member) throw fail('invalid_argument', 'Ask a member of this team.');
    if (member.role !== 'coordinator') this.mustRun(team, member);
    const id = `req_${randomToken(10)}`, now = this.now();
    this.db.prepare('INSERT INTO requests(id,project_id,team_id,agent_id,author,text,created_at,updated_at,submission_key,answer_only) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, team.project_id ?? null, team.id, agent, author, text, now, now, a.submission_key ?? null, a.answer_only ? 1 : 0);
    this.audit.event(actor, 'request.create', { kind: 'request', id }, { team: team.id, agent });
    this.wake(id);
    return this.view(this.must(id));
  }

  setAnswerOnly(team: string, enabled: boolean, actor: Actor): void {
    if (!this.teams.team(team)) throw fail('not_found', 'Team not found.');
    tx(this.db, () => {
      if (enabled) this.db.prepare('INSERT OR IGNORE INTO team_answer_only(team_id) VALUES(?)').run(team);
      else this.db.prepare('DELETE FROM team_answer_only WHERE team_id=?').run(team);
      this.audit.event(actor, 'team.answer_only', { kind: 'team', id: team }, { enabled });
    });
  }

  answerPlan(id: string, agent: string, attempt: number): { id: string; attempt: number; text: string } | null {
    const r = this.row(id) as (RequestRow & { answer_only?: number }) | undefined;
    if (!r?.answer_only || r.agent_id !== agent || (r.reopened_at ?? 0) !== attempt || r.closed_at !== null || r.dismissed_at !== null ||
        !this.teams.roleOf(r.team_id, agent) ||
        !this.db.prepare("SELECT 1 FROM team_answer_only a JOIN teams t ON t.id=a.team_id WHERE a.team_id=? AND t.status='running'").get(r.team_id)) return null;
    const view = this.view(r);
    return view.state === 'sent' || view.state === 'seen' ? { id, attempt, text: r.text } : null;
  }

  finishAnswer(id: string, agent: string, attempt: number, answer: string) {
    return tx(this.db, () => {
      const current = this.row(id);
      if (!current || current.agent_id !== agent || (current.reopened_at ?? 0) !== attempt || current.closed_at !== null || current.dismissed_at !== null ||
          !this.teams.roleOf(current.team_id, agent))
        throw fail('conflict', 'This answer belongs to an earlier request attempt.');
      const saved = this.db.prepare(`SELECT r.text FROM answer_only_receipts a JOIN request_replies r ON r.id=a.reply_id
        WHERE a.request_id=? AND a.attempt=?`).get(id, attempt) as { text: string } | undefined;
      if (saved?.text === answer) return { ok: true, replayed: true };
      if (saved || !this.answerPlan(id, agent, attempt)) throw fail('conflict', 'This request no longer accepts an automatic answer.');
      const at = Math.max(this.now(), this.view(current).last_item_at + 1), reply = `rqr_${randomToken(10)}`;
      this.db.prepare('INSERT INTO request_replies(id,request_id,agent_id,text,final,created_at) VALUES (?,?,?,?,1,?)').run(reply, id, agent, answer, at);
      this.db.prepare('UPDATE requests SET updated_at=? WHERE id=?').run(at, id);
      this.db.prepare('INSERT INTO answer_only_receipts(request_id,attempt,reply_id) VALUES (?,?,?)').run(id, attempt, reply);
      this.audit.event({ kind: 'agent', id: agent }, 'request.answer_only', { kind: 'request', id }, { attempt, reply });
      return { ok: true, replayed: false };
    });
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
    if (!this.activeMember(member))
      throw fail('invalid_state', `${who} isn't running in ${team.name}, so it can't take a request. Ask the team instead.`);
  }

  /** The request's wake: its words and id, and how to answer it. A paused team holds it; the resume wakes for it (waitingWork). */
  private wake(id: string) {
    const r = this.must(id), team = this.teams.team(r.team_id);
    this.keys.notify(r.agent_id, 'request', `The operator asks you (request ${r.id}, team "${team?.name ?? r.team_id}"): "${r.text}" `
      + 'Answer with the real thing, giving request_id: a task for work (task_create), a question when you need a decision (team_ask), a report for status (bp_report). '
      + `Use request_reply {request_id: "${r.id}", text${r.reopened_at ? `, reopened_at: ${r.reopened_at}` : ''}} only for a short answer, with final: true once the ask is answered.`,
    { kind: 'request', id: r.id, state: r.reopened_at ?? 0 }, r.team_id);
  }

  /** The last completed task can need a final reply even when no agent was asked to close it. */
  notifyTaskCompletion(taskId: string, activeFinisher?: string): void {
    const r = this.db.prepare(`SELECT r.* FROM requests r JOIN tasks k ON k.request_id=r.id
      WHERE k.id=? AND k.status='done' AND k.created_at>=COALESCE(r.reopened_at,0)
        AND r.closed_at IS NULL AND r.dismissed_at IS NULL`).get(taskId) as RequestRow | undefined;
    if (!r) return;
    const view = this.view(r);
    if (['done', 'working', 'needs_you'].includes(view.state)) return;
    this.keys.notify(r.agent_id, 'request_completion',
      `Task ${taskId} finished for operator request ${r.id}. Check task_list {task_id: "${taskId}"} for the result, then use request_reply {request_id: "${r.id}", text${r.reopened_at ? `, reopened_at: ${r.reopened_at}` : ''}, final: true} once the request is answered. Include where the operator can obtain the result.`,
      { task: taskId, state: 'done' }, r.team_id, activeFinisher !== r.agent_id);
  }

  /** Close (the operator is done with it) or reopen it: a reopen asks again, so what came before no longer makes it done. */
  close(id: string, actor: Actor, expectedAttempt?: number | null): RequestView {
    const r = this.must(id), now = this.now();
    if (expectedAttempt !== undefined && r.reopened_at !== expectedAttempt)
      throw fail('conflict', 'This request was reopened since you last saw it. Refresh before closing it.');
    if (r.closed_at) return this.view(r);
    this.db.prepare('UPDATE requests SET closed_at=?, closed_by=?, updated_at=? WHERE id=?').run(now, actor.id ?? actor.kind, now, id);
    this.audit.event(actor, 'request.close', { kind: 'request', id }, {});
    return this.view(this.must(id));
  }
  reopen(id: string, actor: Actor, expectedDoneAt?: number): RequestView {
    const r = this.must(id);
    const current = this.view(r);
    if (current.state !== 'done') return current;
    if (expectedDoneAt !== undefined && current.done_at !== expectedDoneAt)
      throw fail('conflict', 'This request finished again since you last saw it. Refresh before reopening it.');
    if (current.team_ended) throw fail('invalid_state', 'This team has ended. Copy the request to ask another team.');
    const now = Math.max(this.now(), current.last_item_at + 1);
    return tx(this.db, () => {
      this.db.prepare('UPDATE requests SET closed_at=NULL, closed_by=NULL, dismissed_at=NULL, dismissed_by=NULL, dismissed_closed=0, reopened_at=?, updated_at=? WHERE id=?').run(now, now, id);
      this.audit.event(actor, 'request.reopen', { kind: 'request', id }, {});
      this.wake(id);
      return this.view(this.must(id));
    });
  }

  /** Retry a stalled dispatch in the same thread. A new attempt fences older notices and final answers. */
  retry(id: string, actor: Actor, o: { reopened_at: number | null; agent_id?: string }): RequestView {
    return tx(this.db, () => {
      const request = this.must(id);
      if (request.reopened_at !== o.reopened_at) throw fail('conflict', 'This request changed since you last saw it. Refresh before retrying.');
      const current = this.view(request);
      if (current.state !== 'waiting' || !current.recovery)
        throw fail('invalid_state', 'This request is not waiting for a delivery retry.');
      const team = this.teams.mustTeam(request.team_id);
      const recipient = o.agent_id ?? request.agent_id;
      const member = this.teams.members(team.id).find((m) => m.agent_id === recipient);
      if (!member) throw fail('invalid_argument', 'Choose an active member of this team.');
      this.mustRun(team, member);
      const at = Math.max(this.now(), current.last_item_at + 1, (request.reopened_at ?? 0) + 1);
      this.db.prepare('UPDATE requests SET agent_id=?, reopened_at=?, updated_at=? WHERE id=?').run(recipient, at, at, id);
      this.audit.event(actor, 'request.retry', { kind: 'request', id }, { from: request.agent_id, agent: recipient, attempt: at });
      this.wake(id);
      return this.view(this.must(id));
    });
  }

  /**
   * Dismiss: take the request out of the operator's list. A flag, never a delete: the request, its answers and its links stay,
   * and the audit records it. A request still open is closed first (the close is audited as one), so a dismissed request never
   * waits on anyone; `closed` says so, and the console's Undo reopens it.
   */
  dismiss(id: string, actor: Actor, expectedAttempt?: number | null): RequestView & { closed: boolean } {
    return tx(this.db, () => {
      const r = this.must(id);
      if (expectedAttempt !== undefined && r.reopened_at !== expectedAttempt)
        throw fail('conflict', 'This request was reopened since you last saw it. Refresh before dismissing it.');
      if (r.dismissed_at) return { ...this.view(r), closed: !!r.dismissed_closed };
      const closed = this.view(r).state !== 'done';
      if (closed) this.close(id, actor);
      // The dismissal comes after the close it may have just made: read the row again, so dismissed_at is never equal to closed_at.
      const cur = this.must(id);
      const now = Math.max(this.now(), cur.updated_at + 1, (cur.closed_at ?? 0) + 1);
      this.db.prepare('UPDATE requests SET dismissed_at=?, dismissed_by=?, dismissed_closed=?, updated_at=? WHERE id=?')
        .run(now, actor.id ?? actor.kind, closed ? 1 : 0, now, id);
      this.audit.event(actor, 'request.dismiss', { kind: 'request', id }, { closed });
      return { ...this.view(this.must(id)), closed };
    });
  }
  /** Bring a dismissed request back into the list. With reopen (the console's Undo after a dismiss closed it) it is asked again. */
  restore(id: string, actor: Actor, o: { reopen?: boolean; dismissed_at?: number } = {}): RequestView {
    return tx(this.db, () => {
      const r = this.must(id);
      if (!r.dismissed_at) return this.view(r);
      if (o.dismissed_at !== undefined && r.dismissed_at !== o.dismissed_at)
        throw fail('conflict', 'This request was dismissed again. Refresh before restoring it.');
      this.db.prepare('UPDATE requests SET dismissed_at=NULL, dismissed_by=NULL, dismissed_closed=0, updated_at=? WHERE id=?')
        .run(Math.max(this.now(), r.updated_at + 1), id);
      this.audit.event(actor, 'request.restore', { kind: 'request', id }, { reopen: !!o.reopen });
      if (!o.reopen) return this.view(this.must(id));
      if (!teamEnded(this.teams.team(r.team_id)?.status)) return this.reopen(id, actor);
      // Undo the close from Dismiss without launching another attempt for a team that has ended.
      if (r.dismissed_closed) this.db.prepare('UPDATE requests SET closed_at=NULL, closed_by=NULL WHERE id=?').run(id);
      return this.view(this.must(id));
    });
  }

  /** Permanently remove a dismissed conversation and detach the work it produced. */
  deleteDismissed(id: string, dismissedAt: number, actor: Actor): void {
    tx(this.db, () => {
      const request = this.must(id);
      if (!request.dismissed_at || request.dismissed_at !== dismissedAt)
        throw fail('conflict', 'This request is no longer in the same dismissed state. Refresh before deleting it.');
      this.db.prepare('UPDATE tasks SET request_id=NULL WHERE request_id=?').run(id);
      this.db.prepare('UPDATE decisions SET request_id=NULL WHERE request_id=?').run(id);
      this.db.prepare('UPDATE bp_items SET request_id=NULL WHERE request_id=?').run(id);
      this.db.prepare('DELETE FROM request_replies WHERE request_id=?').run(id);
      this.db.prepare("DELETE FROM agent_notices WHERE ref_kind='request' AND ref_id=?").run(id);
      this.db.prepare('DELETE FROM requests WHERE id=?').run(id);
      this.audit.event(actor, 'request.delete', { kind: 'request', id }, { team: request.team_id });
    });
  }

  /** The operator's list: newest activity first, with counts per state (the filter does not change the counts). */
  list(o: { teams?: string[]; team?: string; agent?: string; state?: RequestState | 'done_today'; limit?: number; dismissed?: boolean } = {}): { requests: (RequestView & { items: RequestItem[] })[]; counts: Record<string, number>; teams: Record<string, { paused: boolean }>; dismissed: number } {
    const counts: Record<string, number> = Object.fromEntries(['all', ...REQUEST_STATES, 'done_today'].map((k) => [k, 0]));
    if (o.teams && !o.teams.length) return { requests: [], counts, teams: {}, dismissed: 0 };
    const where: string[] = [], args: string[] = [];
    if (o.teams) { where.push(`team_id IN (${o.teams.map(() => '?').join(',')})`); args.push(...o.teams); }
    if (o.team) { where.push('team_id=?'); args.push(o.team); }
    if (o.agent) { where.push('agent_id=?'); args.push(o.agent); }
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

  /** Follow only recorded request, follow-up and fix links through tasks the viewer can see. */
  taskLineage(taskId: string, teams?: string[]) {
    const limit = 500;
    const nodes = this.db.prepare(`WITH RECURSIVE
      access(teams) AS (VALUES (?)),
      visible AS NOT MATERIALIZED (
        SELECT t.* FROM tasks t, access a WHERE a.teams IS NULL OR t.team_id IN (SELECT value FROM json_each(a.teams))
      ),
      linked(kind,id) AS (
        SELECT 'task',id FROM visible WHERE id=?
        UNION SELECT 'request',r.id FROM linked l JOIN visible t ON l.kind='task' AND t.id=l.id
          JOIN requests r ON r.id=t.request_id AND r.team_id=t.team_id
        UNION SELECT 'task',t.id FROM linked l JOIN requests r ON l.kind='request' AND r.id=l.id
          JOIN visible t ON t.request_id=r.id AND t.team_id=r.team_id
        UNION SELECT 'task',p.id FROM linked l JOIN visible t ON l.kind='task' AND t.id=l.id
          JOIN visible p ON p.id IN (t.follows_task_id,t.fixes_task_id)
        UNION SELECT 'task',t.id FROM linked l JOIN visible t ON l.kind='task' AND t.follows_task_id=l.id
        UNION SELECT 'task',t.id FROM linked l JOIN visible t ON l.kind='task' AND t.fixes_task_id=l.id
        LIMIT ?
      )
      SELECT l.kind,l.id,t.team_id,t.title,t.status,t.created_at,t.request_id,t.follows_task_id,t.fixes_task_id
      FROM linked l LEFT JOIN visible t ON l.kind='task' AND t.id=l.id`)
      .all(teams ? JSON.stringify(teams) : null, taskId, limit + 1) as unknown as {
        kind: 'task' | 'request'; id: string; team_id: string; title: string; status: string; created_at: number;
        request_id: string | null; follows_task_id: string | null; fixes_task_id: string | null;
      }[];
    if (nodes.length <= 1) return null;
    const tasks = nodes.filter((n) => n.kind === 'task');
    const taskIds = new Set(tasks.map((t) => t.id));
    const requests = nodes.filter((n) => n.kind === 'request').flatMap(({ id }) => {
      const request = this.row(id), activity = this.activities('id=?', [id])[0];
      if (!request || !activity) return [];
      const status = this.status(activity, this.now());
      const final = this.db.prepare('SELECT text,created_at FROM request_replies WHERE request_id=? AND final=1 AND created_at>=? ORDER BY created_at DESC,id DESC LIMIT 1')
        .get(id, request.reopened_at ?? 0) as { text: string; created_at: number } | undefined;
      return [{ id, text: request.text, created_at: request.created_at, state: status.state,
        done_at: status.done_at, final: final ?? null }];
    });
    const requestIds = new Set(requests.map((r) => r.id));
    return { truncated: nodes.length > limit, requests, tasks: tasks.map(({ kind: _kind, request_id, follows_task_id, fixes_task_id, ...task }) => ({
      ...task, request_id: request_id && requestIds.has(request_id) ? request_id : null,
      follows: follows_task_id && taskIds.has(follows_task_id) ? follows_task_id : null,
      fixes: fixes_task_id && taskIds.has(fixes_task_id) ? fixes_task_id : null,
    })) };
  }

  isDone(id: string): boolean {
    const activity = this.activities('id=?', [id])[0];
    return !!activity && this.status(activity, this.now()).state === 'done';
  }

  /** Read just the linked facts used for state and sorting. Item text, labels and task phases are expanded only for displayed requests. */
  private activities(where: string, args: string[]): RequestActivity[] {
    return this.db.prepare(`WITH matching AS (
      SELECT id, team_id, agent_id, created_at, updated_at, closed_at, reopened_at FROM requests ${where ? `WHERE ${where}` : ''}
    ), items AS (
      SELECT m.id, m.reopened_at, 'task' kind, t.status, t.created_at, t.updated_at, t.overdue_at overdue_at
      FROM matching m JOIN tasks t ON t.request_id=m.id
      UNION ALL
      SELECT m.id, m.reopened_at, 'question', CASE WHEN d.relay_state='pending' THEN 'open' WHEN d.relay_state='overturned' THEN 'corrected' ELSE d.status END,
        d.created_at, CASE WHEN d.relay_state IN ('confirmed','overturned') THEN COALESCE(d.relay_settled_at,d.updated_at)
          WHEN d.status IN ('answered','declined') THEN COALESCE(d.answered_at,d.updated_at) ELSE d.updated_at END, NULL
      FROM matching m JOIN decisions d ON d.request_id=m.id
      UNION ALL
      SELECT m.id, m.reopened_at, 'report', NULL, b.created_at, b.updated_at, NULL
      FROM matching m JOIN bp_items b ON b.request_id=m.id WHERE b.kind='report' AND b.deleted_at IS NULL
      UNION ALL
      SELECT m.id, m.reopened_at, 'reply', CASE WHEN r.final=1 THEN 'final' END, r.created_at, r.created_at, NULL
      FROM matching m JOIN request_replies r ON r.request_id=m.id
    ), activity AS (
      SELECT id, MAX(updated_at) last_item_at, MAX(created_at) last_created_at,
        MAX(kind='task' AND status NOT IN ('done','cancelled','discarded')) open_task,
        MAX(kind='task' AND status='blocked') blocked_task,
        MIN(CASE WHEN kind='task' AND status NOT IN ('done','cancelled','discarded') THEN overdue_at END) oldest_task_overdue_at,
        MAX(kind='question' AND status='open') open_question,
        MAX(kind='question' AND status='needs_info') question_needs_info,
        MAX(CASE WHEN kind='task' AND status IN ('cancelled','discarded') AND created_at>=COALESCE(reopened_at,0) THEN updated_at END) last_cancellation_at,
        MAX(CASE WHEN kind='question' AND status='corrected' AND updated_at>=COALESCE(reopened_at,0) THEN updated_at END) last_correction_at,
        MAX(CASE WHEN kind='question' AND status IN ('answered','declined') AND updated_at>=COALESCE(reopened_at,0) THEN updated_at END) last_decision_at,
        MAX(CASE WHEN kind='task' AND status='done' THEN updated_at END) done_task_at,
        MAX(CASE WHEN kind='task' AND status='done' AND created_at>=COALESCE(reopened_at,0) THEN updated_at END) recent_done_task_at,
        MAX(CASE WHEN kind IN ('reply','report') AND created_at>=COALESCE(reopened_at,0) THEN created_at END) recent_answer_at,
        MAX(CASE WHEN kind='reply' AND status='final' AND created_at>=COALESCE(reopened_at,0) THEN created_at END) final_reply_at
      FROM items GROUP BY id
    )
    SELECT m.*, t.status team_status, a.last_item_at, a.last_created_at, a.open_task, a.blocked_task, a.oldest_task_overdue_at, a.open_question,
      a.question_needs_info, a.last_cancellation_at, a.last_correction_at, a.last_decision_at, a.done_task_at,
      a.recent_done_task_at, a.recent_answer_at, a.final_reply_at
    FROM matching m LEFT JOIN activity a ON a.id=m.id LEFT JOIN teams t ON t.id=m.team_id`).all(...args) as unknown as RequestActivity[];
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
    const qs = this.db.prepare("SELECT id, question, context, options, recommended, status, relay_state, relayed_by, relayed_source, relayed_option, relayed_text, relayed_at FROM decisions WHERE request_id=? AND (status='open' OR relay_state='pending') ORDER BY created_at").all(r.id) as { id: string; question: string; context: string | null; options: string; recommended: string | null; status: string; relay_state: string | null; relayed_by: string | null; relayed_source: string | null; relayed_option: string | null; relayed_text: string | null; relayed_at: number | null }[];
    const ended = teamEnded(team?.status);
    const needs_you = (ended ? [] : qs).map((q) => {
      const options = (JSON.parse(q.options) as DecisionOption[]).map(({ key, label, effect }) => ({ key, label, ...(effect ? { effect } : {}) }));
      return { decision_id: q.id, question: q.question, context: q.context, options, recommended: q.recommended, status: q.relay_state === 'pending' ? 'relayed' : q.status,
        // The answer route's stale check (options_version) and whether words may go with the answer (always: with an option, or alone).
        options_version: (this.db.prepare('SELECT MAX(version) v FROM decision_versions WHERE decision_id=?').get(q.id) as { v: number | null }).v ?? 1, allows_text: true,
        relayed: q.relay_state === 'pending' ? { option: q.relayed_option, option_label: q.relayed_option ? options.find((o) => o.key === q.relayed_option)?.label ?? null : null,
          text: q.relayed_text, source: q.relayed_source, by: q.relayed_by, by_label: q.relayed_by ? this.label(q.relayed_by) : null, at: q.relayed_at } : null };
    });
    const waitingTask = status.reason === 'task_blocked'
      ? this.db.prepare("SELECT id FROM tasks WHERE request_id=? AND team_id=? AND status='blocked' ORDER BY updated_at DESC,id LIMIT 1").get(r.id, r.team_id)
      : status.reason === 'task_overdue'
        ? this.db.prepare("SELECT id FROM tasks WHERE request_id=? AND team_id=? AND status NOT IN ('done','cancelled','discarded') AND overdue_at<=? ORDER BY overdue_at,id LIMIT 1").get(r.id, r.team_id, this.now())
        : undefined;
    return {
      id: r.id, team_id: r.team_id, team_name: team?.name ?? null, project_id: r.project_id, agent_id: r.agent_id, agent_label: this.label(r.agent_id),
      text: r.text, author: 'operator', created_at: r.created_at, updated_at: r.updated_at, closed_at: r.closed_at, closed_by: r.closed_by ? 'operator' : null, reopened_at: r.reopened_at, dismissed_at: r.dismissed_at ?? null,
      ...status, ...(ended ? { team_ended: true } : {}), ...(waitingTask ? { waiting_task_id: String(waitingTask.id) } : {}), needs_you, recovery: this.recovery(r, status),
    };
  }

  private recovery(r: RequestRow, status: RequestStatus): RequestView['recovery'] {
    if (status.state !== 'waiting' || !status.reason) return null;
    if (['decision_needs_info', 'decision_corrected', 'task_blocked', 'task_overdue', 'team_paused', 'team_inactive',
      'team_ended', 'usage_disabled', 'input_budget', 'launch_budget'].includes(status.reason)) return null;
    if (status.reason === 'recipient_unavailable') {
      const current = this.teams.members(r.team_id).find((m) => {
        const key = this.keys.credential(m.credential_id);
        return m.agent_id !== r.agent_id && m.role === 'coordinator' && this.keys.agent(m.agent_id)?.status === 'active'
          && key && this.keys.effectiveStatus(key, this.now()) === 'active';
      });
      return current ? { action: 'reassign', recipient_id: current.agent_id, recipient_label: this.label(current.agent_id) } : null;
    }
    return { action: 'retry' };
  }

  /**
   * The state, from the links (precedence done > needs_you > working > waiting > seen > sent):
   * done: the operator closed it, a final reply with no linked task open, or every linked task is done with at least one reply or report (since a reopen);
   * needs_you: a linked question waits on the operator; working: a linked task is open; waiting: the team is paused or the
   * recipient's last wake failed (reason says why); seen: its wake reached the agent; sent: not yet.
   */
  private status(r: RequestActivity, now: number): RequestStatus {
    let state: RequestState, reason: string | null = null, done_by: RequestView['done_by'] = null, done_at: number | null = null, via: DeliveryVia | null = null;
    const after = Math.max(r.last_cancellation_at ?? 0, r.last_correction_at ?? 0);
    const answerAfter = Math.max(after, r.last_decision_at ?? 0);
    // Cancelling obsolete work requires a fresh answer but preserves successful replacement work.
    const completed = r.recent_done_task_at !== null && r.recent_done_task_at > (r.last_correction_at ?? 0);
    const final = r.final_reply_at !== null && r.final_reply_at > answerAfter;
    const ended = teamEnded(r.team_status);
    if (r.closed_at) { state = 'done'; done_by = 'closed'; done_at = r.closed_at; }
    else if (ended && (r.open_task || r.open_question || r.question_needs_info)) { state = 'waiting'; reason = 'team_ended'; }
    else if (r.open_question) state = 'needs_you';
    else if (r.question_needs_info) { state = 'waiting'; reason = 'decision_needs_info'; }
    else if (r.blocked_task) { state = 'waiting'; reason = 'task_blocked'; }
    else if (r.oldest_task_overdue_at !== null && r.oldest_task_overdue_at <= now) { state = 'waiting'; reason = 'task_overdue'; }
    else if (r.open_task) state = 'working';
    else if (final && (!after || completed || (r.last_correction_at && !r.last_cancellation_at && r.done_task_at === null))) {
      state = 'done'; done_by = 'final_reply'; done_at = Math.max(r.final_reply_at!, r.done_task_at ?? 0);
    }
    // After a reopen, only tasks and answers made since count toward done.
    else if (completed && r.recent_answer_at !== null && r.recent_answer_at > answerAfter) {
      state = 'done'; done_by = 'tasks_done'; done_at = Math.max(r.recent_done_task_at!, r.recent_answer_at);
    } else if (ended) { state = 'waiting'; reason = 'team_ended'; }
    else if (after) {
      state = 'waiting'; reason = after === r.last_correction_at ? 'decision_corrected' : 'task_cancelled';
    }
    else {
      const since = r.reopened_at ?? 0;
      const reach = this.teams.requestReach(r.team_id, [r.agent_id], 'request', Math.max(r.created_at, since), r.id, now);
      const anyAnswer = r.last_created_at !== null && r.last_created_at >= since;
      const team = this.teams.team(r.team_id);
      const member = this.teams.members(r.team_id).find((m) => m.agent_id === r.agent_id);
      const key = member && this.keys.credential(member.credential_id);
      const recipient = member && key && this.keys.effectiveStatus(key, now) === 'active' && this.keys.agent(r.agent_id)?.status === 'active';
      const issue = reach.problem === 'request_pc_changed' ? reach.problem
        : !reach.seen_at && !anyAnswer ? this.wakeIssue?.(r.team_id, r.agent_id, r.id, since) : null;
      if (team?.status === 'paused') { state = 'waiting'; reason = 'team_paused'; }
      else if (team?.status !== 'running') { state = 'waiting'; reason = 'team_inactive'; }
      else if (!recipient) { state = 'waiting'; reason = 'recipient_unavailable'; }
      else if (issue) { state = 'waiting'; reason = issue; }
      else if (reach.state === 'not_delivered' && reach.problem) { state = 'waiting'; reason = reach.problem; }
      else if ((reach.state === 'no_reply' || reach.state === 'not_delivered') &&
        now - Math.max(r.created_at, since, reach.seen_at ?? 0, r.last_item_at ?? 0) >= STATUS_NO_REPLY_MS) {
        state = 'waiting'; reason = 'no_reply';
      }
      else state = reach.seen_at || anyAnswer ? 'seen' : 'sent';
      if (state === 'sent') via = reach.via ?? null;
    }
    return { state, reason, done_by, done_at, via, last_item_at: Math.max(r.updated_at, r.last_item_at ?? r.updated_at) };
  }

  // ───────────── agents ─────────────

  /** The agent's open requests (not done), oldest first. */
  forAgent(agentId: string, tokenHash?: string): RequestView[] {
    const origin = tokenHash ? this.keys.tokenOrigin(tokenHash) : null;
    return (this.db.prepare(`SELECT r.* FROM requests r JOIN team_members m ON m.team_id=r.team_id AND m.agent_id=r.agent_id AND m.removed_at IS NULL
      JOIN teams t ON t.id=r.team_id AND t.status IN ('running','paused') WHERE r.agent_id=? AND r.closed_at IS NULL ORDER BY r.created_at`)
      .all(agentId) as unknown as RequestRow[]).filter(r => origin?.via !== 'turn'
        || (!!origin.machine_id && this.keys.teamMemberPc(r.team_id, agentId, this.now()) === origin.machine_id))
      .map((r) => this.view(r)).filter((v) => v.state !== 'done');
  }

  private canActFrom(w: Who, team: string): boolean {
    const origin = this.keys.tokenOrigin(w.tokenHash);
    return origin.via !== 'turn' || (!!origin.machine_id && this.keys.teamMemberPc(team, w.agentId, this.now()) === origin.machine_id);
  }

  /** A short answer from the agent the request was sent to; final: true says the ask is answered (the request is done). */
  reply(w: Who, a: { request_id: string; text: string; final?: boolean; reopened_at?: number }): RequestView {
    const r = this.row(a.request_id);
    if (!r || r.agent_id !== w.agentId || !this.teams.roleOf(r.team_id, w.agentId) || !this.canActFrom(w, r.team_id))
      throw fail('not_found', 'No request with this id was sent to you: request_list lists yours.');
    const status = this.teams.team(r.team_id)?.status;
    if (status === 'paused') throw fail('paused', 'The team is paused. Wait for it to resume before replying.');
    // A team that completed normally can still send the result of its final task.
    if (status !== 'running' && status !== 'done') throw fail('invalid_state', 'This team cannot reply to the request.');
    const current = this.view(r);
    if (current.state === 'done') throw fail('invalid_state', 'This request is done: the operator reopens it if they need more.');
    if (r.reopened_at !== null && a.final && a.reopened_at !== r.reopened_at)
      throw fail('conflict', 'This request was reopened. Read it with request_list and include its current reopened_at in the final reply.');
    const text = a.text.trim();
    if (!text) throw fail('invalid_argument', 'Write the answer.');
    const now = Math.max(this.now(), current.last_item_at + 1);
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
      const role = r && this.teams.roleOf(r.team_id, w.agentId);
      if (!r || !role || (r.agent_id !== w.agentId && role !== 'coordinator') || !this.canActFrom(w, r.team_id))
        throw fail('not_found', 'No request with this id was sent to you or your team: request_list lists yours.');
      if (r.team_id !== teamId) throw fail('invalid_argument', `Request ${r.id} belongs to another team: link it from a task, question or report of that team.`);
      if (this.view(r).state === 'done') throw fail('invalid_state', `Request ${r.id} is done: the operator reopens it if they need more.`);
      return r.id;
    }
    const t = this.db.prepare("SELECT created_at, scope FROM session_tokens WHERE token_hash=?").get(w.tokenHash) as { created_at: number; scope: string } | undefined;
    if (!t || t.scope !== 'turn' || !this.teams.roleOf(teamId, w.agentId) || !this.canActFrom(w, teamId)) return null;
    // reopened_at is a logical attempt ID: a rapid reopen can advance it past the wall clock used for turn tokens.
    const open = (this.db.prepare(`SELECT r.* FROM requests r WHERE r.agent_id=? AND r.team_id=? AND r.closed_at IS NULL AND r.created_at<=?
      AND (r.reopened_at IS NULL OR EXISTS (SELECT 1 FROM agent_notices n WHERE n.created_at<=? AND ${REQUEST_NOTICE_ATTEMPT_SQL}))`)
      .all(w.agentId, teamId, t.created_at, t.created_at) as unknown as RequestRow[])
      .filter((r) => this.view(r).state !== 'done');
    if (open.length > 1) throw fail('conflict', 'More than one request is open for this team. Include the intended request_id, or use an ordinary session for unrelated work.');
    if (open.length === 0) return null;
    // Only a turn the request woke: its own wake (since it was last opened) reached the agent in this turn, or has not reached
    // it yet. A request the agent already saw in an earlier turn is not what a turn for a review or a message is about.
    const r = open[0]!;
    const wake = this.db.prepare(`SELECT 1 FROM requests r JOIN agent_notices n ON ${REQUEST_NOTICE_ATTEMPT_SQL}
      WHERE r.id=? AND n.created_at<=? AND (n.delivered_at IS NULL OR n.delivered_at>=?) LIMIT 1`)
      .get(r.id, t.created_at, t.created_at);
    return wake ? r.id : null;
  }

  /** Links a task, question or report to a request (after it was made; resolve() checked the request first). */
  link(kind: 'task' | 'question' | 'report', id: string, requestId: string | null, projectId?: string | null): void {
    if (!requestId) return;
    if (kind === 'task') this.db.prepare(`UPDATE tasks SET request_id=?,
      operator_brief=(SELECT text FROM requests WHERE id=? AND team_id=tasks.team_id)
      WHERE id=?`).run(requestId, requestId, id);
    else if (kind === 'question') this.db.prepare('UPDATE decisions SET request_id=? WHERE id=?').run(requestId, id);
    else this.db.prepare("UPDATE bp_items SET request_id=? WHERE project_id=? AND key=? AND kind='report'").run(requestId, projectId ?? null, id);
    this.db.prepare('UPDATE requests SET updated_at=? WHERE id=?').run(this.now(), requestId);
  }

  /** Unread requests still eligible for delivery to an active team. */
  awaitingWake(agentId: string, firstDelivery = false): RequestView[] {
    const rows = this.db.prepare(`SELECT r.*, MAX(n.kind='request_completion') AS completion_pending
      FROM requests r JOIN teams t ON t.id=r.team_id
      JOIN team_members m ON m.team_id=r.team_id AND m.agent_id=r.agent_id AND m.removed_at IS NULL
      JOIN agent_notices n ON n.agent_id=r.agent_id AND (n.delivered_at IS NULL OR n.kind='request_completion')
      LEFT JOIN tasks k ON n.kind='request_completion' AND k.id=n.ref_task_id
      WHERE r.agent_id=? AND r.closed_at IS NULL AND r.dismissed_at IS NULL AND t.status='running'
        AND (${REQUEST_NOTICE_ATTEMPT_SQL}
          OR (k.request_id=r.id AND k.status='done' AND k.created_at>=COALESCE(r.reopened_at,0)))
        AND (?=0 OR (n.kind='request' AND NOT EXISTS (
          SELECT 1 FROM pc_actions p, json_each(p.payload,'$.items') i
          WHERE p.agent_id=r.agent_id AND p.kind='deliver' AND json_extract(i.value,'$.request.id')=r.id
            AND json_extract(i.value,'$.request.attempt')=COALESCE(r.reopened_at,0)
        )))
      GROUP BY r.id ORDER BY r.created_at, r.id`).all(agentId, firstDelivery ? 1 : 0) as unknown as (RequestRow & { completion_pending: number })[];
    return rows.flatMap((row) => {
      const request = this.view(row);
      if (this.teams.wakePaused(agentId, undefined, request.team_id)) return [];
      if (request.state === 'sent' || (row.completion_pending && request.state === 'seen')) return [request];
      return request.state === 'waiting' && !['decision_needs_info', 'decision_corrected', 'task_cancelled', 'task_blocked', 'task_overdue', 'request_pc_changed'].includes(request.reason ?? '') ? [request] : [];
    });
  }
}
