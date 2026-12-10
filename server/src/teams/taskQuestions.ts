/**
 * Questions about a task (docs/task-questions.md): the operator asks the assignee, reviewer or creator of a task a question; the agent is woken, reads the task
 * with the thread (task_question_read) and answers (task_question_reply). Each operator question has the status line of an idea message (see the optional module documentation).
 */
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import { randomToken } from '../util/crypto.js';
import type { Teams, TaskRow } from './teams.js';

export const MAX_QUESTION = 4000;
export const MAX_THREAD = 100;
/** The notice that wakes the agent; it carries no task reference, so it never touches the task's own delivery turn. */
export const QUESTION_NOTICE = 'task_question';
export interface QuestionRow { id: string; task_id: string; to_agent_id: string; author_kind: 'operator' | 'agent'; author_id: string | null; body: string; created_at: number; wake_why: string | null; delivered_at: number | null; delivery_reason: string | null; reply_to: string | null }
export interface QuestionStatus { state: 'sent' | 'delivered' | 'seen' | 'working' | 'answered'; agent: string | null; at: number; why?: string }
export interface QuestionLive { pcOnline(agentId: string): boolean | null; wake(agentId: string): { state: string; updated_at: number } | null }
export const QUESTION_WHY: Record<string, string> = {
  pc_offline: "The agent's PC is offline.", no_pc: 'The agent has no PC.', chat_in_use: "The agent's chat is in use.",
  wake_held: 'Waking is off for the agent on its PC.', agent_unknown: "The agent's PC has no folder for it.", connector_too_old: "The agent's connector is too old to be woken.",
  standby: 'The agent is on standby in this dynamic: it answers after the operator brings it back.',
};
const err = (code: string, msg: string) => new KeyError(code, msg);
const PLAIN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export class TaskQuestions {
  /** The agent's PC and run state, for a question's status (set in app.ts, which holds the connector). */
  live?: QuestionLive;
  constructor(private readonly db: Db, private readonly audit: Audit, private readonly teams: Teams, private readonly notify: (agentId: string, kind: string, body: string) => void) {}

  private label(id: string | null): string | null { return id ? (this.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined)?.label ?? id : null; }
  private body(v: unknown): string {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) throw err('invalid_argument', 'body is required.');
    if (s.length > MAX_QUESTION) throw err('invalid_argument', `body is too long (at most ${MAX_QUESTION} characters).`);
    if (PLAIN.test(s)) throw err('invalid_argument', 'body has control characters.');
    return s;
  }
  /** The agents of a task a question can go to: its assignee, its reviewer and its creator. */
  addressees(t: TaskRow): { agent_id: string; what: string }[] {
    const out: { agent_id: string; what: string }[] = [];
    for (const [id, what] of [[t.assignee_agent_id, 'Assignee'], [t.reviewer_agent_id, 'Reviewer'], [t.created_by_agent, 'Creator']] as const) if (id && !out.some((x) => x.agent_id === id)) out.push({ agent_id: id, what });
    return out;
  }
  /** Who may read and answer a task's questions: its three agents and the coordinators of its team. Anyone else reads as a task that does not exist. */
  private mayUse(t: TaskRow, agentId: string): boolean {
    if (this.addressees(t).some((x) => x.agent_id === agentId)) return true;
    return !!t.team_id && this.teams.members(t.team_id).some((m) => m.agent_id === agentId && m.role === 'coordinator');
  }
  private rows(taskId: string): QuestionRow[] { return this.db.prepare('SELECT * FROM task_questions WHERE task_id=? ORDER BY created_at, rowid').all(taskId) as unknown as QuestionRow[]; }

  /** The operator asks `agentId` about the task: stored, the agent is woken, the audit records who asked whom (never the text). */
  ask(actor: Actor, taskId: string, agentId: string, body: string, replyTo?: string): { id: string; task: string; agent: string } {
    const t = this.teams.task(taskId);
    if (!t) throw err('not_found', 'task not found');
    const b = this.body(body);
    if (!this.addressees(t).some((x) => x.agent_id === agentId)) throw err('invalid_argument', 'Ask the assignee, the reviewer or the creator of this task.');
    const thread = this.rows(taskId);
    if (replyTo) {
      const parent = thread.find((m) => m.id === replyTo);
      if (!parent || (parent.author_kind === 'agent' ? parent.author_id : parent.to_agent_id) !== agentId)
        throw err('invalid_argument', 'Choose an earlier message with this agent on this task.');
    }
    if (thread.length >= MAX_THREAD) throw err('limit', `The questions on this task are full (${MAX_THREAD} messages).`);
    const id = `taskq_${randomToken(10)}`, now = Date.now();
    tx(this.db, () => {
      this.db.prepare("INSERT INTO task_questions(id,task_id,to_agent_id,author_kind,author_id,body,created_at,reply_to) VALUES (?,?,?,'operator',?,?,?,?)").run(id, taskId, agentId, actor.id ?? null, b, now, replyTo ?? null);
      this.audit.event(actor, 'task.question', { kind: 'task', id: taskId }, { agent: agentId });
    });
    const closed = ['done', 'cancelled'].includes(t.status) ? `; the task is ${t.status}` : '';
    this.notify(agentId, QUESTION_NOTICE, `The operator asked you a question about task ${taskId} (its title is L2 data${closed}). Read the task and the question with task_question_read and answer with task_question_reply.`);
    return { id, task: taskId, agent: agentId };
  }

  /** The thread for the operator: every question with its status, the agents' answers between. */
  thread(taskId: string, viewerId?: string | null) {
    const rows = this.rows(taskId);
    return rows.map((m) => ({
      id: m.id, at: m.created_at, ...(m.reply_to ? { reply_to: m.reply_to } : {}), to: { id: m.to_agent_id, label: this.label(m.to_agent_id) },
      author: m.author_kind === 'operator' ? { kind: 'operator', label: viewerId && m.author_id === viewerId ? 'Me' : 'Operator' } : { kind: 'agent', id: m.author_id, label: this.label(m.author_id) }, body: m.body,
      ...(m.author_kind === 'operator' ? { status: this.statusOf(m, rows) } : {}),
    }));
  }
  /** The furthest step a question reached (docs/task-questions.md, "Status of a question"). */
  statusOf(m: QuestionRow, thread: QuestionRow[]): QuestionStatus {
    const agent = m.to_agent_id, who = this.label(agent);
    const reply = thread.find((x) => x.author_kind === 'agent' && x.author_id === agent && (x.reply_to ? x.reply_to === m.id : x.created_at > m.created_at));
    if (reply) return { state: 'answered', agent: who, at: reply.created_at };
    const seen = (this.db.prepare('SELECT at FROM task_question_seen WHERE task_id=? AND agent_id=? AND at>=?').get(m.task_id, agent, m.created_at) as { at: number } | undefined)?.at ?? null;
    // On standby in the task's team, the agent cannot answer, however far the question got: the status says so.
    const team = this.teams.task(m.task_id)?.team_id;
    const standby = team && this.teams.dynamics.state(team, agent) ? { why: QUESTION_WHY['standby']! } : null;
    const run = this.live?.wake(agent);
    if (!standby && (seen || m.delivered_at) && run?.state === 'running' && run.updated_at >= (m.delivered_at ?? seen ?? m.created_at)) return { state: 'working', agent: who, at: seen ?? m.delivered_at ?? m.created_at };
    if (seen) return { state: 'seen', agent: who, at: seen, ...standby };
    if (m.delivered_at) return { state: 'delivered', agent: who, at: m.delivered_at, ...standby };
    if (standby) return { state: 'sent', agent: who, at: m.created_at, ...standby };
    const online = this.live?.pcOnline(agent);
    const why = m.wake_why ? QUESTION_WHY[m.wake_why] : m.delivery_reason && QUESTION_WHY[m.delivery_reason] ? QUESTION_WHY[m.delivery_reason] : online === false ? QUESTION_WHY['pc_offline'] : online === null ? QUESTION_WHY['no_pc'] : "Waiting for the agent's PC to pick it up.";
    return { state: 'sent', agent: who, at: m.created_at, why };
  }

  /** An agent reads the task with its questions in one call: marks them Seen for it. */
  read(agentId: string, taskId: string) {
    const t = this.teams.task(taskId);
    if (!t || !this.mayUse(t, agentId)) throw err('not_found', 'task not found');
    this.db.prepare('INSERT INTO task_question_seen(task_id,agent_id,at) VALUES (?,?,?) ON CONFLICT(task_id,agent_id) DO UPDATE SET at=excluded.at').run(taskId, agentId, Date.now());
    return { task: this.teams.taskView(t), thread: this.thread(taskId) };
  }
  /** An agent answers: its words join the thread, which turns every earlier question to it Answered. */
  reply(agentId: string, taskId: string, body: string, replyTo?: string): { id: string; task: string } {
    const t = this.teams.task(taskId);
    if (!t || !this.mayUse(t, agentId)) throw err('not_found', 'task not found');
    const b = this.body(body);
    const asked = this.rows(taskId);
    if (!asked.some((x) => x.author_kind === 'operator' && x.to_agent_id === agentId)) throw err('invalid_state', 'Nobody asked you a question on this task.');
    if (replyTo && !asked.some((m) => m.id === replyTo && m.author_kind === 'operator' && m.to_agent_id === agentId))
      throw err('invalid_argument', 'Choose an operator question addressed to you on this task.');
    if (asked.length >= MAX_THREAD) throw err('limit', `The questions on this task are full (${MAX_THREAD} messages).`);
    const id = `taskq_${randomToken(10)}`;
    this.db.prepare("INSERT INTO task_questions(id,task_id,to_agent_id,author_kind,author_id,body,created_at,reply_to) VALUES (?,?,?,'agent',?,?,?,?)").run(id, taskId, agentId, agentId, b, Date.now(), replyTo ?? null);
    return { id, task: taskId };
  }
  /** The connector's delivery report: the agent's PC took the wake, or says why not. */
  delivered(agentId: string, ok: boolean, reason: string | null, now: number): void {
    if (ok) this.db.prepare("UPDATE task_questions SET delivered_at=?, delivery_reason=NULL WHERE to_agent_id=? AND delivered_at IS NULL AND author_kind='operator'").run(now, agentId);
    else this.db.prepare("UPDATE task_questions SET delivery_reason=? WHERE to_agent_id=? AND delivered_at IS NULL AND author_kind='operator'").run(reason, agentId);
  }
}
