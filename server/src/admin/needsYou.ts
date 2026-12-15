/**
 * Needs you and For awareness (docs/dashboard-ux.md "Attention words"): one server-side list
 * per viewer that every console entrance reads with a filter. Home reads it whole; a team, a project and Blueprint
 * Review read it filtered. A row is a decision that waits for this viewer and that they can make now from its own
 * workflow: it names the source record and its version, the scope, the reason, where it opens and the resolving
 * actions. A row with no resolving action is never listed ("Open" or "Dismiss" alone never qualify).
 *
 * Who gets a row is decided by the same routing the source workflow checks when it acts: a member gets what is routed
 * to them as a team's active approver; the admin gets what routing sends to the admin (no active approver, escalated, or
 * outside the team's ceiling) plus the admin's own queues. Counts are of distinct source decisions after routing and
 * the filter, before paging, so every entrance counts the same rows.
 *
 * For awareness rows ask no decision. A viewer may dismiss one for its current episode (attention_dismissals); a new
 * episode of the same record shows again. Stall warnings are off per team and missed milestones off per project
 * unless switched on (migration 0123).
 *
 * Later (SPEC-ATTENTION-05, migration 0132): a viewer may set one Needs you row aside, for themselves, until a time or
 * until its version changes, and never for more than LATER_MAX_MS. The decision still waits for everyone. A set-aside row
 * leaves this viewer's list and counts and is reported under `later`; when its time passes or its version changes it is
 * listed again, marked `back_from_later`. The mark lasts one week after the row came back (LATER_MAX_MS); then its entry is
 * deleted and the row is plain again. A row that came back by a version change before its time is stamped back then
 * (its entry's `until` is set to that moment), so its week counts from when it came back.
 *
 * Later covers every row the operator reads in these lists, not only Needs you: a For awareness row (by its record, until its
 * episode changes) and the team page's own rows the hub does not list here, a plan requirement (`plan:<team>:<key>`, until
 * its revision changes) and a task (`task:<id>`, until its version or last update changes). The item itself never changes;
 * only this viewer's list does. Every Later row of the entrance is reported under `later`, whatever its kind.
 */
import { tx, type Db } from '../db/db.js';
import type { TeamApprovals } from '../modules/people.js';
import type { BpRouting } from './bpRouting.js';
import type { Blueprint } from '../blueprint/blueprint.js';
import { BP_RULES, milestoneLate, type BpRule } from '../blueprint/kinds.js';
import { hasOpenRequirement, milestoneOpenWorkSql } from '../blueprint/milestones.js';
import { pauseLabel, type Teams, type TeamRow, type MemberRow } from '../teams/teams.js';
import type { Onboarding } from '../onboarding/onboarding.js';
import { KeyError, LEAK_HOLD } from '../keys/keys.js';
import { pendingChallengeDecisions } from '../teams/challenges.js';
import { questions } from '../blueprint/questions.js';
import { unknownActions } from '../policy/catalogue.js';
import { hubShortSummary } from '../teams/shortSummary.js';
import type { TaskAttachments } from '../shares/taskAttachments.js';
import { deliveryWhy, deliveryLine } from '../connector/deliveryWhy.js';
import { QUESTION_WHY } from '../teams/taskQuestions.js';
import { sha256Hex } from '../util/crypto.js';
import { NO_CONTRIBUTIONS, type Contributions, type NeedsKind, type NeedsKit } from '../modules/contributions.js';
/** The statuses a task can be reassigned from (Teams.adminReassign); review rows outside them open the task. */
const REASSIGN_FROM = ['assigned', 'changes_requested', 'in_progress'];

/** One resolving action: the source workflow's own route. `input` actions need the source screen (a choice, a text). */
/** noteAs: the body field the source workflow reads the operator's note from (an answer's text), when not `note`. */
/** confirm: the question the console asks once before it acts, naming what the action ends; done: what its toast says happened. */
export interface NeedsAction { id: string; label: string; path: string; body?: Record<string, unknown>; input?: boolean; tone?: 'ok' | 'bad'; noteAs?: string; confirm?: string; done?: string }
/**
 * What a row needs to be decided on its own (docs/dashboard-ux.md, Needs you screen). Agent text (L2), shown escaped:
 * a question's context and options, a blocked task's reason and who blocked it, a proposal's operations.
 */
export type NeedsDetail =
  | { kind: 'question'; context: string | null; options: { key: string; label: string; effect: string | null }[]; recommended: string | null; blocks: { id: string; title: string } | null; asked_by: string }
  | { kind: 'blocked'; reason: string | null; blocked_by: string | null; blocked_at: number | null; assignee: string | null }
  | { kind: 'proposal'; ops: { op: string; kind: string | null }[] }
  | { kind: 'review'; summary: string | null; description: string | null; assignee: string | null; review_rounds: number }
  | { kind: 'folders'; pc: string; paths: { path: string; agent?: string }[] }
  /** A team's Ready tasks (Drafts & Backlog), the first three in the Planning page's order, with what its Start sends; total counts them all. */
  | { kind: 'ready'; total: number; tasks: { id: string; title: string; version: number; project: string | null; found_from: string | null;
    summary: string | null; effort: string | null; suggested_assignee: string | null }[] };
/** Where the row opens: the source record, by kind and id. */
export interface NeedsOpen { kind: string; id: string; team_id?: string | null; project_id?: string | null }
/** An unclear requirement as its row carries it: what the answerer needs to read, and the revision they saw (for item_rev). */
type Un = { project_id: string; key: string; title: string; body: string | null; rev: number; fields: string; unclear_ask: string | null };
const itemOf = (x: Un) => {
  const f = JSON.parse(x.fields) as Record<string, unknown>;
  return { project_id: x.project_id, key: x.key, title: x.title, priority: typeof f['priority'] === 'string' ? f['priority'] : null, statement: x.body, evidence: typeof f['evidence'] === 'string' ? f['evidence'] : null, rev: x.rev };
};
/** What a row costs by waiting (docs/dashboard-ux.md, Needs you order): 1 safety and reach, 2 work stopped, 3 a decision with nothing stopped. */
export type Tier = 1 | 2 | 3;
type Scope = { project_id: string | null; team_id: string | null };
export interface NeedsRow {
  id: string; kind: string; source: { kind: string; id: string; version: string };
  scope: Scope;
  title: string; reason: string; open: NeedsOpen; actions: NeedsAction[]; at: number;
  /** A row about a PC concerns every team with an agent on it: where it is listed and counted, when that is not just `scope`. */
  scopes?: Scope[];
  /** What the row needs to be decided on its own (NeedsDetail). */
  detail?: NeedsDetail;
  /** A design to decide: the decision item's key and the review in a few words ("approved", "2 changes"), or null when it has none. */
  design?: { key: string; review: string | null };
  /** It holds something back on a PC until it is approved (FIRST): listed first, in the warning style. */
  holds?: boolean;
  /** A paused team's end time (epoch ms), shown in the viewer's own clock. */
  until?: number | null;
  /** An undelivered item's PC went offline at this time (epoch ms): the console adds "since hh:mm" in the viewer's own clock. */
  offline_since?: number | null;
  /** This viewer had set it aside with Later, and its time passed or its version changed. */
  back_from_later?: boolean;
  /** The context to decide, in one sentence (a checkout's current step), and who acts after it, by agent label. */
  step?: string; next?: string | null;
  /** Who sent it, by label (an agent, the operator), and the item's own text for its card: a task's In short, a question's
   *  context, a block's reason. Null when it has none; a kind that leaves them out shows its reason instead. */
  by?: string | null; summary?: string | null;
  /** An unclear requirement's row: the team's open question (Clarify answers it) and the requirement it names. A legacy row has the item only. */
  ask?: { id: string; question: string; team_id: string; team_label: string; asked_at: number; version: string };
  item?: ReturnType<typeof itemOf>;
  /** The impact tier, the reach (agents stopped by waiting) and the one-line why that says both. */
  tier: Tier; reach: number; why: string;
  /** The id of the action the row shows as its primary button (QUICK), or null: Open only. */
  quick: string | null;
  /** This viewer pinned it to the top (until its version changes). */
  pinned?: boolean;
  /** A folded row (several tasks of one holder and one reason): the tasks it stands for, so Reassign all can move each. */
  group?: { id: string; title: string; team_id: string }[];
}
/** A row as the builders write it, before its tier, reach and why are set (rank). */
type Raw = Omit<NeedsRow, 'tier' | 'reach' | 'why' | 'quick'>;
/** A row this viewer set aside: when it ends (at most LATER_MAX_MS after it was set), and whether it was "until it changes". */
export interface LaterRow extends NeedsRow { later: { until: number; changes: boolean; at: number } }
/** When a Later ends, whether it was "until it changes", and when it was set. */
type LaterEnd = { until: number; changes: boolean; at: number };
/**
 * A row set aside that is not a Needs you row: a For awareness row, or a plan requirement or task of the team page. It has
 * the fields the Later list draws (no tier, no actions): `id` is the record Bring back names.
 */
export interface LaterItem {
  id: string; kind: string; source: { kind: string; id: string; version: string }; scope: Scope;
  title: string; reason: string; open: NeedsOpen; at: number; actions: NeedsAction[]; later: LaterEnd;
}
/** The records of the team page's own rows that Later can set aside (Teams.plan requirements, board tasks). */
const PLAIN = /^(plan|task):/;
type LaterEntry = { record: string; episode: string; until: number | null; dismissed_at: number };
/** When a Later entry ends: its time, and at most LATER_MAX_MS after it was set ("until it changes" included). */
const laterEnd = (e: LaterEntry): number => Math.min(e.until ?? Infinity, e.dismissed_at + LATER_MAX_MS);
/** Later lasts at most a week, "until it changes" included. */
export const LATER_MAX_MS = 7 * 24 * 3600_000;
/** A message no one has taken in this long (an operator question, or a module's own) raises a row. */
export const UNDELIVERED_WAIT_MS = 10 * 60_000;
/** A Later end a little past the week (the console's clock against the hub's) is accepted and cut to the week. */
const LATER_SLACK_MS = 5 * 60_000;
/**
 * The tier of every Needs you row kind, decided by what waiting costs (docs/dashboard-ux.md, Needs you order). A kind with no
 * entry fails needs-you-rank.test.ts, so a new row kind cannot ship without a tier.
 *  1  Safety and reach: the hub, PCs or keys are at risk, or many agents cannot work.
 *  2  Work stopped: an agent or a team waits on this viewer.
 *  3  Decision: you decide, nothing is stopped.
 */
export const TIER: Record<string, Tier> = {
  folders: 1, connector_version: 1, paired: 1, connector_old: 1,
  solo_ssh_access: 2, solo_folder_access: 2, question: 2, relayed_answer: 2, unblock: 2, checkpoint: 2, task_review: 2, team_pause: 2, undelivered: 2, overdue: 2, run_failed: 2, run_refused: 2, access_request: 2,
  attachments_full: 2, setup: 2, onboarding: 2, checkout: 2, task_question_undelivered: 2,
  challenge_decision: 3, proposal: 3, design: 3, unclear: 3, backlog: 3, directive: 3, directive_suggestion: 3, feedback: 3, vault_conflict: 3, merge_review: 3,
};
/**
 * The main action of every Needs you row kind, in the same one table as its tier (docs/dashboard-ux.md, Needs you actions). A string is the
 * id of the row's action the console shows as the primary button (one click; an action with `confirm` arms first, an `input` one opens
 * its own screen). `{ open }` is a kind with no safe one-click action: it keeps Open, and says why. needs-you-rank.test.ts fails for a kind
 * with no entry, so a new row kind cannot ship without its quick action or its reason.
 */
export const QUICK: Record<string, string | { open: string }> = {
  paired: 'keep', connector_old: 'update', question: 'answer', relayed_answer: 'confirm', unblock: 'unblock', checkpoint: 'approve', task_review: 'approve', team_pause: 'resume',
  task_question_undelivered: { open: 'The task page shows why the question did not arrive' },
  undelivered: { open: 'Reassign needs you to pick who gets it' }, overdue: { open: 'Reassign needs you to pick who gets it' },
  run_failed: { open: 'The fix is a different model, chosen on the agent page' }, access_request: 'approve',
  run_refused: { open: 'Review the requested permission' },
  solo_ssh_access: { open: 'Review and retry the connection from the assigned PC' },
  solo_folder_access: { open: 'Review the exact project path and access before approving it for this job' },
  attachments_full: 'raise', setup: { open: 'A setup step has its own screen' }, onboarding: 'approve', checkout: 'review',
  challenge_decision: { open: 'Read the recommendation and record your decision' },
  proposal: { open: 'The change is read before it is applied' }, design: { open: 'A design is read before it is decided' }, unclear: 'clarify', backlog: { open:'Drafts & Backlog' },
  directive: 'review', directive_suggestion: 'adopt', feedback: 'accept', vault_conflict: 'resolve',
  merge_review: { open: 'Both entities and their evidence are read before deciding' },
  folders: { open: 'Each folder is read in full and approved or rejected on its own line' }, connector_version: 'approve',
};
/** The rows that hold something back on a PC until the operator approves it: listed before every other row, whatever its tier. */
const FIRST = new Set(['folders', 'connector_version']);
export const TIER_NAMES: Record<Tier, string> = { 1: 'Safety and reach', 2: 'Work stopped', 3: 'Decision' };
/** A row kind that waits on one agent (its task, question or message): reach 1, and what the why line says about it. */
const ONE_AGENT: Record<string, string> = {
  question: 'waits for your answer', relayed_answer: 'waits for you to confirm its answer', design: 'waits for your decision', unblock: "can't go on: its task is blocked",
  task_question_undelivered: "hasn't received your question", checkpoint: 'waits for your approval', task_review: 'waits for your review', undelivered: 'has a task waiting for pickup', overdue: 'is past its check-in time', run_failed: "can't run", run_refused: 'reported a refused step',
};
/** The why of a row that stops no agent, by kind; a kind without one says its tier. */
const NO_REACH: Record<string, string> = {
  paired: 'A new PC holds live keys', access_request: 'An agent asked for access', onboarding: 'A request for a team or agent waits', checkout: 'A checkout step waits',
  setup: 'A team setup waits', attachments_full: "Attachments near the team's limit", team_pause: 'The team is paused', connector_old: 'No agent runs on this PC yet',
};
const agents = (n: number) => `${n} agent${n === 1 ? '' : 's'}`;
/** The agents on a PC: those with a key bound to it. */
const ON_PC = "SELECT COUNT(DISTINCT c.agent_id) AS n FROM credentials c JOIN agents a ON a.id=c.agent_id WHERE c.bound_machine_id=? AND c.kind='session_key' AND c.status<>'revoked' AND a.status<>'archived'";
export interface AwareRow {
  id: string; kind: string; record: string; episode: string;
  scope: { project_id: string | null; team_id: string | null };
  title: string; reason: string; open: NeedsOpen; at: number;
  until?: number | null;
  revision?: number;
  /** A missed milestone: work it delivers is still open, so Mark reached warns first (docs/blueprint.md §6.1). */
  open_work?: boolean;
  /** This viewer had set it aside with Later, and its time passed or its episode changed. */
  back_from_later?: boolean;
}
/** The filtered entrances: one team, one project, or Blueprint Review (the Blueprint decisions of a project). */
export interface NeedsFilter {
  team?: string; project?: string; review?: boolean;
  /** With a project and a team: also the rows no team owns, as the team's Blueprint view counts them (docs/blueprint.md §9). */
  shared?: boolean;
}
/** The viewer: the admin, or a member with their grants (`can` answers per project and component). */
export interface Viewer { id: string; isAdmin: boolean; can: (projectId: string, component: string) => boolean }
/** Checkout steps that wait on the admin (GET /api/checkouts?open=1 needs_operator), read through the checkout API. */
export type CheckoutNeeds = () => Promise<{ id: string; team_id: string; team: string | null; needs_operator: { kind: string; at: number; agent_id?: string; count?: number; of?: number }[]; step?: { text: string; action: string | null; next: string | null } }[]>;

export const NEEDS_PAGE = 50;
/** For awareness counts the changes rules applied in this many days (docs/dashboard-ux.md, Changes applied by rules). */
export const RULES_AWARE_DAYS = 30;
export const NEEDS_PAGE_MAX = 200;

const enc = (s: string) => encodeURIComponent(s);
/** A task's In short: the coordinator's summary, else the hub's cut of the brief (teams.taskView's rule). */
/* A block's reason is Markdown with an optional "## Records" part for hashes and paths; a row shows only what comes before it. */
const beforeRecords = (s: string) => s.split(/\n#{2,3}[ \t]*Records[ \t]*(?:\n|$)/i)[0]!.trim();
const inShort = (k: { short_summary: string | null; description: string | null }) => k.short_summary || hubShortSummary(k.description);
const CO_STEP: Record<string, string> = {
  leftovers: 'Leftovers to review', handouts_missing: 'Handouts missing', handouts_complete: 'Choose the target and keys',
  prompt_expiring: 'Restore prompt not run yet',
};
/** The checkout step's action (checkout/step.ts) that belongs to each Needs you row kind. */
const CO_ACTION: Record<string, string> = { leftovers: 'Review the leftovers', handouts_complete: 'Choose the target and keys' };

/** A question's options as stored ([{key,label,effect}]), tolerant of a bad row. */
const qOptions = (raw: string): { key: string; label: string; effect: string | null }[] => {
  try {
    return (JSON.parse(raw) as { key?: unknown; label?: unknown; effect?: unknown }[]).filter((o) => o && typeof o.key === 'string' && typeof o.label === 'string')
      .map((o) => ({ key: o.key as string, label: o.label as string, effect: typeof o.effect === 'string' && o.effect ? o.effect : null }));
  } catch { return []; }
};

export class NeedsYou {
  constructor(private readonly db: Db, private readonly d: {
    /** The connector: PCs and runs waiting for approval. */ connector?: { pcsOnOldVersion(): { machine_id: string; name: string; version: string; since: number | null; auto_update: boolean | null }[]; approvedVersions(): string[]; waitingPcs(): { pc_id: string; pc_name: string; version: string | null; version_since: number | null; paths: { path: string; agent?: string }[]; paths_since: number | null }[];
      workPermissionQuestions?(): { agent_id: string; pc: string; team_id: string; episode: string }[] };
    /** False while the Designs module is off: a design question is then an ordinary question row, not a link to design screens that answer "module off". */ designsOn?: () => boolean; approvals: TeamApprovals; bpRouting: BpRouting; blueprint: Blueprint; teams: Teams; onboarding?: Onboarding; checkouts?: CheckoutNeeds; /** The hub's own certificate check (docs/connector.md, Certificates); asked for the admin's warning. */ hubCertificate?: () => { mode: string; valid_to: number | null };
    /** The loaded modules' row kinds and rows (modules/contributions.ts); none without it. */
    contrib?: Contributions;
    /** Task attachments: a team whose attachments near their limit (docs/specification.md, Tasks "Attachments"). */
    attachments?: TaskAttachments;
  }) {}

  private get contrib(): Contributions { return this.d.contrib ?? NO_CONTRIBUTIONS; }
  /** What a module's rows are built from. */
  private moduleKit(now: number): NeedsKit {
    return { db: this.db, now, agentName: (id) => this.agentName(id), projectName: (id) => this.projectName(id) };
  }
  /** A kind's tier, main action and why line: core's tables, else the loaded module that declares it. */
  private kindOf(kind: string): Partial<NeedsKind> {
    return Object.hasOwn(TIER, kind) ? { tier: TIER[kind]!, ...(QUICK[kind] !== undefined ? { quick: QUICK[kind]! } : {}), ...(ONE_AGENT[kind] ? { oneAgent: ONE_AGENT[kind]! } : {}), ...(NO_REACH[kind] ? { noReach: NO_REACH[kind]! } : {}) } : this.contrib.needsKinds[kind] ?? {};
  }
  private projectOf = new Map<string, string | null>();
  private teamProject(teamId: string | null): string | null {
    if (!teamId) return null;
    if (!this.projectOf.has(teamId)) this.projectOf.set(teamId, (this.db.prepare('SELECT project_id FROM teams WHERE id=?').get(teamId) as { project_id: string | null } | undefined)?.project_id ?? null);
    return this.projectOf.get(teamId)!;
  }
  private teamName(teamId: string | null): string {
    return teamId ? ((this.db.prepare('SELECT name FROM teams WHERE id=?').get(teamId) as { name: string } | undefined)?.name ?? 'A team') : 'No team';
  }
  /** Who blocked a task and when: the last move into blocked (task_events), named as the operator reads it. */
  private blockDetail(taskId: string, reason: string | null, assignee: string | null): NeedsDetail {
    const e = this.db.prepare("SELECT actor_kind, actor_id, created_at FROM task_events WHERE task_id=? AND to_status='blocked' AND from_status IS NOT 'blocked' ORDER BY id DESC LIMIT 1").get(taskId) as { actor_kind: string; actor_id: string | null; created_at: number } | undefined;
    const by = !e ? null : e.actor_kind === 'agent' ? this.agentName(e.actor_id) : e.actor_kind === 'admin' ? 'the operator' : 'the hub';
    return { kind: 'blocked', reason, blocked_by: by, blocked_at: e?.created_at ?? null, assignee: assignee ? this.agentName(assignee) : null };
  }
  /** A proposal's operations as Blueprint Review lists them: what each does, and to which kind of item (looked up when the op names none). */
  private propOps(proposalId: string, projectId: string): { op: string; kind: string | null }[] {
    const raw = (this.db.prepare('SELECT ops FROM bp_proposals WHERE id=?').get(proposalId) as { ops: string } | undefined)?.ops;
    let ops: { op?: string; kind?: string; key?: string }[] = [];
    try { ops = raw ? JSON.parse(raw) : []; } catch { ops = []; }
    const kindOf = this.db.prepare('SELECT kind FROM bp_items WHERE project_id=? AND key=? AND deleted_at IS NULL');
    return ops.slice(0, 500).map((o) => ({ op: String(o.op ?? 'upsert'), kind: o.kind ?? (o.key ? ((kindOf.get(projectId, o.key) as { kind: string } | undefined)?.kind ?? null) : null) }));
  }
  /** How a checkpoint's task reached approved: its last move into approved (task_events), so a later policy change can't reword it. */
  private checkpointReason(taskId: string): string {
    const e = this.db.prepare("SELECT tool, actor_id FROM task_events WHERE task_id=? AND to_status='approved' AND (from_status IS NULL OR from_status<>'approved') ORDER BY id DESC LIMIT 1").get(taskId) as { tool: string | null; actor_id: string | null } | undefined;
    if (e?.tool === 'no_review') return 'Submitted without review · waits for your approval';
    if (e?.tool === 'person_review') return "Approved in a person's review · waits for your approval";
    return e?.tool === 'task_review' ? `Approved by ${this.agentName(e.actor_id)} · waits for your approval` : 'Approved by review · waits for your approval';
  }
  private projectName(projectId: string): string { return (this.db.prepare('SELECT name FROM projects WHERE id=?').get(projectId) as { name: string } | undefined)?.name ?? 'a project'; }
  private agentName(agentId: string | null): string {
    return agentId ? ((this.db.prepare('SELECT label FROM agents WHERE id=?').get(agentId) as { label: string | null } | undefined)?.label || 'An agent') : 'An agent';
  }

  /**
   * Every row that waits for this viewer, unfiltered and in order (oldest waiting first, then by id). `only` limits the
   * build to the source of one row id (its prefix, such as "task" or "proposal"), so checking one row before an action
   * reads one queue instead of all of them.
   */
  async rows(v: Viewer, only?: string): Promise<NeedsRow[]> {
    this.projectOf.clear();
    // A row's id prefix names its source, except a delivery row (delivery:<task>), which is built with the task rows.
    const want = (src: string) => !only || only === src || (only === 'delivery' && src === 'task');
    const out: Raw[] = [];
    const scope = (team_id: string | null) => ({ project_id: this.teamProject(team_id), team_id });
    // Routing per team, read once: a member's teams, or for the admin the teams with no active approver.
    const mine = new Set(v.isAdmin ? [] : this.d.approvals.approverTeams(v.id));
    const active = new Map<string, boolean>();
    const adminDecides = (t: string | null) => !t || !(active.get(t) ?? active.set(t, this.d.approvals.activeApprovers(t).length > 0).get(t)!);
    const routedHere = (t: string | null) => (v.isAdmin ? adminDecides(t) : !!t && mine.has(t));

    // Questions for this approver (open), and relayed answers waiting to be confirmed; a question waiting for the agent's
    // reply (needs_info) is the agent's, not the viewer's.
    type Q = { id: string; team_id: string; agent_id: string; question: string; status: string; relay_state: string | null; escalated_at: number | null; created_at: number; updated_at: number; relayed_at: number | null;
      context: string | null; options: string; recommended: string | null; refs: string; task_id: string | null; task_title: string | null; team_change: 0 | 1 };
    // A requirement marked unclear is one team question (docs/blueprint.md §2.7): the ask's row is the item's, and answering it clears the mark.
    const unclearOf = new Map<string, Un & { unclear_ask: string }>();
    for (const x of this.db.prepare("SELECT project_id, key, title, body, rev, fields, json_extract(fields,'$.unclear_ask') AS unclear_ask FROM bp_items WHERE kind IN ('fr','nfr') AND deleted_at IS NULL AND json_extract(fields,'$.unclear')=1 AND json_extract(fields,'$.unclear_ask') IS NOT NULL").all() as (Un & { unclear_ask: string })[]) unclearOf.set(x.unclear_ask, x);
    if (want('question')) for (const q of this.db.prepare("SELECT d.id, d.team_id, d.agent_id, d.question, d.status, d.relay_state, d.escalated_at, d.created_at, d.updated_at, d.relayed_at, d.context, d.options, d.recommended, d.refs, d.task_id, k.title AS task_title, d.team_change IS NOT NULL AS team_change FROM decisions d LEFT JOIN tasks k ON k.id=d.task_id WHERE (d.status='open' OR d.relay_state='pending') AND NOT EXISTS (SELECT 1 FROM challenge_questions cq WHERE cq.question_id=d.id)").all() as Q[]) {
      if (q.team_change ? !v.isAdmin : !(routedHere(q.team_id) || (v.isAdmin && q.escalated_at !== null))) continue;
      const relay = q.relay_state === 'pending';
      const un = !relay ? unclearOf.get(q.id) : undefined;
      if (un) {
        out.push({
          id: `question:${q.id}`, kind: 'unclear', source: { kind: 'decision', id: q.id, version: String(q.updated_at) }, scope: { project_id: this.teamProject(q.team_id) ?? un.project_id, team_id: q.team_id },
          title: `${un.key} · ${un.title}`, reason: `${this.agentName(q.agent_id)} asks what is unclear${this.teamName(q.team_id) === 'A team' ? '' : ` for ${this.teamName(q.team_id)}`}`,
          open: { kind: 'item', id: un.key, project_id: un.project_id, team_id: q.team_id },
          actions: [{ id: 'clarify', label: 'Clarify', path: `/api/decisions/${enc(q.id)}/answer`, input: true }],
          at: q.created_at, by: this.agentName(q.agent_id), summary: q.question,
          ask: { id: q.id, question: q.question, team_id: q.team_id, team_label: this.teamName(q.team_id), asked_at: q.created_at, version: String(q.updated_at) },
          item: itemOf(un),
        });
        continue;
      }
      // A question that names a design (a decision item) is one row, "Design to decide", in place of its ordinary question row (docs/decisions.md, Designs).
      const des = this.d.designsOn?.() === false ? null : this.d.blueprint?.designOf(q.team_id, JSON.parse(q.refs) as string[]);
      if (des && ['proposed', 'accepted', 'rejected'].includes(des.item.status ?? '')) {
        const rv = (des.item.fields['review'] && typeof des.item.fields['review'] === 'object' ? des.item.fields['review'] : null) as { verdict?: string; changes?: unknown } | null;
        const n = Array.isArray(rv?.changes) ? (rv!.changes as unknown[]).length : 0;
        out.push({
          id: `question:${q.id}`, kind: 'design', source: { kind: 'decision', id: q.id, version: String(q.updated_at) }, scope: scope(q.team_id),
          title: `Design to decide · ${des.item.title}`, reason: relay ? `${this.agentName(q.agent_id)} relayed an answer · confirm or overturn it` : `${this.agentName(q.agent_id)} asks${this.teamName(q.team_id) === 'A team' ? '' : ` for ${this.teamName(q.team_id)}`}`,
          open: { kind: 'design', id: q.id, team_id: q.team_id },
          actions: relay ? [{ id: 'confirm', label: 'Confirm', path: `/api/decisions/${enc(q.id)}/confirm`, tone: 'ok' }, { id: 'overturn', label: 'Overturn', path: `/api/decisions/${enc(q.id)}/overturn`, input: true }]
            : [{ id: 'answer', label: 'Decide', path: `/api/decisions/${enc(q.id)}/answer`, input: true }],
          at: relay ? (q.relayed_at ?? q.updated_at) : q.created_at, by: this.agentName(q.agent_id), summary: q.question,
          detail: { kind: 'question', context: null, options: qOptions(q.options), recommended: q.recommended, blocks: q.task_id ? { id: q.task_id, title: q.task_title ?? q.task_id } : null, asked_by: this.agentName(q.agent_id) },
          design: { key: des.item.key, review: rv ? (des.stale ? 'out of date' : rv.verdict === 'approved' ? 'approved' : `${n} change${n === 1 ? '' : 's'}`) : null },
        });
        continue;
      }
      out.push({
        id: `question:${q.id}`, kind: relay ? 'relayed_answer' : 'question', source: { kind: 'decision', id: q.id, version: String(q.updated_at) }, scope: scope(q.team_id),
        title: q.question, reason: relay ? `${this.agentName(q.agent_id)} relayed an answer · confirm or overturn it` : `${this.agentName(q.agent_id)} asks ${this.teamName(q.team_id) === 'A team' ? '' : `for ${this.teamName(q.team_id)}`}`.trim(),
        open: { kind: 'question', id: q.id, team_id: q.team_id },
        actions: relay ? [{ id: 'confirm', label: 'Confirm', path: `/api/decisions/${enc(q.id)}/confirm`, tone: 'ok' }, { id: 'overturn', label: 'Overturn', path: `/api/decisions/${enc(q.id)}/overturn`, input: true }]
          : [{ id: 'answer', label: 'Answer', path: `/api/decisions/${enc(q.id)}/answer`, input: true }],
        at: relay ? (q.relayed_at ?? q.updated_at) : q.created_at,
        by: this.agentName(q.agent_id), summary: q.context || null,
        detail: { kind: 'question', context: q.context, options: qOptions(q.options), recommended: q.recommended, blocks: q.task_id ? { id: q.task_id, title: q.task_title ?? q.task_id } : null, asked_by: this.agentName(q.agent_id) },
      });
    }

    // Access requests inside this viewer's ceiling (a member), or that routing leaves to the admin.
    const within = (r: { team_id: string | null; actions: string[]; resource: string; requested_duration_s: number | null }) => this.d.approvals.withinCeiling(r);
    type R = { id: string; agent_id: string; team_id: string | null; actions: string; resource: string; requested_duration_s: number | null; created_at: number; asked_via: string; machine_id: string | null };
    if (want('request')) for (const r of (this.db.prepare("SELECT id, agent_id, team_id, actions, resource, requested_duration_s, created_at, asked_via, machine_id FROM access_requests WHERE status='pending'").all() as R[]).map((x) => ({ ...x, actions: JSON.parse(x.actions) as string[] }))) {
      const ok = v.isAdmin ? adminDecides(r.team_id) || !within(r) : !!r.team_id && mine.has(r.team_id) && within(r);
      if (!ok) continue;
      // An action no check uses (stored before such requests were refused) has no effect: approving the request as asked is refused, so only Deny is offered here.
      const bad = unknownActions(r.actions);
      const pc = r.machine_id ? (this.db.prepare('SELECT name FROM machines WHERE id=?').get(r.machine_id) as { name: string } | undefined)?.name ?? null : null;
      out.push({
        id: `request:${r.id}`, kind: 'access_request', source: { kind: 'access_request', id: r.id, version: 'pending' }, scope: scope(r.team_id),
        title: `${this.agentName(r.agent_id)} asks to ${r.actions.join(', ')}`, reason: bad.length ? `Access request on ${r.resource}. ${bad.join(', ')} ${bad.length > 1 ? 'are not actions' : 'is not an action'} and would have no effect` : `Access request on ${r.resource}`, by: this.agentName(r.agent_id), summary: `On ${r.resource}${r.asked_via === 'turn' ? ` · asked from a connector turn${pc ? ` on ${pc}` : ''}` : ''}`, open: { kind: 'request', id: r.id, team_id: r.team_id },
        actions: [...(bad.length ? [] : [{ id: 'approve', label: 'Approve', path: `/api/requests/${enc(r.id)}/approve`, tone: 'ok' as const, confirm: `Approve ${this.agentName(r.agent_id)} to ${r.actions.join(', ')} on ${r.resource}?`, done: `${this.agentName(r.agent_id)} may now ${r.actions.join(', ')} on ${r.resource}` }]), { id: 'deny', label: 'Deny', path: `/api/requests/${enc(r.id)}/deny`, tone: 'bad' }], at: r.created_at,
      });
    }

    if (v.isAdmin && want('request')) {
      const ssh = this.db.prepare(`SELECT j.id, j.order_id, j.ssh_target, j.created_at, m.name AS pc
        FROM solo_jobs j LEFT JOIN machines m ON m.id=j.machine_id
        WHERE j.state='failed' AND j.ssh_target IS NOT NULL AND substr(j.problem,1,4)='ssh_'`).all() as { id: string; order_id: string; ssh_target: string; created_at: number; pc: string | null }[];
      for (const j of ssh) out.push({ id: `solo-ssh:${j.id}`, kind: 'solo_ssh_access', source: { kind: 'solo_ssh_access', id: j.id, version: j.order_id },
        scope: scope(null), title: 'SSH access for a job', reason: `Check SSH on ${j.pc ?? 'the selected PC'}`, summary: j.ssh_target,
        open: { kind: 'solo_ssh_access', id: j.id }, actions: [], at: j.created_at, holds: true });
      const folders = this.db.prepare(`SELECT j.id, j.order_id, j.folder_request, j.created_at, m.name AS pc
        FROM solo_jobs j LEFT JOIN machines m ON m.id=j.machine_id WHERE j.state='running' AND j.folder_request IS NOT NULL AND j.folder_grant IS NULL`).all() as { id: string; order_id: string; folder_request: string; created_at: number; pc: string | null }[];
      for (const j of folders) {
        const ask = JSON.parse(j.folder_request) as { path: string; reason: string };
        out.push({ id: `solo-folder:${j.id}`, kind: 'solo_folder_access', source: { kind: 'solo_folder_access', id: j.id, version: j.order_id },
          scope: scope(null), title: 'Folder access for a job', reason: `Read a project folder on ${j.pc ?? 'the selected PC'}`,
          summary: ask.path, open: { kind: 'solo_folder_access', id: j.id }, actions: [], at: j.created_at, holds: true });
      }
    }

    // Human checkpoints (approved and waiting for the approver's approval), eligible unblocks (not held by a question, nor an
    // assignee's own block while a coordinator can take it) and
    // submitted tasks no agent reviews (see the optional module documentation).
    type T = { id: string; team_id: string; title: string; status: string; version: number; updated_at: number; blocked_reason: string | null; assignee_agent_id: string | null; short_summary: string | null; description: string | null; summary: string | null; review_rounds: number };
    if (want('task')) for (const k of this.db.prepare("SELECT id, team_id, title, status, version, updated_at, blocked_reason, assignee_agent_id, short_summary, description, summary, review_rounds FROM tasks WHERE (status='approved' AND approval_requested=1) OR (status='blocked' AND blocked_by_decision IS NULL AND NOT (assignee_agent_id IS NOT NULL AND (SELECT e.tool FROM task_events e WHERE e.task_id=tasks.id AND e.to_status='blocked' AND e.from_status IS NOT 'blocked' ORDER BY e.id DESC LIMIT 1) IS 'own_block' AND EXISTS(SELECT 1 FROM team_members m WHERE m.team_id=tasks.team_id AND m.role='coordinator' AND m.removed_at IS NULL))) OR (status='in_review' AND reviewer_agent_id IS NULL)").all() as T[]) {
      // A review of a knowledge-flag task is the operator's alone, whoever decides for the team.
      const flagged = k.status === 'in_review' && !!this.db.prepare("SELECT 1 FROM kg_flags WHERE task_id=? AND status='open'").get(k.id);
      if (!(flagged ? v.isAdmin : routedHere(k.team_id))) continue;
      const base = `/api/teams/${enc(k.team_id)}/tasks/${enc(k.id)}`, blocked = k.status === 'blocked';
      if (k.status === 'in_review') {
        const assignee = k.assignee_agent_id ? this.agentName(k.assignee_agent_id) : null, path = `${base}/verdict`;
        out.push({
          id: `task:${k.id}`, kind: 'task_review', source: { kind: 'task', id: k.id, version: String(k.version) }, scope: scope(k.team_id),
          title: k.title, reason: 'No agent can review it · waits for your review', open: { kind: 'task', id: k.id, team_id: k.team_id },
          actions: [
            { id: 'approve', label: 'Approve', path, body: { decision: 'approve', version: k.version }, tone: 'ok', confirm: `Approve "${k.title}"? It ends the review.`, done: `Approved: ${k.title}` },
            { id: 'request_changes', label: 'Request changes', path, body: { decision: 'request_changes', version: k.version }, noteAs: 'comments', tone: 'bad', done: `Sent back: ${k.title}` },
          ],
          at: k.updated_at, by: assignee, summary: k.summary?.replace(/\s+/g, ' ').trim().slice(0, 400) || inShort(k),
          detail: { kind: 'review', summary: k.summary, description: k.description, assignee, review_rounds: k.review_rounds },
        });
        continue;
      }
      const bd = blocked ? this.blockDetail(k.id, k.blocked_reason, k.assignee_agent_id) : null;
      out.push({
        id: `task:${k.id}`, kind: blocked ? 'unblock' : 'checkpoint', source: { kind: 'task', id: k.id, version: String(k.version) }, scope: scope(k.team_id),
        title: k.title, reason: blocked ? `Blocked${k.blocked_reason ? ': ' + beforeRecords(k.blocked_reason) : ''}` : this.checkpointReason(k.id),
        open: { kind: 'task', id: k.id, team_id: k.team_id },
        actions: blocked ? [{ id: 'unblock', label: 'Unblock', path: `${base}/unblock` }] : [{ id: 'approve', label: 'Approve', path: `${base}/approve`, tone: 'ok', confirm: `Approve "${k.title}"? The team goes on with it.`, done: `Approved: ${k.title}` }], at: k.updated_at,
        ...(bd ? { detail: bd } : {}),
        by: bd ? (bd as { blocked_by: string | null }).blocked_by : k.assignee_agent_id ? this.agentName(k.assignee_agent_id) : null,
        summary: (blocked && k.blocked_reason && beforeRecords(k.blocked_reason)) || inShort(k),
      });
    }

    // Blueprint proposals routed to this viewer. A re-plan is reviewed on its screen (its diff), never applied in one click.
    if (want('proposal')) for (const p of this.d.bpRouting.needsYou(v.id, v.isAdmin)) {
      const row = this.db.prepare('SELECT type, request_id FROM bp_proposals WHERE id=?').get(p.id) as { type: string; request_id: number | null } | undefined;
      const replan = row?.type === 'replan', refine = row?.request_id != null;
      out.push({
        id: `proposal:${p.id}`, kind: 'proposal', source: { kind: 'bp_proposal', id: p.id, version: 'open' }, scope: { project_id: p.project_id, team_id: p.route },
        title: refine ? `Refined requirements, ${p.ops} change${p.ops === 1 ? '' : 's'}` : p.reason || (replan ? 'Start over submitted' : `Blueprint change, ${p.ops} edit${p.ops === 1 ? '' : 's'}`), reason: refine ? `Proposed by ${this.agentName(p.agent_id)} for your refine request` : `Blueprint ${replan ? 'start over' : 'change'} by ${this.agentName(p.agent_id)}`,
        open: { kind: 'proposal', id: p.id, team_id: p.route, project_id: p.project_id },
        actions: replan || refine ? [{ id: 'review', label: 'Review', path: `/api/proposals/${enc(p.id)}/apply`, input: true }, refine ? { id: 'send_back', label: 'Send back', path: `/api/proposals/${enc(p.id)}/reject`, input: true } : { id: 'reject', label: 'Reject', path: `/api/proposals/${enc(p.id)}/reject`, tone: 'bad' }]
          : [{ id: 'apply', label: 'Apply', path: `/api/proposals/${enc(p.id)}/apply`, tone: 'ok' }, { id: 'reject', label: 'Reject', path: `/api/proposals/${enc(p.id)}/reject`, tone: 'bad' }],
        at: p.created_at, detail: { kind: 'proposal', ops: this.propOps(p.id, p.project_id) }, by: this.agentName(p.agent_id), summary: null,
      });
    }
    if (v.isAdmin) {
      if (want('taskq')) this.questionRows(out, v.id, scope);
      await this.adminRows(out, scope, want);
    }
    return this.rank(out);
  }

  /**
   * Give each row its tier, reach and why, and put them in order: what waits for an approval on a PC first, then tier, then reach (more agents stopped first), then age
   * (oldest first). Reach counts agents, with one rule per kind: a connector_old row counts the agents on that PC, a paused
   * team its members, a task, question or undelivered message its one assignee; anything else 0. Only the admin gets the first
   * two kinds, so an approver's count stays inside their own scope.
   */
  private rank(rows: Raw[]): NeedsRow[] {
    const onPc = this.db.prepare(ON_PC);
    const inTeam = this.db.prepare('SELECT COUNT(*) AS n FROM team_members WHERE team_id=? AND removed_at IS NULL');
    const count = (st: { get(...a: string[]): unknown }, id: string) => (st.get(id) as { n: number }).n;
    return rows.map((r): NeedsRow => {
      const k = this.kindOf(r.kind), tier = k.tier ?? 3;
      const reach = r.kind === 'connector_old' ? count(onPc, r.source.id) : r.kind === 'team_pause' ? count(inTeam, r.source.id) : k.oneAgent ? 1 : 0;
      // A folder or a version that waits stops no agent (reach 0): its why says what is held, and how many agents are there.
      const held = r.kind === 'folders' ? this.heldFolders(r) : r.kind === 'connector_version' ? 'No PC can be updated to it until then' : null;
      const why = held ?? (k.oneAgent ? `${agents(1)} ${k.oneAgent}`
        : reach > 0 ? (r.kind === 'connector_old' ? `${agents(reach)} run on a connector that is no longer supported` : `${agents(reach)} can't work`)
        : k.noReach ?? (tier === 3 ? 'A decision: nothing is stopped' : 'Waits for you'));
      const q = k.quick, quick = typeof q === 'string' && r.actions.some((a) => a.id === q) ? q : null;
      // What the one click does and what it brings back (docs/dashboard-ux.md): an old connector's update names the version and the agents it moves.
      const upd = r.kind === 'connector_old' ? r.actions.find((a) => a.id === 'update') : undefined;
      const summary = upd ? `Update to ${(upd.body as { version: string }).version}${reach > 0 ? ` · ${agents(reach)} back on a supported version` : ''}${r.summary ? ` · ${r.summary}` : ''}` : r.summary;
      return { ...r, ...(summary !== undefined ? { summary } : {}), tier, reach, why, quick, ...(FIRST.has(r.kind) ? { holds: true } : {}) };
    }).sort((a, b) => Number(FIRST.has(b.kind)) - Number(FIRST.has(a.kind)) || a.tier - b.tier || b.reach - a.reach || a.at - b.at || a.id.localeCompare(b.id));
  }
  /** What a proposed folder holds back, and how many agents sit on its PC. */
  private heldFolders(r: Raw): string {
    const d = r.detail?.kind === 'folders' ? r.detail : null, n = (this.db.prepare(ON_PC).get(r.source.id) as { n: number }).n;
    return [`No file can be saved into ${d && d.paths.length > 1 ? 'them' : 'it'} until then`, n ? `${agents(n)} on this PC` : ''].filter(Boolean).join(' · ');
  }
  /**
   * What waits for the operator's approval on a PC (docs/connector.md, "Waiting for you"): one row per PC for the folders it proposed,
   * one per pending connector version for the PCs that run it. A row concerns each team with an agent on those PCs.
   */
  private waitingRows(out: Raw[], want: (src: string) => boolean) {
    if (!want('folders') && !want('connector_version')) return;
    const teamsOn = this.db.prepare(`SELECT DISTINCT t.id AS team_id, t.project_id FROM credentials c JOIN agents a ON a.id=c.agent_id
      JOIN team_members m ON m.agent_id=c.agent_id AND m.removed_at IS NULL JOIN teams t ON t.id=m.team_id
      WHERE c.bound_machine_id=? AND c.kind='session_key' AND c.status<>'revoked' AND a.status<>'archived' ORDER BY t.id`);
    // One team (or one project) is the row's scope; several are listed in scopes, and the row names none of them as its own.
    const where = (pcs: string[]): { scope: Scope; scopes?: Scope[] } => {
      const all = new Map<string, Scope>();
      for (const pc of pcs) for (const s of teamsOn.all(pc) as unknown as { team_id: string; project_id: string | null }[]) all.set(s.team_id, { project_id: s.project_id, team_id: s.team_id });
      const L = [...all.values()], one = <T>(v: T[]) => (new Set(v).size === 1 ? v[0]! : null);
      return L.length > 1 ? { scope: { project_id: one(L.map((s) => s.project_id)), team_id: null }, scopes: L } : { scope: L[0] ?? { project_id: null, team_id: null } };
    };
    const waiting = this.d.connector?.waitingPcs() ?? [];
    if (want('folders')) for (const x of waiting) {
      if (!x.paths.length) continue;
      const n = x.paths.length;
      out.push({ id: `folders:${x.pc_id}`, kind: 'folders', source: { kind: 'folders', id: x.pc_id, version: sha256Hex(JSON.stringify(x.paths.map((p) => p.path))).slice(0, 16) }, ...where([x.pc_id]),
        title: `Approve the ${n === 1 ? 'folder' : `${n} folders`} proposed on ${x.pc_name}`, reason: 'Approving a folder lets files be saved into it.', open: { kind: 'pc_folders', id: x.pc_id },
        detail: { kind: 'folders', pc: x.pc_id, paths: x.paths }, actions: [{ id: 'review', label: 'Open PC', path: `/api/pcs/${enc(x.pc_id)}`, input: true }], at: x.paths_since! });
    }
    if (want('connector_version')) {
      const by = new Map<string, typeof waiting>();
      for (const x of waiting) if (x.version) by.set(x.version, [...(by.get(x.version) ?? []), x]);
      for (const [version, L] of by) {
        const on = L.length === 1 ? L[0]!.pc_name : `${L.length} PCs`, path = `/api/connector/versions/${enc(version)}`;
        out.push({ id: `connector_version:${version}`, kind: 'connector_version', source: { kind: 'connector_version', id: version, version: 'pending' }, ...where(L.map((x) => x.pc_id)),
          title: `Approve the connector version ${version} on ${on}`, reason: `Run by ${L.map((x) => x.pc_name).join(', ')}`, open: { kind: 'pc', id: L[0]!.pc_id },
          actions: [
            { id: 'approve', label: 'Approve', path: `${path}/approve`, tone: 'ok', confirm: `Approve connector version ${version}? PCs can then be updated to it, and older versions are retired.`, done: `Connector ${version} approved` },
            { id: 'refuse', label: 'Refuse', path: `${path}/refuse`, tone: 'bad', confirm: `Refuse connector version ${version}? No PC can be updated to it.`, done: `Connector ${version} refused` },
          ], at: Math.min(...L.map((x) => x.version_since!)) });
      }
    }
  }

  /**
   * A stalled assignment stays with the coordinator when the team has one who can act on it. If the task
   * has no other coordinator, the operator sees where pickup stopped and can open the task to resolve it.
   * Running teams only: a paused team's work waits by design.
   */
  private deliveryRows(out: Raw[], scope: (t: string | null) => { project_id: string | null; team_id: string | null }) {
    type W = { id: string; team_id: string; title: string; version: number; status: string; overdue_at: number | null; holder: string; phase: string;
      opened_at: number; seen_at: number | null; delivered_at: number | null; delivery_reason: string | null; pickup: number; lease: number; wait: number | null };
    const now = Date.now();
    const rows = this.db.prepare(`SELECT k.id, k.team_id, k.title, k.version, k.status, k.overdue_at, u.holder_agent_id AS holder, u.phase, u.opened_at,
        u.seen_at, u.delivered_at, u.delivery_reason, t.pickup_minutes AS pickup, t.lease_minutes AS lease, u.access_wait_at AS wait
      FROM task_turns u JOIN tasks k ON k.id=u.task_id JOIN teams t ON t.id=u.team_id
      WHERE u.closed_at IS NULL AND t.status='running'
        AND ((k.status='in_progress' AND k.overdue_at IS NOT NULL)
          OR ((u.seen_at IS NULL OR u.phase='queued') AND COALESCE(u.seen_at,u.delivered_at,u.opened_at) + t.pickup_minutes*60000 < ?)
          OR (u.access_wait_at IS NOT NULL AND u.access_wait_at + t.pickup_minutes*60000 < ?))`).all(now, now) as unknown as W[];
    const hasCoord = this.db.prepare(`SELECT 1 FROM team_members m JOIN agents a ON a.id=m.agent_id
      WHERE m.team_id=? AND m.role='coordinator' AND m.removed_at IS NULL AND a.status<>'archived' AND m.agent_id<>? LIMIT 1`);
    const span = (ms: number) => { const m = Math.max(1, Math.round(ms / 60000)); return m < 90 ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(m / 6) / 10} hours`; };
    const pickupStart = (k: W) => k.wait ?? k.seen_at ?? k.delivered_at ?? k.opened_at;
    type Item = { k: W; overdue: boolean; who: string; state: string | null; stage: 'read' | 'delivered' | 'unreached'; why: ReturnType<typeof deliveryWhy> | null; cat: string; cause: string; canRe: boolean };
    const items: Item[] = [];
    for (const k of rows) {
      // A member on standby keeps its held tasks and waiting reviews (docs/team-dynamics.md): no alert for them.
      if (this.d.teams.dynamics.state(k.team_id, k.holder)) continue;
      const overdue = k.status === 'in_progress' && k.overdue_at !== null, who = this.agentName(k.holder);
      if (hasCoord.get(k.team_id, k.holder)) continue;
      // A run without shell or folders stepped back from it (Teams.blockOwn) and no session with access took it since the pickup time.
      if (k.wait !== null) {
        items.push({ k, overdue: false, who, state: 'Waiting for a session with access', stage: 'read', why: null, cat: 'access',
          cause: `A background run of ${who} on its PC could not do it: it needs a session with shell or folder access. Its reason is in the task's history.`, canRe: REASSIGN_FROM.includes(k.status) });
        continue;
      }
      const why = k.delivered_at || k.seen_at ? null : deliveryWhy(this.db, k.holder, k.id, now);
      const busy = !!why?.waiting_behind || k.delivery_reason === 'chat_in_use';
      if (!overdue) {
        const patience = k.pickup * 60000, calm = busy ? Math.max(patience, 2 * k.lease * 60000) : patience;
        if (now < pickupStart(k) + calm) continue;
      }
      const stage = k.seen_at !== null ? 'read' : k.delivered_at !== null ? 'delivered' : 'unreached';
      const state = stage === 'read' ? (overdue ? 'Read' : 'Read, waiting to start')
        : stage === 'delivered' ? 'Delivered, unread' : why ? deliveryLine(why, k.delivery_reason) : null;
      // Why it could not be solved before it reached the operator.
      const gone = this.d.teams.holderUnreachable(k.team_id, k.holder, k.id, k.delivery_reason), team = this.teamName(k.team_id), role = this.d.teams.roleOf(k.team_id, k.holder) ?? 'worker';
      let cat: string, cause: string;
      if (busy && !overdue) { cat = 'busy'; cause = `${who}'s chat has been busy for ${span(now - k.opened_at)}, and the work arrives when the chat is free.`; }
      else if (gone && this.d.teams.autoMoved(k.id)) { cat = 'moved'; cause = 'The hub already moved it once by itself and it did not arrive either.'; }
      else if (gone && !(k.phase === 'review' ? this.d.teams.reviewCandidate(k.team_id, k.holder, k.id) : this.d.teams.autoCandidate(k.team_id, k.holder))) { cat = 'nobody'; cause = `No other ${k.phase === 'review' ? 'reviewer' : role} in ${team} who takes moved tasks is online and free.`; }
      else { cat = 'nocoord'; cause = `${team} has no ${role === 'coordinator' ? 'other ' : ''}coordinator to decide.`; }
      items.push({ k, overdue, who, state, stage, why, cat, cause, canRe: REASSIGN_FROM.includes(k.status) });
    }
    // Rows of the same holder and the same reason fold into one row that reassigns them all.
    const groups = new Map<string, Item[]>();
    for (const it of items) { const g = `${it.k.team_id}|${it.k.holder}|${it.cat}|${it.overdue}|${it.canRe}|${it.stage}`; (groups.get(g) ?? groups.set(g, []).get(g)!).push(it); }
    for (const list of groups.values()) {
      const first = list[0]!, k = first.k, { overdue, who, state, why, cause } = first;
      const doing = k.phase === 'review' ? 'review' : 'work on';
      const base = `/api/teams/${enc(k.team_id)}/tasks/${enc(k.id)}`;
      if (list.length > 1) {
        const at = Math.min(...list.map((x) => (x.overdue ? x.k.overdue_at! : pickupStart(x.k) + x.k.pickup * 60000)));
        out.push({
          id: `delivery-group:${k.team_id}:${k.holder}:${first.cat}:${first.overdue}:${first.canRe}:${first.stage}`, kind: overdue ? 'overdue' : 'undelivered',
          source: { kind: 'task', id: k.id, version: list.map((x) => `${x.k.id}:${x.k.version}:${x.k.opened_at}:${x.k.delivered_at ?? ''}:${x.k.seen_at ?? ''}:${x.k.delivery_reason ?? ''}`).join(',') }, scope: scope(k.team_id),
          title: `${list.length} tasks waiting for ${who}`,
          reason: overdue ? `Past their check-in time · ${who} still holds them` : `${state ?? 'Not delivered yet'} · waiting for ${who}`,
          open: { kind: 'task', id: k.id, team_id: k.team_id }, group: list.map((x) => ({ id: x.k.id, title: x.k.title, team_id: x.k.team_id })),
          actions: first.canRe ? [{ id: 'reassign', label: 'Reassign all', path: `${base}/reassign`, input: true }] : [], at,
          by: who, offline_since: why && !why.waiting_behind ? why.pc_offline_since : null,
          summary: `${list.map((x) => x.k.title).slice(0, 6).join('; ')}${list.length > 6 ? `; and ${list.length - 6} more` : ''}. ${cause} They stay with ${who} until they reach them or you reassign them.`,
        });
        continue;
      }
      out.push({
        id: `delivery:${k.id}`, kind: overdue ? 'overdue' : 'undelivered',
        source: { kind: 'task', id: k.id, version: `${k.version}:${k.opened_at}:${k.delivered_at ?? ''}:${k.seen_at ?? ''}:${k.delivery_reason ?? ''}${k.wait ? `:${k.wait}` : ''}` }, scope: scope(k.team_id),
        title: k.title,
        reason: overdue ? `Past its check-in time · ${who} still holds it` : `${state} · waiting for ${who} to ${doing} it`,
        open: { kind: 'task', id: k.id, team_id: k.team_id },
        actions: first.canRe ? [{ id: 'reassign', label: 'Reassign', path: `${base}/reassign`, input: true }] : [],
        at: overdue ? k.overdue_at! : pickupStart(k) + k.pickup * 60000,
        by: who, offline_since: why && !why.waiting_behind ? why.pc_offline_since : null,
        summary: overdue ? `${who} has not checked in on it${state ? ` · ${state.charAt(0).toLowerCase()}${state.slice(1)}` : ''}. ${cause} It stays with them until you reassign it.`
          : `${state}. ${cause} It stays with ${who} until it reaches them or you reassign it.`,
      });
    }
  }

  /**
   * An unread, undelivered task question on a running team gets ten minutes to reach the agent, including after a resume.
   * The warning is one row per task and agent and clears when the question is delivered, read or answered.
   */
  private questionRows(out: Raw[], viewerId: string, scope: (t: string | null) => { project_id: string | null; team_id: string | null }) {
    type Q = { id: string; task_id: string; to_agent_id: string; created_at: number; wake_why: string | null; delivery_reason: string | null; title: string; team_id: string | null };
    const cutoff = Date.now() - UNDELIVERED_WAIT_MS;
    for (const m of this.db.prepare(`SELECT * FROM (
        SELECT q.id, q.task_id, q.to_agent_id, q.created_at, q.wake_why, q.delivery_reason, k.title, k.team_id,
          ROW_NUMBER() OVER (PARTITION BY q.task_id, q.to_agent_id ORDER BY q.created_at DESC, q.rowid DESC) AS position
        FROM task_questions q JOIN tasks k ON k.id=q.task_id JOIN teams t ON t.id=k.team_id
        WHERE t.status='running' AND q.author_kind='operator' AND q.delivered_at IS NULL AND q.created_at < ?
          AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.target_kind='team' AND a.target_id=t.id AND a.action='team.resume' AND a.created_at>=?)
          AND NOT EXISTS (SELECT 1 FROM task_question_seen s WHERE s.task_id=q.task_id AND s.agent_id=q.to_agent_id AND s.at>=q.created_at)
          AND NOT EXISTS (SELECT 1 FROM task_questions r WHERE r.task_id=q.task_id AND r.author_kind='agent' AND r.author_id=q.to_agent_id AND (r.reply_to=q.id OR (r.reply_to IS NULL AND r.created_at>q.created_at)))
          AND NOT EXISTS (SELECT 1 FROM attention_dismissals d JOIN task_questions hidden ON hidden.id=d.episode
            WHERE d.user_id=? AND d.kind='dismiss' AND d.record='taskq:' || q.task_id || ':' || q.to_agent_id
              AND (hidden.created_at, hidden.rowid)>=(q.created_at, q.rowid))
        ) WHERE position=1`).all(cutoff, cutoff, viewerId) as unknown as Q[]) {
      const who = this.agentName(m.to_agent_id);
      const why = (m.team_id && this.d.teams.dynamics.state(m.team_id, m.to_agent_id) ? QUESTION_WHY['standby'] : null)
        || (m.wake_why && QUESTION_WHY[m.wake_why])
        || (m.delivery_reason === 'chat_in_use' ? 'The agent’s chat was busy at the last delivery attempt.' : m.delivery_reason && QUESTION_WHY[m.delivery_reason])
        || "Waiting for the agent's PC to pick it up.";
      out.push({ id: `taskq:${m.task_id}:${m.to_agent_id}`, kind: 'task_question_undelivered', source: { kind: 'task', id: m.task_id, version: m.id }, scope: scope(m.team_id),
        title: `Your question on "${m.title}" hasn't reached ${who}`, reason: why, open: { kind: 'task', id: m.task_id, team_id: m.team_id }, actions: [], at: m.created_at + UNDELIVERED_WAIT_MS, by: who,
        summary: `${why} Your question is saved on the task.` });
    }
  }

  /**
   * A woken run that failed for a reason only the operator can fix (the PC reports it with the run's end): the model is not served (HTTP 400)
   * or its credentials are refused. The row stays until the agent's next run clears it, and is not listed once the operator chose a model after
   * the failure (they already acted). It resolves on the agent's page (Model, Change), so it offers Open.
   */
  private failedRunRows(out: Raw[], scope: (t: string | null) => { project_id: string | null; team_id: string | null }) {
    type F = { agent_id: string; machine_id: string; problem: string; updated_at: number; team_id: string | null };
    for (const w of this.db.prepare(`SELECT w.agent_id, w.machine_id, w.problem, w.updated_at,
        COALESCE((SELECT t.team_id FROM tasks t WHERE t.id=w.task_id), (SELECT tm.team_id FROM team_members tm JOIN credentials c ON c.id=tm.credential_id
          WHERE tm.agent_id=w.agent_id AND tm.removed_at IS NULL AND c.bound_machine_id=w.machine_id ORDER BY tm.team_id LIMIT 1)) AS team_id
        FROM wake_runs_by_pc w JOIN agents a ON a.id=w.agent_id
        WHERE w.problem IN ('model_unavailable','model_credentials') AND a.status<>'archived' AND (a.model_chosen_at IS NULL OR a.model_chosen_at < w.updated_at)`).all() as unknown as F[]) {
      const who = this.agentName(w.agent_id), unserved = w.problem === 'model_unavailable';
      out.push({ id: `runfail:${w.agent_id}:${w.machine_id}`, kind: 'run_failed', source: { kind: 'agent', id: w.agent_id, version: `${w.problem}:${w.updated_at}` }, scope: scope(w.team_id),
        title: `${who}'s last run failed`, reason: unserved ? "Last run failed: the model isn't served (400)" : 'Last run failed: the model credentials are missing or invalid',
        open: { kind: 'agent', id: w.agent_id, team_id: w.team_id }, by: who, actions: [], at: w.updated_at,
        summary: unserved ? "The agent's model is listed by its PC but its endpoint refuses it, so its work waits. Choose another model on its page (Model, Change)." : 'On its PC, run hermes model once as the user of that PC, or choose another model on its page.' });
    }
  }

  /**
   * A woken run that ended at a step its PC does not allow (docs/connector.md, "Work folders"): an edit outside the agent's folder and its
   * approved work folders, or a shell command while the agent is set to files only. Only the PC user can allow it, on the connector screen,
   * while the hub can open the affected task when it still has work for this agent. What was refused comes from the run's audit entry.
   */
  private refusedRunRows(out: AwareRow[], scope: (t: string | null) => { project_id: string | null; team_id: string | null }) {
    const questions = new Map((this.d.connector?.workPermissionQuestions?.() ?? []).map(q => [`${q.agent_id}:${q.pc}`, q]));
    type R = { agent_id: string; machine_id: string; updated_at: number; team_id: string | null; details: string | null; pc: string | null;
      task_id: string | null; task_status: string | null; assignee: string | null; reviewer: string | null };
    for (const w of this.db.prepare(`SELECT w.agent_id, w.machine_id, w.updated_at, m.name AS pc,
        t.id AS task_id, t.status AS task_status, t.assignee_agent_id AS assignee, t.reviewer_agent_id AS reviewer,
        COALESCE(t.team_id, (SELECT tm.team_id FROM team_members tm JOIN credentials c ON c.id=tm.credential_id
          WHERE tm.agent_id=w.agent_id AND tm.removed_at IS NULL AND c.bound_machine_id=w.machine_id ORDER BY tm.team_id LIMIT 1)) AS team_id,
        (SELECT e.details FROM audit_events e WHERE e.action='connector.wake_needs_approval' AND e.target_kind='agent' AND e.target_id=w.agent_id
          AND json_extract(e.details,'$.pc')=w.machine_id ORDER BY e.id DESC LIMIT 1) AS details
        FROM wake_runs_by_pc w JOIN agents a ON a.id=w.agent_id LEFT JOIN machines m ON m.id=w.machine_id LEFT JOIN tasks t ON t.id=w.task_id
        WHERE w.state='needs_approval' AND a.status<>'archived'`).all() as unknown as R[]) {
      const who = this.agentName(w.agent_id), pc = w.pc ?? 'its PC';
      let denial: { tool?: string; path?: string } = {};
      try { denial = (JSON.parse(w.details ?? '{}') as { denial?: typeof denial }).denial ?? {}; } catch { /* an entry without a denial */ }
      const tool = typeof denial.tool === 'string' ? denial.tool : null, path = typeof denial.path === 'string' ? denial.path : null;
      const command = tool === 'Bash';
      // FolderSettings: the connector held the wake itself, because what a run in the folder obeys (hooks, servers, settings) changed or was never allowed; `path` then names what changed.
      const settings = tool === 'FolderSettings';
      const damagedPolicy = tool === 'WorkPermissions';
      const activeTask = w.task_status === 'in_review' ? w.reviewer === w.agent_id
        : w.assignee === w.agent_id && (w.task_status === 'blocked' || REASSIGN_FROM.includes(w.task_status ?? ''));
      // An old refusal for a completed or moved task is not a request for operator action.
      if (w.task_id && !activeTask) continue;
      const edit = tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit';
      const read = tool === 'Read' || tool === 'Glob' || tool === 'Grep';
      const reason = damagedPolicy ? 'The connector could not read its saved work permissions' : settings ? (path ?? "Its folder's settings need the PC user's allowance")
        : command ? 'It tried to run a shell command'
        : edit && path ? `It tried to change ${path}`
        : read ? `It tried to ${tool === 'Read' ? 'read a file' : 'search for files'}${path ? ` at ${path}` : ''}`
        : tool && path ? `Its PC refused ${tool} for ${path}`
        : tool ? `Its PC refused ${tool}` : 'The connector did not report which step was refused';
      const question = questions.get(`${w.agent_id}:${w.machine_id}`);
      const next = damagedPolicy ? `Restore work-access.json on ${pc}, then retry the wake.` : question ? 'Review the permission question to grant access and retry.' : settings ? `Check the change on ${pc}'s connector screen before allowing the folder again.`
        : command ? `If the agent needs shell access, review Files and commands under Work folders on ${pc}'s connector screen.`
        : edit ? `If the agent needs to edit there, review its approved Work folders on ${pc}'s connector screen.`
        : read && path ? `If the task needs that location, check the agent's approved Work folders on ${pc}'s connector screen.`
        : read ? `The connector did not report the location. Check the agent's run on ${pc} to find what it tried to access.`
        : `Check the connector log on ${pc} for the refused step.`;
      const id = `runrefused:${w.agent_id}:${w.machine_id}`;
      out.push({ id, record: id, episode: String(w.updated_at), kind: 'run_refused', scope: scope(w.team_id),
        title: damagedPolicy ? `${who} is waiting for its connector settings to be repaired` : settings ? `${who}'s runs wait for its folder to be allowed again` : `${who}'s PC refused a step during its run`,
        reason: `${reason}${/[.!?]$/.test(reason) ? '' : '.'} ${next}`,
        open: question ? { kind: 'work_permission_question', id: question.episode, team_id: question.team_id } : activeTask && w.task_id ? { kind: 'task', id: w.task_id, team_id: w.team_id }
          : { kind: 'agent', id: w.agent_id, team_id: w.team_id }, at: w.updated_at });
    }
  }

  /** The admin's own queues: the active backlog, onboarding, checkout steps, teams paused by the operator or a limit, directives, feedback, vault conflicts and unclear requirements. */
  private async adminRows(out: Raw[], scope: (t: string | null) => { project_id: string | null; team_id: string | null }, want: (src: string) => boolean) {
    if (want('challenge')) for (const c of pendingChallengeDecisions(this.db)) {
      out.push({
        id: 'challenge:' + c.id, kind: 'challenge_decision', source: { kind: 'challenge', id: c.id, version: String(c.turn_revision) },
        scope: scope(c.source_team), scopes: [scope(c.source_team), scope(c.host_team)],
        title: c.question.split(/\r?\n/, 1)[0] || 'Challenge decision', reason: c.host_name + ' has a recommendation for you', by: c.host_name,
        open: { kind: 'challenge', id: c.id, team_id: c.source_team }, actions: [], at: c.updated_at,
      });
    }
    this.waitingRows(out, want);
    if (want('task')) this.deliveryRows(out, scope);
    if (want('agent')) this.failedRunRows(out, scope);
    const kit = this.moduleKit(Date.now());
    for (const s of this.contrib.needsSources) {
      if (!want(s.source)) continue;
      // Only a row of a kind the module declares, under its own prefix: a module cannot pose as another source.
      out.push(...(s.rows?.(kit) ?? []).filter((r) => Object.hasOwn(s.kinds, r.kind) && r.id.startsWith(`${s.source}:`)));
    }
    type Ready = { team_id:string; n:number; changed:number; since:number };
    if (want('backlog')) for (const k of this.db.prepare(`SELECT team_id,COUNT(*) n, SUM(version) changed, MIN(COALESCE(prep_stage_at,created_at)) since
      FROM tasks WHERE status='backlog' AND prep_stage='ready' AND postponed_at IS NULL AND team_id IS NOT NULL GROUP BY team_id`).all() as Ready[]) {
      out.push({ id:'backlog:'+k.team_id,kind:'backlog',source:{kind:'team',id:k.team_id,version:k.n+':'+k.changed},scope:scope(k.team_id),
        // The title names the team: Home lists several teams' rows side by side, and its compact row shows no team.
        title:'Drafts & Backlog · '+k.n+' ready in '+this.teamName(k.team_id),reason:this.teamName(k.team_id),open:{kind:'preparation',id:k.team_id,team_id:k.team_id},
        summary:'Cards ready to start',actions:[],at:k.since,
        detail:{ kind:'ready', total:k.n, tasks:(this.db.prepare(`SELECT k.id,k.title,k.version,p.name project,k.found_from,k.short_summary,k.description,
          k.prep_size AS effort,a.label AS suggested_assignee FROM tasks k JOIN teams t ON t.id=k.team_id
          LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN agents a ON a.id=k.prep_assignee
          WHERE k.team_id=? AND k.status='backlog' AND k.prep_stage='ready' AND k.postponed_at IS NULL
          ORDER BY COALESCE(k.prep_rank,0),k.rowid LIMIT 3`).all(k.team_id) as { id:string; title:string; version:number; project:string|null; found_from:string|null;
            short_summary:string|null; description:string|null; effort:string|null; suggested_assignee:string|null }[])
          .map(({short_summary, description, ...task}) => ({...task, summary:short_summary || hubShortSummary(description)})) } });
    }
    if (want('onboarding')) for (const q of (this.d.onboarding?.list('submitted') ?? []).filter((x) => x.kind !== 'checkout')) {
      out.push({ id: `onboarding:${q.id}`, kind: 'onboarding', source: { kind: 'onboarding_request', id: q.id, version: String(q.version) }, scope: scope(q.team_id ?? null),
        title: `${q.kind === 'vault_agent' ? 'Vault agent' : 'Team'} request from ${q.pc?.name ?? 'a PC'}`, // 2c-2's wording (docs/onboarding.md#a-vault-agent)
        reason: q.kind === 'vault_agent' ? 'One agent for shared folders, no team' : `${q.kind === 'new_team' ? 'A new team' : 'More agents'}, ${q.agents} agent${q.agents === 1 ? '' : 's'}`,
        open: { kind: 'onboarding', id: q.id },
        actions: [{ id: 'approve', label: 'Approve', path: `/api/onboarding/${enc(q.id)}/approve`, input: true }, { id: 'deny', label: 'Deny', path: `/api/onboarding/${enc(q.id)}/deny`, tone: 'bad' }], at: q.waiting_since ?? q.filed_at });
    }
    // "Paired just now" (docs/onboarding.md#paired-just-now): a connector redeemed a PC's code. It stays until the operator
    // says it was them, or revokes the pairing, which also cancels the PC's requests and revokes the keys picked up with it.
    if (want('paired')) for (const x of this.d.onboarding?.newPairings() ?? []) {
      const pc = x.pc_name ?? 'a PC';
      out.push({ id: `paired:${x.id}`, kind: 'paired', source: { kind: 'connector_pairing', id: x.id, version: 'new' }, scope: { project_id: null, team_id: null },
        title: `${pc} paired just now`, reason: [`From ${x.source ?? 'an unknown address'}`, x.version ? `connector ${x.version}` : null, x.platform].filter(Boolean).join(' · '),
        open: { kind: 'pc', id: x.machine_id }, summary: `If this wasn't the PC you added, revoke it: its connector key, its open requests and any agent keys it picked up stop at once.`,
        actions: [{ id: 'keep', label: 'It was me', path: `/api/pairings/${enc(x.id)}/keep`, tone: 'ok' }, { id: 'revoke', label: 'Revoke', path: `/api/pairings/${enc(x.id)}/revoke`, tone: 'bad',
          confirm: "Revoke this PC's pairing? Its agents stop connecting.", done: `Pairing revoked for ${pc}` }], at: x.paired_at });
    }
    // A PC that still runs a retired connector version keeps working but needs the update (docs/connector.md, Connector versions).
    if (want('connector_old')) for (const x of this.d.connector?.pcsOnOldVersion() ?? []) {
      // One click sends the existing update order for the newest approved version (POST /api/pcs/:id/actions); with none approved yet there is only Open.
      const top = this.d.connector?.approvedVersions().at(-1);
      const off = x.auto_update === false ? 'Auto-update is off. On this PC, turn it on or update the connector by hand.' : '';
      out.push({ id: `connector_old:${x.machine_id}`, kind: 'connector_old', source: { kind: 'connector_old', id: x.machine_id, version: x.version }, scope: { project_id: null, team_id: null },
        title: `${x.name} runs an old connector`, reason: `Connector ${x.version} is no longer supported`, open: { kind: 'pc', id: x.machine_id },
        summary: off || (top ? null : 'It keeps working. No newer version is approved yet.'),
        actions: top && x.auto_update !== false ? [{ id: 'update', label: 'Update now', path: `/api/pcs/${enc(x.machine_id)}/actions`, body: { kind: 'update', version: top }, tone: 'ok', confirm: `Update ${x.name} to ${top}?`, done: `${x.name} updated to ${top}` }] : [],
        // How long it has waited: since the version was retired, not since this list was read.
        at: x.since ?? Date.now() });
    }
    if (want('checkout')) for (const c of (await this.d.checkouts?.().catch(() => []) ?? [])) for (const x of c.needs_operator) {
      out.push({ id: `checkout:${c.id}:${x.kind}${x.agent_id ? ':' + x.agent_id : ''}`, kind: 'checkout', source: { kind: 'checkout', id: c.id, version: `${x.kind}:${x.count ?? ''}` }, scope: scope(c.team_id),
        title: CO_STEP[x.kind] ?? 'Checkout step', reason: `Checkout of ${c.team ?? 'a team'}`, open: { kind: 'checkout', id: c.id, team_id: c.team_id },
        // The checkout's own step sentence and its one action (checkout/step.ts), the same text the team page shows.
        ...(c.step ? { step: c.step.text, next: c.step.next } : {}),
        // The step's action names only the row it belongs to (leftovers, a ready checkout, a new PC); other rows read Review.
        actions: [{ id: 'review', label: c.step?.action && c.step.action === CO_ACTION[x.kind] ? c.step.action : 'Review', path: `/api/teams/${enc(c.team_id)}/checkout`, input: true }], at: x.at });
    }
    // A team limit needs an operator decision. Chosen pauses are shown in For awareness and checkouts have their own steps.
    type Pz = { id: string; name: string; paused_reason: string; paused_until: number | null; paused_note: string | null; paused_at: number | null; updated_at: number };
    if (want('pause')) for (const t of this.db.prepare("SELECT id, name, paused_reason, paused_until, paused_note, paused_at, updated_at FROM teams WHERE status='paused' AND paused_reason LIKE 'limit:%'").all() as Pz[]) {
      out.push({ id: `pause:${t.id}`, kind: 'team_pause', source: { kind: 'team', id: t.id, version: `${t.paused_at ?? t.updated_at}:${t.paused_until ?? ''}` }, scope: scope(t.id),
        title: `${t.name} is paused`, reason: pauseLabel(t), open: { kind: 'team', id: t.id, team_id: t.id },
        actions: [{ id: 'resume', label: 'Resume', path: `/api/teams/${enc(t.id)}/resume`, tone: 'ok' }], at: t.paused_at ?? t.updated_at, until: t.paused_until });
    }
    if (want('pause')) {
      const now = Date.now(), day = now - now % 86_400_000;
      const held = this.db.prepare(`SELECT t.id,t.name,b.denied_at,b.denial FROM team_wake_budgets b JOIN teams t ON t.id=b.team_id
        WHERE t.status='running' AND b.denied_at>=?`).all(day) as { id: string; name: string; denied_at: number; denial: string }[];
      for (const t of held) {
        const reason = t.denial === 'usage_disabled' ? 'The budget needs usage reporting on the agent’s PC.'
          : t.denial === 'launch_budget' ? 'The daily wake launch limit was reached.'
            : t.denial === 'turn_limit' ? 'A running wake was stopped at its turn budget.' : 'The next wake would exceed the daily input token budget.';
        out.push({ id: `budget:${t.id}`, kind: 'team_pause', source: { kind: 'team', id: t.id, version: String(t.denied_at) },
          scope: scope(t.id), title: `${t.name} has a wake on hold`, reason,
          open: { kind: 'team', id: t.id, team_id: t.id }, actions: [], at: t.denied_at, until: day + 86_400_000 });
      }
    }
    // A team's attachments at 80 % of their limit wait for the operator to raise it (team settings) or remove old ones.
    if (want('attachments') && this.d.attachments) for (const x of this.d.attachments.nearFull()) {
      const gb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(n / 1024 ** 2)} MB`);
      out.push({ id: `attachments:${x.team.id}`, kind: 'attachments_full', source: { kind: 'team', id: x.team.id, version: `${x.used >= x.limit ? 'full' : 'near'}:${x.limit}` }, scope: scope(x.team.id),
        title: `${x.team.name}'s attachments use ${gb(x.used)} of ${gb(x.limit)}`,
        reason: x.used >= x.limit ? 'New attachments are refused · raise the limit or remove old ones' : 'Near the team\'s limit · raise it or remove old ones',
        open: { kind: 'team', id: x.team.id, team_id: x.team.id },
        actions: [{ id: 'raise', label: 'Raise the limit', path: `/api/teams/${enc(x.team.id)}`, input: true }], at: Date.now() });
    }
    // A team's setup whose next step is the operator's (docs/onboarding.md#setup-progress): Source not asked, Waiting for
    // you, or Returned to the operator. A proposal in review is already the proposal's row. The version is the setup's
    // state, so the row leaves by itself when the state changes; opening it opens the setup details on the team page.
    if (want('setup') && this.d.onboarding) for (const t of this.db.prepare("SELECT id, name FROM teams WHERE status IN ('draft','running','paused')").all() as { id: string; name: string }[]) {
      const s = this.d.onboarding.setupOfTeam(t.id);
      if (!s || !(s.state === 'not_asked' || s.state === 'operator_supplies' || (s.state === 'returned' && s.responsible === 'operator'))) continue;
      const at = (this.db.prepare('SELECT COALESCE(decided_at, updated_at) AS at FROM onboarding_requests WHERE id=?').get(s.request_id) as { at: number } | undefined)?.at ?? 0;
      out.push({ id: `setup:${t.id}`, kind: 'setup', source: { kind: 'onboarding_request', id: s.request_id, version: `${s.state}:${s.proposal?.id ?? ''}` }, scope: scope(t.id),
        title: `Setup: ${s.next.replace(/\.$/, '')}`, reason: `${t.name} · the setup waits for you`, open: { kind: 'setup', id: s.request_id, team_id: t.id }, summary: null, actions: [], at });
    }
    type Dr = { id: string; title: string; version: number; created_at: number };
    if (want('directive')) for (const x of this.db.prepare("SELECT id, title, version, created_at FROM directives WHERE status='active' AND reviewed_at IS NULL").all() as Dr[]) {
      out.push({ id: `directive:${x.id}`, kind: 'directive', source: { kind: 'directive', id: x.id, version: String(x.version) }, scope: { project_id: null, team_id: null },
        title: x.title, reason: 'A rule an agent registered is in force · keep it or edit it', open: { kind: 'directive', id: x.id }, summary: 'An agent registered this rule and it is in force.',
        actions: [{ id: 'review', label: 'Keep', path: `/api/directives/${enc(x.id)}/review`, tone: 'ok' }], at: x.created_at });
    }
    type Rp = { id: string; agent_id: string; title: string; team_id: string | null; created_at: number };
    if (want('suggestion')) for (const x of this.db.prepare("SELECT id, agent_id, title, team_id, created_at FROM directive_reports WHERE status='open'").all() as Rp[]) {
      out.push({ id: `suggestion:${x.id}`, kind: 'directive_suggestion', source: { kind: 'directive_report', id: x.id, version: 'open' }, scope: scope(x.team_id),
        title: x.title, reason: `${this.agentName(x.agent_id)} follows this rule · adopt or retire it`, open: { kind: 'directive_report', id: x.id }, by: this.agentName(x.agent_id), summary: null,
        actions: [{ id: 'adopt', label: 'Adopt', path: `/api/directive-reports/${enc(x.id)}/adopt`, tone: 'ok' }, { id: 'retire', label: 'Retire', path: `/api/directive-reports/${enc(x.id)}/retire` }], at: x.created_at });
    }
    type Fb = { id: string; title: string; severity: string; status_rev: number; created_at: number };
    if (want('feedback')) for (const x of this.db.prepare("SELECT id, title, severity, status_rev, created_at FROM feedback_reports WHERE status='new'").all() as Fb[]) {
      out.push({ id: `feedback:${x.id}`, kind: 'feedback', source: { kind: 'feedback', id: x.id, version: String(x.status_rev) }, scope: { project_id: null, team_id: null },
        title: x.title, reason: `New ${x.severity} feedback · accept it or decide otherwise`, open: { kind: 'feedback', id: x.id }, summary: null,
        actions: [{ id: 'accept', label: 'Accept', path: `/api/feedback/${enc(x.id)}/status`, body: { status: 'accepted' }, tone: 'ok' }, { id: 'triage', label: 'Triage', path: `/api/feedback/${enc(x.id)}/status`, input: true }], at: x.created_at });
    }
    type Cf = { id: string; path: string | null; created_at: number };
    if (want('conflict')) for (const x of this.db.prepare("SELECT c.id, f.path, c.created_at FROM file_conflicts c LEFT JOIN files f ON f.id=c.file_id WHERE c.status='open'").all() as Cf[]) {
      out.push({ id: `conflict:${x.id}`, kind: 'vault_conflict', source: { kind: 'file_conflict', id: x.id, version: 'open' }, scope: { project_id: null, team_id: null },
        title: x.path ?? 'A vault file', reason: 'Choose the version to keep', open: { kind: 'conflict', id: x.id }, summary: null,
        actions: [{ id: 'resolve', label: 'Choose', path: `/api/vault/conflicts/${enc(x.id)}/resolve`, input: true }], at: x.created_at });
    }
    // An entity merge no team can decide (no reviewer to hold graph.review): the operator decides it in Knowledge → Merges.
    type Mg = { id: string; created_at: number; keep_name: string | null; drop_name: string | null };
    if (want('merge')) for (const x of this.db.prepare(`SELECT m.id, m.created_at, ek.name keep_name, ed.name drop_name FROM kg_merge_proposals m LEFT JOIN tasks tk ON tk.id=m.task_id
      LEFT JOIN kg_entities ek ON ek.id=m.keep_id LEFT JOIN kg_entities ed ON ed.id=m.drop_id
      WHERE m.state='pending' AND (tk.id IS NULL OR tk.status IN ('done','cancelled','discarded')) ORDER BY m.created_at, m.id`).all() as Mg[]) {
      out.push({ id: `merge:${x.id}`, kind: 'merge_review', source: { kind: 'merge', id: x.id, version: 'pending' }, scope: { project_id: null, team_id: null },
        title: x.keep_name && x.drop_name ? `Merge ${x.drop_name} into ${x.keep_name}?` : 'Entity merge to decide', reason: 'No one on the knowledge team may review it under the team’s review rule · approve or reject it in Knowledge', open: { kind: 'merge', id: x.id }, summary: null,
        actions: [{ id: 'review', label: 'Review', path: `/api/graph/merges/${enc(x.id)}/decide`, input: true }], at: x.created_at });
    }
    // A legacy unclear requirement (marked with no question): the admin asks the team, or edits or drops it with the usual admin writes.
    type U = { project_id: string; key: string; title: string; body: string | null; fields: string; team_id: string | null; rev: number; updated_at: number; unclear_ask: string | null };
    // An ask still waiting (open, needs more information, or answered by a relay the operator has not settled) keeps the item's row; once settled it is answered, or declined.
    const openAsk = this.db.prepare("SELECT 1 FROM decisions WHERE id=? AND (status IN ('open','needs_info') OR relay_state='pending')");
    const declined = this.db.prepare("SELECT 1 FROM decisions WHERE id=? AND status='declined'");
    if (want('unclear')) for (const x of this.db.prepare("SELECT project_id, key, title, body, fields, team_id, rev, updated_at, json_extract(fields,'$.unclear_ask') AS unclear_ask FROM bp_items WHERE kind IN ('fr','nfr') AND deleted_at IS NULL AND archived=0 AND COALESCE(status,'') <> 'dropped' AND json_extract(fields,'$.unclear')=1").all() as U[]) {
      if (x.unclear_ask && openAsk.get(x.unclear_ask)) continue; // its ask's row stands for it (above)
      out.push({ id: `unclear:${x.project_id}:${x.key}`, kind: 'unclear', source: { kind: 'bp_item', id: `${x.project_id}:${x.key}`, version: String(x.rev) }, scope: { project_id: this.teamProject(x.team_id) ?? x.project_id, team_id: x.team_id },
        title: `${x.key} · ${x.title}`, reason: x.unclear_ask && declined.get(x.unclear_ask) ? 'Marked unclear · its question was declined' : 'Marked unclear · no question was asked', open: { kind: 'item', id: x.key, project_id: x.project_id, team_id: x.team_id }, summary: null,
        actions: [{ id: 'ask_team', label: "Ask the team what's unclear", path: `/api/projects/${enc(x.project_id)}/items/${enc(x.key)}/ask-unclear` }], at: x.updated_at, item: itemOf(x) });
    }
  }

  /**
   * The rows one entrance shows: filtered, counted, then paged. `cursor` is the offset the previous page ended at.
   * `projects` counts the filtered rows per project before paging, so a project's count is exact past the first page.
   */
  /**
   * `aside` is the entrance's For awareness rows this viewer set aside (awareness().later): the one Later list holds them
   * with the Needs you rows and the team page's plan and task rows, so "Later · N" counts every row set aside here.
   * `later.back` names the plan and task records whose Later ended or whose item changed, for the team page to mark.
   */
  async list(v: Viewer, f: NeedsFilter = {}, page: { cursor?: string; limit?: number } = {}, now = Date.now(), aside: LaterItem[] = []) {
    const every = await this.rows(v);
    const { live: all, later } = this.split(v, filtered(every, f), now);
    const plain = this.plainLater(v, f, new Set(every.map((r) => r.id)), now);
    const from = page.cursor ? Math.max(0, Number(page.cursor) || 0) : 0, limit = Math.min(page.limit ?? NEEDS_PAGE, NEEDS_PAGE_MAX);
    const items = all.slice(from, from + limit), projects: Record<string, number> = {};
    for (const r of all) for (const p of new Set((r.scopes ?? [r.scope]).map((s) => s.project_id))) if (p) projects[p] = (projects[p] ?? 0) + 1;
    const set: (LaterRow | LaterItem)[] = [...later, ...aside, ...plain.later].sort((a, b) => a.later.until - b.later.until || a.id.localeCompare(b.id));
    return { items, total: all.length, projects, next_cursor: from + limit < all.length ? String(from + limit) : null,
      later: { items: set, total: set.length, back: plain.back }, filter: { team: f.team ?? null, project: f.project ?? null, review: !!f.review } };
  }
  /**
   * This viewer's Later entries, by record. An entry whose Later ended more than a week ago is deleted first: its row was
   * back from Later for a week (or left), so its "Back from Later" mark is over. Entries written before this rule go the same way.
   */
  private laterSet(v: Viewer, now = Date.now()): Map<string, LaterEntry> {
    this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND kind='later' AND MIN(COALESCE(until, dismissed_at + ?), dismissed_at + ?) < ?")
      .run(v.id, LATER_MAX_MS, LATER_MAX_MS, now - LATER_MAX_MS);
    return new Map((this.db.prepare("SELECT record, episode, until, dismissed_at FROM attention_dismissals WHERE user_id=? AND kind='later'").all(v.id) as LaterEntry[]).map((x) => [x.record, x]));
  }
  /**
   * Whether this viewer's entry `e` still sets its row aside at `version` now. A row whose version changed before the entry's
   * end is back from that moment: the entry's end is moved to now, once, so laterSet deletes it a week later.
   */
  private stillAside(v: Viewer, e: LaterEntry, version: string, now: number): boolean {
    const end = laterEnd(e);
    if (end <= now) return false;
    if (e.episode === version) return true;
    this.db.prepare("UPDATE attention_dismissals SET until=? WHERE user_id=? AND record=? AND kind='later'").run(now, v.id, e.record);
    e.until = now;
    return false;
  }
  /**
   * The plan and task rows this viewer set aside at this entrance: still aside (same version, before the end), or back (the
   * item changed or the time passed) while the item is still there. A record that is a Needs you row now is that row's.
   */
  private plainLater(v: Viewer, f: NeedsFilter, needsIds: Set<string>, now: number): { later: LaterItem[]; back: string[] } {
    const later: LaterItem[] = [], back: string[] = [];
    if (f.review) return { later, back };
    for (const e of this.laterSet(v, now).values()) {
      if (!PLAIN.test(e.record) || needsIds.has(e.record)) continue;
      const x = this.plain(v, e.record);
      if (!x || !match(x.scope, f)) continue;
      if (this.stillAside(v, e, x.source.version, now)) later.push({ ...x, later: { until: laterEnd(e), changes: e.until === null, at: e.dismissed_at } });
      else back.push(e.record);
    }
    return { later, back };
  }
  /** How many rows wait for this viewer at one entrance (after an action: the entrance it was taken from). */
  async total(v: Viewer, f: NeedsFilter = {}, now = Date.now()): Promise<number> { return this.split(v, filtered(await this.rows(v), f), now).live.length; }

  /**
   * This viewer's rows split by Later: the ones set aside now (same version, before their end), and the rest, where a row
   * whose Later ended or whose version changed is marked back_from_later until the viewer sets it aside again, it leaves, or a week passes (laterSet).
   */
  private split(v: Viewer, rows: NeedsRow[], now: number): { live: NeedsRow[]; later: LaterRow[] } {
    const set = this.laterSet(v, now);
    const pins = new Map((this.db.prepare("SELECT record, episode FROM attention_dismissals WHERE user_id=? AND kind='pin'").all(v.id) as { record: string; episode: string }[]).map((x) => [x.record, x.episode]));
    const live: NeedsRow[] = [], later: LaterRow[] = [];
    for (const r of rows) {
      const e = set.get(r.id);
      if (!e) { live.push(pins.get(r.id) === r.source.version ? { ...r, pinned: true } : r); continue; }
      if (this.stillAside(v, e, r.source.version, now)) later.push({ ...r, later: { until: laterEnd(e), changes: e.until === null, at: e.dismissed_at } });
      else live.push({ ...r, back_from_later: true });
    }
    // A pinned row is first, in the order of the rest among themselves; a pin of an older version no longer counts.
    return { live: [...live.filter((r) => r.pinned), ...live.filter((r) => !r.pinned)], later };
  }

  /**
   * Pin one Needs you row to the top of this viewer's list, until its version changes. Only a row that waits for them now, at the
   * version they saw. A row is never pinned and set aside at once: pinning ends its Later.
   */
  async pin(v: Viewer, id: string, version: string, now = Date.now()): Promise<void> {
    const row = (await this.rows(v, id.slice(0, id.indexOf(':')))).find((r) => r.id === id);
    if (!row) throw new KeyError('not_found', 'Nothing to pin: this no longer waits for you.');
    if (row.source.version !== version) throw new KeyError('conflict', 'This changed since you opened it. The list is refreshed.');
    tx(this.db, () => {
      // A pin older than 90 days is of no use any more (its row left or changed), so it goes with this write.
      this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND kind IN ('later','pin') AND (record=? OR dismissed_at<?)").run(v.id, id, now - 90 * 86_400_000);
      this.db.prepare("INSERT INTO attention_dismissals(user_id, record, episode, dismissed_at, kind, until) VALUES (?,?,?,?,'pin',NULL)").run(v.id, id, version, now);
    });
  }

  /** Take a pin off: the row sorts by its tier, reach and age again. */
  unpin(v: Viewer, id: string): void {
    if (!this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND record=? AND kind='pin'").run(v.id, id).changes) throw new KeyError('not_found', 'This is not pinned for you.');
  }

  /**
   * Set one row aside for this viewer (Later): until `until` (epoch ms), or until it changes when `until` is null, and at
   * most LATER_MAX_MS either way. The row is a Needs you row (id, version), a For awareness row (record, episode) or a plan
   * or task row of the team page (record, version: plain()); only one this viewer sees now, at the version they saw.
   * Setting it aside again replaces the earlier choice. Returns when it ends.
   */
  async later(v: Viewer, id: string, version: string, until: number | null, now = Date.now()): Promise<{ until: number; changes: boolean }> {
    const at = id.indexOf(':'), row = at > 0 ? (await this.rows(v, id.slice(0, at))).find((r) => r.id === id) : undefined;
    const seen = row ? row.source.version : this.awareAll(v, {}, now).find((r) => r.record === id)?.episode ?? (PLAIN.test(id) ? this.plain(v, id)?.source.version : undefined);
    if (seen === undefined) throw new KeyError('not_found', 'Nothing to set aside: this is no longer on your list.');
    if (seen !== version) throw new KeyError('conflict', 'This changed since you opened it. The list is refreshed.');
    if (until !== null && until <= now) throw new KeyError('invalid_argument', 'Choose a time in the future.');
    if (until !== null && until > now + LATER_MAX_MS + LATER_SLACK_MS) throw new KeyError('invalid_argument', 'Later lasts at most 7 days.');
    const end = until === null ? null : Math.min(until, now + LATER_MAX_MS);
    tx(this.db, () => {
      // Entries long past their week are of no use any more (the row came back, or left), so they go here.
      this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND kind='later' AND dismissed_at<?").run(v.id, now - 2 * LATER_MAX_MS);
      this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND record=? AND kind IN ('later','pin')").run(v.id, id);
      this.db.prepare("INSERT INTO attention_dismissals(user_id, record, episode, dismissed_at, kind, until) VALUES (?,?,?,?,'later',?)").run(v.id, id, version, now, end);
    });
    return { until: end ?? now + LATER_MAX_MS, changes: end === null };
  }

  /** Bring back: end this viewer's Later on one row; it is listed again at once, without the "Back from Later" mark. */
  bringBack(v: Viewer, id: string): void {
    if (!this.db.prepare("DELETE FROM attention_dismissals WHERE user_id=? AND record=? AND kind='later'").run(v.id, id).changes) throw new KeyError('not_found', 'This is not set aside for you.');
  }

  /**
   * Before a resolving action: the row must still wait for this viewer, at the version they saw, and the action must be
   * one of its one-click actions. Throws conflict (gone or changed) or invalid_argument; returns the row otherwise.
   * The source workflow then checks its own rights again when it runs.
   */
  async check(v: Viewer, id: string, version: string, action: string): Promise<{ row: NeedsRow; act: NeedsAction }> {
    const row = (await this.rows(v, id.slice(0, id.indexOf(':')))).find((r) => r.id === id);
    if (!row) throw new KeyError('conflict', 'This no longer waits for you: someone else resolved it, or it moved on.');
    if (row.source.version !== version) throw new KeyError('conflict', 'This changed since you opened it. The list is refreshed.');
    // A question's option answers it in one click (docs/dashboard-ux.md, Needs you screen); the note becomes the answer's text.
    const opt = row.kind === 'question' && action.startsWith('opt:') && row.detail?.kind === 'question' ? row.detail.options.find((o) => `opt:${o.key}` === action) : undefined;
    const act: NeedsAction | undefined = opt ? { id: action, label: opt.label, path: row.actions[0]!.path, body: { option: opt.key }, noteAs: 'text' } : row.actions.find((a) => a.id === action);
    if (!act) throw new KeyError('invalid_argument', `"${action}" is not an action of this row.`);
    if (act.input) throw new KeyError('invalid_argument', `"${act.label}" needs its own screen.`);
    return { row, act };
  }

  // ───── For awareness ─────

  /**
   * For awareness rows this viewer may see, without the ones they dismissed for the current episode, split by Later like
   * Needs you: a row set aside (same episode, before its end) is under `later`; one whose Later ended or whose episode
   * changed is listed again, marked back_from_later.
   */
  awareness(v: Viewer, f: NeedsFilter = {}, now = Date.now()): { items: AwareRow[]; total: number; later: LaterItem[] } {
    const set = this.laterSet(v, now), items: AwareRow[] = [], later: LaterItem[] = [];
    for (const r of this.awareAll(v, f, now)) {
      const e = set.get(r.record);
      if (!e) { items.push(r); continue; }
      if (this.stillAside(v, e, r.episode, now)) later.push({ id: r.record, kind: r.kind, source: { kind: 'awareness', id: r.record, version: r.episode }, scope: r.scope, title: r.title, reason: r.reason, open: r.open, at: r.at, actions: [], later: { until: laterEnd(e), changes: e.until === null, at: e.dismissed_at } });
      else items.push({ ...r, back_from_later: true });
    }
    return { items, total: items.length, later };
  }
  /**
   * Later on a team page's own rows, which are neither Needs you nor For awareness rows. A team page row by its record, as it is now, when this viewer may read it: a plan requirement (`plan:<team>:<key>`,
   * version its revision, so a clarified or edited requirement is a new version) or a task (`task:<id>`, version its
   * version and its last update, so news from its holder is a change too). Null when it is gone or not theirs to read.
   */
  private plain(v: Viewer, record: string): Omit<LaterItem, 'later'> | null {
    const [kind, ...rest] = record.split(':');
    if (kind === 'plan') {
      const team = rest[0] ?? '', key = rest.slice(1).join(':');
      const t = this.db.prepare('SELECT id, project_id FROM teams WHERE id=?').get(team) as { id: string; project_id: string | null } | undefined;
      if (!t?.project_id || !key || !(v.isAdmin || v.can(t.project_id, 'blueprint'))) return null;
      const i = this.db.prepare("SELECT key, title, status, fields, rev, updated_at FROM bp_items WHERE project_id=? AND key=? AND kind IN ('fr','nfr','hypothesis') AND deleted_at IS NULL AND archived=0").get(t.project_id, key) as { key: string; title: string; status: string | null; fields: string; rev: number; updated_at: number } | undefined;
      if (!i) return null;
      const fl = JSON.parse(i.fields) as Record<string, unknown>, pri = typeof fl['priority'] === 'string' ? fl['priority'] : 'must';
      const word = i.status === 'dropped' || i.status === 'refuted' ? 'Dropped' : i.status === 'verified' || i.status === 'confirmed' ? 'Met' : fl['unclear'] ? 'Unclear' : 'Open';
      return { id: record, kind: 'requirement', source: { kind: 'bp_item', id: `${t.project_id}:${i.key}`, version: String(i.rev) }, scope: { project_id: t.project_id, team_id: t.id },
        title: i.title, reason: `${pri.charAt(0).toUpperCase()}${pri.slice(1)} · ${word}`, open: { kind: 'item', id: i.key, project_id: t.project_id, team_id: t.id }, at: i.updated_at, actions: [] };
    }
    if (kind === 'task') {
      const k = this.db.prepare('SELECT id, team_id, title, status, version, updated_at, overdue_at FROM tasks WHERE id=?').get(rest.join(':')) as { id: string; team_id: string; title: string; status: string; version: number; updated_at: number; overdue_at: number | null } | undefined;
      const p = k ? this.teamProject(k.team_id) : null;
      if (!k || !(v.isAdmin || (p && v.can(p, 'tasks')))) return null;
      return { id: record, kind: 'task', source: { kind: 'task', id: k.id, version: `${k.version}:${k.updated_at}` }, scope: { project_id: p, team_id: k.team_id },
        title: k.title, reason: k.overdue_at ? 'Past its check-in time' : `${k.status.charAt(0).toUpperCase()}${k.status.slice(1).replace(/_/g, ' ')}`, open: { kind: 'task', id: k.id, team_id: k.team_id }, at: k.updated_at, actions: [] };
    }
    return null;
  }
  /** Every For awareness row this viewer may see at this entrance, without the ones they dismissed, newest first. */
  private awareAll(v: Viewer, f: NeedsFilter, now: number): AwareRow[] {
    const out: AwareRow[] = [];
    // Stalled members, only in teams that switched stall warnings on.
    for (const t of this.db.prepare("SELECT * FROM teams WHERE stall_warnings=1 AND status='running'").all() as unknown as (TeamRow & { project_id: string | null })[]) {
      if (!v.isAdmin && !(t.project_id && v.can(t.project_id, 'tasks'))) continue;
      for (const m of this.d.teams.members(t.id) as MemberRow[]) {
        const since = this.d.teams.stallSince(t, m, now);
        if (since === null) continue;
        out.push({ id: `stalled:${t.id}:${m.agent_id}`, kind: 'stalled', record: `member:${t.id}:${m.agent_id}`, episode: String(since), scope: { project_id: t.project_id, team_id: t.id },
          title: `${this.agentName(m.agent_id)} is stalled`, reason: `${t.name} · check-in overdue since ${new Date(since).toISOString().slice(0, 16).replace('T', ' ')} UTC`, open: { kind: 'agent', id: m.agent_id, team_id: t.id }, at: since });
      }
    }
    // Show one awareness row for a pause chosen by the operator or coordinator.
    type Pz = { id: string; name: string; project_id: string | null; paused_reason: string; paused_until: number | null; paused_note: string | null; paused_at: number | null; updated_at: number };
    for (const t of this.db.prepare("SELECT id, name, project_id, paused_reason, paused_until, paused_note, paused_at, updated_at FROM teams WHERE status='paused' AND paused_reason IN ('admin','coordinator')").all() as Pz[]) {
      if (!v.isAdmin && !(t.project_id && v.can(t.project_id, 'tasks'))) continue;
      const at = t.paused_at ?? t.updated_at;
      const episode = t.paused_reason === 'coordinator' ? String(at) : `${at}:admin:${t.paused_until ?? ''}`;
      out.push({ id: `paused:${t.id}`, kind: 'team_paused', record: `team:${t.id}`, episode, scope: { project_id: t.project_id, team_id: t.id },
        title: `${t.name} is paused`, reason: pauseLabel(t), open: { kind: 'team', id: t.id, team_id: t.id }, at, until: t.paused_until });
    }
    // Missed milestones, only in projects that switched them on.
    type M = { project_id: string; key: string; title: string; team_id: string | null; status: string; fields: string; updated_at: number; rev: number; open_req: number };
    for (const x of this.db.prepare(`SELECT i.project_id, i.key, i.title, i.team_id, i.status, i.fields, i.updated_at, i.rev, ${hasOpenRequirement('i')} open_req
      FROM bp_items i JOIN projects p ON p.id=i.project_id
      WHERE p.missed_warnings=1 AND i.kind='milestone' AND i.status IN ('missed','planned','in_progress') AND i.deleted_at IS NULL AND i.archived=0
        AND ${milestoneOpenWorkSql('i')}`).all() as M[]) {
      if (!v.isAdmin && !v.can(x.project_id, 'blueprint')) continue;
      const due = (JSON.parse(x.fields) as { target_at?: number }).target_at ?? null;
      // The one late-milestone function (kinds.ts); the query above already kept only milestones with open work.
      const late = milestoneLate({ status: x.status, target_at: due, open_work: true }, now);
      if (!late) continue;
      out.push({ id: `missed:${x.project_id}:${x.key}`, kind: 'missed_milestone', record: `milestone:${x.project_id}:${x.key}`, episode: `${late.state}:${due ?? ''}`, scope: { project_id: x.project_id, team_id: x.team_id },
        title: x.title, reason: late.state === 'missed' ? 'Milestone missed' : 'Milestone overdue', open: { kind: 'item', id: x.key, project_id: x.project_id, team_id: x.team_id }, at: x.updated_at, revision: x.rev, open_work: !!x.open_req });
    }
    // Claims not supported, in projects this viewer may read. The episode is the support level and the claim's last
    // change: linking, unlinking or removing evidence, or a change to its status or result, changes the claim (with a
    // revision), and a change of the evidence's wording does not. So it only moves forward: a claim that goes weak, then
    // unsupported, then weak again is a new episode, and an earlier dismissal no longer hides it.
    for (const p of this.db.prepare('SELECT id FROM projects').all() as { id: string }[]) {
      if (!v.isAdmin && !v.can(p.id, 'blueprint')) continue;
      for (const c of this.d.blueprint.claimStates(p.id)) {
        if (c.status === 'cut' || c.support === 'supported') continue;
        out.push({ id: `claim:${p.id}:${c.key}`, kind: 'claim_not_supported', record: `claim:${p.id}:${c.key}`, episode: `${c.support}:${c.updated_at}`, scope: { project_id: p.id, team_id: c.team_id },
          title: `${c.key} is ${c.support === 'contradicted' ? 'contradicted' : c.support === 'weak' ? 'weakly supported' : 'not supported'}`, reason: c.title, open: { kind: 'item', id: c.key, project_id: p.id, team_id: c.team_id }, at: c.updated_at });
      }
    }
    // The hub's certificate, for the admin only: one the public authorities do not trust, or one that ends within 14 days. The episode is the
    // state and the day the certificate ends, so a renewed certificate is a new episode and an old dismissal does not hide a later problem.
    if (v.isAdmin && this.d.hubCertificate) {
      const c = this.d.hubCertificate();
      const soon = c.mode === 'public' && c.valid_to != null && c.valid_to - now < 14 * 86_400_000;
      if (c.mode === 'untrusted' || soon) {
        const days = soon ? Math.max(0, Math.ceil((c.valid_to! - now) / 86_400_000)) : 0;
        out.push({ id: 'hub-certificate', kind: 'hub_certificate', record: 'hub:certificate', episode: `${c.mode}:${c.valid_to ?? ''}`, scope: { project_id: null, team_id: null },
          title: soon ? `The hub's certificate ends in ${days} day${days === 1 ? '' : 's'}` : "The hub's certificate is not trusted",
          reason: soon ? 'Renew it before it ends: PCs paired without a hub CA stop connecting when it does.' : "No public certificate authority vouches for it, so Add PC makes no prompt until it is fixed. Install a publicly trusted certificate, or set CA_CERT_FILE (getting-started, Certificates).",
          open: { kind: 'hub', id: 'certificate' }, at: c.valid_to != null && soon ? c.valid_to : now });
      }
    }
    // A proposal of a team this viewer decides for that only the admin accepts (see the optional module documentation): they read it, and
    // it asks them no decision. The admin has it as a Needs you row.
    if (!v.isAdmin) for (const p of this.d.bpRouting.waitingOnAdmin(v.id)) {
      if (!v.can(p.project_id, 'blueprint')) continue;
      out.push({ id: `admin-proposal:${p.id}`, kind: 'proposal_admin', record: `admin-proposal:${p.id}`, episode: String(p.created_at), scope: { project_id: p.project_id, team_id: p.team_id },
        title: p.reason || `Blueprint change, ${p.ops.length} edit${p.ops.length === 1 ? '' : 's'}`, reason: 'Part of this needs the admin', open: { kind: 'proposal', id: p.id, project_id: p.project_id, team_id: p.team_id }, at: p.created_at });
    }
    // A refine request the coordinator has not answered yet: awareness only, the coordinator's proposal is what needs the operator.
    for (const r of this.db.prepare("SELECT r.id, r.requested_at, r.team_id, t.project_id, t.name, json_extract(r.checks, '$.criteria') AS criteria FROM bp_report_requests r JOIN teams t ON t.id=r.team_id WHERE r.kind='plan' AND r.scope_keys IS NOT NULL AND r.answered_at IS NULL AND r.proposal_id IS NULL AND COALESCE(json_extract(r.checks, '$.roadmap'),0)=0").all() as { id: number; requested_at: number; team_id: string; project_id: string | null; name: string; criteria: number | null }[]) {
      if (!v.isAdmin && !(r.project_id && v.can(r.project_id, 'blueprint'))) continue;
      out.push({ id: `refine:${r.id}`, kind: 'refine_waiting', record: `refine:${r.id}`, episode: String(r.requested_at), scope: { project_id: r.project_id, team_id: r.team_id },
        title: `Refining ${r.criteria ? 'acceptance criteria' : 'requirements'} · waiting for the coordinator`, reason: `The coordinator of ${r.name}`, open: { kind: 'team', id: r.team_id, team_id: r.team_id }, at: r.requested_at });
    }
    // Blocking work (docs/blueprint.md §6): one row per project and part whose open issues or questions block an open item.
    // Only blocking items come here, never every open question, and never Needs you: an outside answer is not the operator's
    // decision. The episode is the set of blockers, so a dismissed row comes back when a new item starts blocking.
    for (const p of this.db.prepare("SELECT id, name, kind FROM projects WHERE id IN (SELECT DISTINCT project_id FROM bp_links WHERE rel='blocks')").all() as { id: string; name: string; kind: string }[]) {
      if (!v.isAdmin && !v.can(p.id, 'blueprint')) continue;
      const all = this.d.blueprint.items(p.id), q = questions(all, all, this.d.blueprint.links(p.id), p.kind === 'research', 'open', now);
      const parts = new Map<string | null, typeof q.items>();
      // A project with one team is one part: its project-level blockers count with the team's, as on its card.
      const sole = this.d.blueprint.soleTeam(p.id), part = (r: { team_id: string | null }) => sole ?? r.team_id;
      for (const r of [...q.blocking, ...q.items.filter((i) => i.blocks.length)]) (parts.get(part(r)) ?? parts.set(part(r), []).get(part(r))!).push(r);
      for (const [tid, L] of parts) {
        L.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
        const short = (t: string) => (t.length > 32 ? t.slice(0, 31).replace(/[\s,;:.]+$/, '') + '…' : t);
        const days = Math.floor((now - L[0]!.since) / 86_400_000);
        out.push({ id: `blocking:${p.id}:${tid ?? 'project'}`, kind: 'blocking_work', record: `blocking:${p.id}:${tid ?? 'project'}`, episode: L.map((r) => r.key).sort().join(','),
          scope: { project_id: p.id, team_id: tid }, title: `${L.length} ${L.length === 1 ? 'item blocks' : 'items block'} work in ${p.name}`,
          reason: [L.slice(0, 3).map((r) => `${r.key} ${short(r.title)}`).join(', ') + (L.length > 3 ? ` and ${L.length - 3} more` : ''), `oldest ${days} ${days === 1 ? 'day' : 'days'}`].join(' · '),
          open: { kind: 'questions', id: p.id, project_id: p.id, team_id: tid }, at: L[0]!.since });
      }
    }
    // Changes a team's rule applied without a proposal (docs/blueprint.md §4 Rules): one row per project and team, counting
    // the items changed since this viewer last dismissed it. The episode is the UTC day of the latest change, so a dismissed
    // row comes back only for a change on a later day: at most once a day. Only the last RULES_AWARE_DAYS count, so the
    // read stays small however long a rule has been on.
    type Ru = { project_id: string; team_id: string; team: string | null; rule: string; keys: number; created_at: number };
    const ruled = this.db.prepare("SELECT e.project_id, e.team_id, t.name AS team, json_extract(e.rule,'$.rule') AS rule, json_array_length(e.rule,'$.keys') AS keys, e.created_at FROM bp_events e LEFT JOIN teams t ON t.id=e.team_id WHERE e.rule IS NOT NULL AND e.team_id IS NOT NULL AND e.created_at>? ORDER BY e.created_at").all(now - RULES_AWARE_DAYS * 864e5) as Ru[];
    if (ruled.length) {
      const seen = new Map((this.db.prepare("SELECT record, MAX(dismissed_at) AS at FROM attention_dismissals WHERE user_id=? AND kind='dismiss' AND record LIKE 'rules:%' GROUP BY record").all(v.id) as { record: string; at: number }[]).map((x) => [x.record, x.at]));
      const rows = new Map<string, { project_id: string; team_id: string; team: string; rules: Set<string>; n: number; at: number }>();
      for (const e of ruled) {
        if (!v.isAdmin && !v.can(e.project_id, 'blueprint')) continue;
        const record = `rules:${e.project_id}:${e.team_id}`;
        if (e.created_at <= (seen.get(record) ?? 0)) continue;
        const r = rows.get(record) ?? { project_id: e.project_id, team_id: e.team_id, team: e.team ?? 'A team', rules: new Set<string>(), n: 0, at: 0 };
        r.rules.add(BP_RULES[e.rule as BpRule]?.label ?? e.rule); r.n += e.keys; r.at = Math.max(r.at, e.created_at);
        rows.set(record, r);
      }
      const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      for (const [record, r] of rows) {
        if (!r.n) continue;
        const when = day(r.at) === day(now) ? 'today' : new Date(r.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
        out.push({ id: `rules:${r.project_id}:${r.team_id}`, kind: 'rules_applied', record, episode: day(r.at), scope: { project_id: r.project_id, team_id: r.team_id },
          title: `${r.n} ${r.n === 1 ? 'change' : 'changes'} applied by rules`, reason: `${r.team} · ${[...r.rules].join(', ')} · ${when}`, open: { kind: 'rules', id: r.project_id, team_id: r.team_id, project_id: r.project_id }, at: r.at });
      }
    }
    // Keys approved but not collected yet (the admin's onboarding).
    if (v.isAdmin) for (const q of (this.d.onboarding?.list('approved') ?? [])) {
      out.push({ id: `keys:${q.id}`, kind: 'keys_not_collected', record: `onboarding:${q.id}`, episode: String(q.version), scope: { project_id: null, team_id: q.team_id ?? null },
        title: 'Keys approved, not collected yet', reason: `${q.pc?.name ?? 'The PC'} has not collected them`, open: { kind: 'onboarding', id: q.id }, at: q.waiting_since ?? q.updated_at });
    }
    // A rotated key waiting for its PC's user (docs/onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc):
    // the old key works on until the connector confirms; the key's page has Cancel. The row leaves when the handover ends.
    if (v.isAdmin) {
      for (const h of this.db.prepare(`SELECT r.id, r.filed_at, r.pickup_id, s.credential_id, s.agent_id, m.name AS pc FROM onboarding_requests r
        JOIN onboarding_slots s ON s.request_id=r.id LEFT JOIN machines m ON m.id=r.machine_id
        WHERE r.handover='rotate' AND r.state='approved' AND r.expires_at>?`).all(now) as { id: string; filed_at: number; pickup_id: string | null; credential_id: string; agent_id: string | null; pc: string | null }[]) {
        out.push({ id: `handover:${h.credential_id}`, kind: 'key_handover', record: `handover:${h.credential_id}`, episode: h.id, scope: { project_id: null, team_id: null },
          title: `${this.agentName(h.agent_id)}'s new key: waiting for the PC user`, reason: `${h.pickup_id ? 'Picked up, not confirmed yet' : 'Not allowed on the PC yet'}${h.pc ? ` · ${h.pc}` : ''}`, open: { kind: 'key', id: h.credential_id }, at: h.filed_at });
      }
      // A leak rotation that ended without confirm: the old key stays held (Keys.hold) until the operator rotates again or revokes.
      for (const c of this.db.prepare(`SELECT c.id, c.agent_id, c.created_at, m.name AS pc FROM credentials c LEFT JOIN machines m ON m.id=c.machine_id
        WHERE c.kind='session_key' AND c.status='suspended' AND c.status_reason=? AND NOT EXISTS (SELECT 1 FROM onboarding_requests r JOIN onboarding_slots s ON s.request_id=r.id
          WHERE r.handover='rotate' AND r.state='approved' AND r.expires_at>? AND s.credential_id=c.id)`).all(LEAK_HOLD, now) as { id: string; agent_id: string | null; created_at: number; pc: string | null }[]) {
        out.push({ id: `leak:${c.id}`, kind: 'key_leak_unfinished', record: `leak:${c.id}`, episode: c.id, scope: { project_id: null, team_id: null },
          title: 'Leak rotation not finished: rotate again or revoke', reason: `${this.agentName(c.agent_id)}'s key is held; its logins are refused${c.pc ? ` · ${c.pc}` : ''}`, open: { kind: 'key', id: c.id }, at: c.created_at });
      }
    }
    // Only the PC user can act on these notices. Hub-actionable access requests have their own Needs you cards.
    if (v.isAdmin) this.refusedRunRows(out, (team_id) => ({ team_id, project_id: this.teamProject(team_id) }));
    // The loaded modules' awareness rows (a coordinator's change to an idea), for the admin.
    if (v.isAdmin) {
      const kit = this.moduleKit(now);
      for (const s of this.contrib.needsSources) out.push(...(s.aware?.(kit) ?? []).filter((r) => r.id.startsWith(`${s.source}:`)));
    }
    const gone = new Set((this.db.prepare("SELECT record, episode FROM attention_dismissals WHERE user_id=? AND kind='dismiss'").all(v.id) as { record: string; episode: string }[]).map((x) => `${x.record}\u0000${x.episode}`));
    return out.filter((r) => match(r.scope, f) && (!f.review || r.kind === 'claim_not_supported' || r.kind === 'missed_milestone' || r.kind === 'blocking_work' || r.kind === 'proposal_admin') && !gone.has(`${r.record}\u0000${r.episode}`))
      .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }

  /**
   * Dismiss one visible awareness row or task question delivery notice for this viewer and its current episode.
   * Decisions can be set aside with Later.
   */
  async dismiss(v: Viewer, record: string, episode: string, now = Date.now()): Promise<void> {
    const awareness = this.awareAll(v, {}, now).find((r) => r.record === record);
    const attention = !awareness && record.includes(':') ? (await this.rows(v, record.slice(0, record.indexOf(':')))).find((r) => r.id === record) : undefined;
    if (attention && attention.kind !== 'task_question_undelivered') throw new KeyError('invalid_argument', 'A decision that waits for you cannot be dismissed. Set it aside with Later instead.');
    const current = awareness?.episode ?? attention?.source.version;
    if (current === undefined) throw new KeyError('not_found', 'Nothing to dismiss: it is not on your list.');
    if (current !== episode) throw new KeyError('conflict', 'This changed since you opened it. The list is refreshed.');
    this.db.prepare('INSERT OR IGNORE INTO attention_dismissals(user_id, record, episode, dismissed_at) VALUES (?,?,?,?)').run(v.id, record, episode, now);
  }
}

/**
 * The source route's reply, as JSON for the act route. A reply that is not JSON (a proxy page, an empty body) keeps its
 * status, and an error gets a plain message instead of failing the act with a generic 500.
 */
export function sourceReply(r: { statusCode: number; body: string }): Record<string, unknown> {
  try {
    const j = JSON.parse(r.body) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? j as Record<string, unknown> : { result: j };
  } catch {
    return r.statusCode < 400 ? {} : { error: r.statusCode >= 500 ? 'internal_error' : 'bad_request', message: `The action was refused (HTTP ${r.statusCode}) without a reason. Open it on its own screen to see why.` };
  }
}

const filtered = (rows: NeedsRow[], f: NeedsFilter) => rows.filter((r) => (r.scopes ?? [r.scope]).some((s) => match(s, f)) && (!f.review || r.kind === 'proposal' || r.kind === 'unclear'));

function match(s: { project_id: string | null; team_id: string | null }, f: NeedsFilter): boolean {
  if (f.team && s.team_id !== f.team && !(f.shared && f.project && s.team_id === null)) return false;
  if (f.project && s.project_id !== f.project) return false;
  return true;
}
