/** Team builder and team page API (F4). Registered inside the authenticated /api scope. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { workDestination } from '../connector/workDestination.js';
import type { Db } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import type { Actor } from '../audit/audit.js';
import type { Teams, TaskRow } from '../teams/teams.js';
import type { Requests } from '../teams/requests.js';
import { tagFilter, parseTags, parseTagList, COORDINATOR_FOLDERS_DEFAULT, COORDINATOR_FOLDERS_MAX } from '../teams/teams.js';
import { wakeText } from '../teams/turns.js';
import { SHORT_SUMMARY_MAX } from '../teams/shortSummary.js';
import { KeyError } from '../keys/keys.js';
import type { Component, PersonScope } from '../modules/people.js';
import { approvalsOf, type TeamApprovals } from '../modules/people.js';
import { Keywords } from '../teams/keywords.js';
import { isAdmin, Audit } from '../audit/audit.js';
import { deliveryWhy, wakeBlock } from '../connector/deliveryWhy.js';
import { sniff, type TaskAttachments } from '../shares/taskAttachments.js';
import { ONLINE_MS, type Connector } from '../connector/connector.js';
import type { TeamStart } from '../teams/teamStart.js';
import { registerChallenges } from './challengesApi.js';
import { registerChallengeIdentityApi } from './challengeIdentityApi.js';
import { registerDynamics } from './dynamicsApi.js';

export interface TeamsDeps {
  db: Db; keys: Keys; teams: Teams; approvals: TeamApprovals; decisions?: import('../teams/decisions.js').Decisions;
  /** Opens a new team's Blueprint part (ADR-001, docs/blueprint.md §4): the operator creating a team approves it. */
  openPart?: (teamId: string, actor: Actor, o: { moreTeams: boolean }) => void;
  /** The setup record of the onboarding request that created the team (docs/onboarding.md#setup-progress), for its page. */
  setupOf?: (teamId: string) => unknown;
  /** What the operator still has to approve before the team's agents can wake, by PC (Connector.waitingFor). */
  waitingOf?: (agentIds: string[]) => unknown[];
  /** Task attachments (docs/specification.md, "Task attachments"): counts on the board, the sets on the operator's task screen, and Attach. */
  attachments?: TaskAttachments;
  knowledge?: import('../teams/taskKnowledge.js').TaskKnowledge;
  /** Start team (docs/connector.md, "Reason orders"): one check-in turn per member, woken by its PC's connector. */
  teamStart?: TeamStart;
  connector?: Connector;
  requests?: Requests;
}

/** At most this many pinned teams per operator. */
export const MAX_PINS = 50;

const role = z.string().regex(/^[a-z][a-z0-9_]{0,29}$/);
const limits = z.object({ tasks_per_hour: z.number().int().min(1).optional(), messages_per_hour: z.number().int().min(1).optional(), writes_per_hour: z.number().int().min(1).optional(), channel_bytes_per_hour: z.number().int().min(1).optional(), attachment_bytes: z.number().int().min(1).optional() }).strict();
const member = z.object({ agent_id: z.string(), role, credential_id: z.string().optional() });
const create = z.object({
  name: z.string().trim().min(1).max(80), goal: z.string().trim().min(1).max(4000), members: z.array(member).max(50), grant_messaging: z.boolean().optional(),
  /** Make the team inside this project (no project of its own). */
  project_id: z.string().min(1).max(100).optional(),
  limits: limits.optional(), checkpoints: z.array(z.enum(['done'])).optional(), lease_minutes: z.number().int().min(1).max(1440).optional(),
  max_review_rounds: z.number().int().min(1).max(20).optional(), stall_minutes: z.number().int().min(1).max(1440).optional(),
  keywords: z.array(z.string().max(100)).max(20).optional(),
  /** More teams will join the team's project: it gets its own Blueprint part even as the project's only team (FR-PLAN-12). */
  more_teams: z.boolean().optional(),
});
const patch = z.object({
  name: z.string().trim().min(1).max(80).optional(), goal: z.string().trim().min(1).max(4000).optional(), limits: limits.optional(), checkpoints: z.array(z.enum(['done'])).optional(),
  keywords: z.array(z.string().max(100)).max(20).optional(),
  lease_minutes: z.number().int().min(1).max(1440).optional(), max_review_rounds: z.number().int().min(1).max(20).optional(), stall_minutes: z.number().int().min(1).max(1440).optional(),
  close_on_approve: z.boolean().optional(), coordinator_reviews: z.boolean().optional(), feedback_nudge: z.boolean().optional(), wake_all: z.boolean().optional(), coordinator_decides_blueprint: z.boolean().optional(),
  coordinator_records_done: z.boolean().optional(),
  recruiting: z.enum(['off', 'propose', 'auto']).optional(), recruit_max: z.number().int().min(1).max(20).optional(), recruit_roles: z.array(z.enum(['worker', 'reviewer', 'stakeholder'])).min(1).optional(),
  recruit_template_id: z.string().max(100).nullable().optional(), recruit_days: z.number().int().min(1).max(90).optional(),
});

/** How long a task opened on a relayed request is listed with the backlog (it leaves sooner once someone holds it). */
const RELAYED_DAYS = 7;

export function registerTeams(api: FastifyInstance, d: TeamsDeps, actor: (r: FastifyRequest) => Actor): void {
  const { teams } = d;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  const p = (req: FastifyRequest) => req.params as { id: string; taskId?: string; agentId?: string; role?: string };
  registerDynamics(api, teams, actor);
  registerChallenges(api, d, actor);
  registerChallengeIdentityApi(api, d, actor);

  /**
   * A member's view of a team (see the optional module documentation): with the tasks component, the summary, members (agent labels and
   * roles), the board and the latest status report; never keys, credentials, playbooks, limits, recruits, usage or vault paths.
   * With Blueprint only, the name, project and status.
   */
  // Stall warnings are off unless the team switched them on (migration 0123): every attention surface, the team badges included, reads this.
  const stallWarnings = (id: string) => !!(d.db.prepare('SELECT stall_warnings FROM teams WHERE id=?').get(id) as { stall_warnings: number } | undefined)?.stall_warnings;
  const memberSummary = (t: ReturnType<typeof teams.mustTeam>) => {
    const s = teams.summary(t);
    // A checkout pause names the checkout (docs/checkout.md §3); members never see checkouts, so the reason is withheld.
    return { id: s.id, name: s.name, goal: s.goal, status: s.status, paused_reason: s.paused_reason?.startsWith('checkout:') ? null : s.paused_reason, paused_until: s.paused_until, paused_note: s.paused_note, room_id: s.room_id, members: s.members, agent_ids: s.agent_ids, lead_id: s.lead_id,
      last_activity_at: s.last_activity_at, approvals: s.approvals, counts: s.counts, progress: s.progress, stalled: s.stalled, created_at: s.created_at, updated_at: s.updated_at,
      project_id: s.project_id, review_policy: s.review_policy, stall_warnings: stallWarnings(s.id) };
  };
  // The board's paperclip: how many files a task carries, for the operator and members alike (never a name or a file).
  const withCounts = <T extends { id: string }>(L: T[]) => { const c = d.attachments?.counts(L.map((k) => k.id)); return L.map((k) => ({ ...k, attachments: c?.get(k.id) ?? 0 })); };
  const memberBrief = (t: ReturnType<typeof teams.mustTeam>) => ({ id: t.id, name: t.name, status: t.status, project_id: t.project_id ?? null, tasks: false });
  const memberTaskNotes = <T extends { notes: string[] }>(task: T, member: PersonScope): T =>
    ({ ...task, notes: d.knowledge?.memberNotes(task.notes, member) ?? [] });
  const taskFor = (req: FastifyRequest, task: TaskRow) => {
    const view = teams.taskView(task);
    return req.member ? memberTaskNotes(view, req.member) : view;
  };
  const memberView = (t: ReturnType<typeof teams.mustTeam>, member: PersonScope) => {
    const v = teams.view(t);
    return { ...memberSummary(t), checkpoints: v.checkpoints, close_on_approve: v.close_on_approve,
      members: v.members.map((m) => ({ agent_id: m.agent_id, label: m.label, role: m.role, joined_at: m.joined_at, last_activity_at: m.last_activity_at, stalled: m.stalled, standby: m.standby, standby_stopping: m.standby_stopping, standby_deadline: m.standby_deadline, standby_since: m.standby_since, held_tasks: m.held_tasks })),
      board: withCounts(v.board.map(k => memberTaskNotes(k, member))), status_report: v.status_report, status_requested_at: v.status_requested_at, plan: v.plan };
  };
  /** A team the member may not see answers exactly like an unknown team. */
  const visibleTeam = (req: FastifyRequest, id: string, ...cs: Component[]) => {
    const t = teams.mustTeam(id);
    if (req.member && !cs.some((c) => req.member!.team(t.id, c))) throw new KeyError('not_found', 'team not found');
    return t;
  };

  // Keywords (docs/proposals/team-keywords.md): admins' answers only, never members' or agents' (no MCP tool carries them).
  const K = new Keywords(d.db), audit = new Audit(d.db);
  const withKw = <T extends { id: string; project_id: string | null }>(s: T, tk = K.ofTeam(s.id), pk = s.project_id ? K.ofProject(s.project_id) : []) => ({ ...s, keywords: tk, project_keywords: pk });
  /**
   * The operator's view of a task's open turn (docs/dashboard-ux.md, waiting review): who holds it, since when, whether
   * they have seen it, its due time, for a review the submission it waits on (round: the nth task_submit, as the task
   * screen numbers its rounds), for a holder who has not seen it the hand-off's wake text, and whether the connector
   * delivered it to the holder's session (delivered_at) or why not yet (delivery_reason). Null when nobody holds the task.
   */
  const turnsOf = (ids: string[]) => {
    const v = teams.turns.views(ids), rounds = new Map<string, number>();
    type Run = { task_id: string; agent_id: string; machine_id: string; turn_id: string; route_epoch: number; state: 'running' | 'waiting'; updated_at: number };
    const now = Date.now(), running = new Map<string, { state: Run['state']; at: number }>();
    type Activity = { task_id: string; tool: 'task_start' | 'task_progress'; at: number };
    // Agent task events also exist for work done in a session the connector did not launch.
    const activity = new Map((v.size ? d.db.prepare(`SELECT u.task_id, e.tool, e.created_at AS at
      FROM task_turns u JOIN task_events e ON e.id=(
        SELECT last.id FROM task_events last WHERE last.task_id=u.task_id AND last.actor_id=u.holder_agent_id
          AND last.created_at>=u.opened_at AND last.tool IN ('task_start','task_progress') ORDER BY last.id DESC LIMIT 1
      ) WHERE u.closed_at IS NULL AND u.phase!='queued' AND u.task_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...v.keys()])) as Activity[] : []).map(({ task_id, tool, at }) => [task_id, { tool, at }]));
    if (v.size && d.connector) {
      // Bind fresh connector reports to a named launch, then reuse the check that accepts the current assignment.
      const observed = d.db.prepare(`SELECT w.task_id, w.agent_id, w.machine_id, l.turn_id, l.route_epoch, w.state, w.updated_at
        FROM task_turns u JOIN teams t ON t.id=u.team_id AND t.status='running'
        JOIN wake_runs_by_pc w ON w.task_id=u.task_id AND w.agent_id=u.holder_agent_id
        JOIN connector_reports r ON r.machine_id=w.machine_id
        JOIN machines m ON m.id=w.machine_id AND m.status='active'
        JOIN task_wake_launches l ON l.id=w.run_id AND l.task_id=u.task_id AND l.agent_id=w.agent_id
          AND l.team_id=u.team_id AND l.machine_id=w.machine_id AND l.ended_at IS NULL
        WHERE u.closed_at IS NULL AND u.task_id IN (SELECT value FROM json_each(?))
          AND w.state IN ('running','waiting') AND w.updated_at>? AND r.last_check_in_at>?`)
        .all(JSON.stringify([...v.keys()]), now - ONLINE_MS, now - ONLINE_MS) as unknown as Run[];
      for (const w of observed) {
        if (!d.connector.disconnected(w.machine_id) && d.connector.wakeValidate(w.machine_id, {
          agent_id: w.agent_id, task: w.task_id, turn: w.turn_id, route_epoch: w.route_epoch,
        }).state === 'ready') {
          running.set(w.task_id, { state: w.state, at: w.updated_at });
        }
      }
    }
    const reviews = ids.filter((id) => v.get(id)?.turn.phase === 'review');
    if (reviews.length) for (const r of d.db.prepare(`SELECT task_id, COUNT(*) n FROM task_events WHERE tool='task_submit' AND task_id IN (${reviews.map(() => '?').join(',')}) GROUP BY task_id`).all(...reviews) as { task_id: string; n: number }[]) rounds.set(r.task_id, r.n);
    return (id: string) => {
      const x = v.get(id)?.turn;
      return x ? { phase: x.phase, holder: x.holder, holder_label: d.keys.agent(x.holder)?.label ?? x.holder, since: x.since, seen_at: x.seen_at, due_at: x.due_at,
        delivered_at: x.delivered_at, delivery_reason: x.delivery_reason, access_wait_at: x.access_wait_at ?? null,
        execution: running.get(id) ?? { state: 'unknown', at: null },
        activity: activity.get(id) ?? null,
        ...(x.delivered_at || x.seen_at ? { pc_offline_since: null, waiting_behind: null } : deliveryWhy(d.db, x.holder, id)),
        // A turn its holder has not seen while the holder's wakes fail (Claude Code signed out on its PC) says so, even when delivered.
        wake_block: x.seen_at === null ? wakeBlock(d.db, x.holder) : null,
        round: x.phase === 'review' ? rounds.get(id) ?? null : null, wake_text: x.seen_at === null ? wakeText(x.phase, id) : null } : null;
    };
  };
  const adminView = (t: ReturnType<typeof teams.mustTeam>) => {
    const v = teams.view(t), turn = turnsOf(v.board.map((k) => k.id));
    return withKw({ ...v, stall_warnings: stallWarnings(t.id), board: withCounts(v.board).map((k) => ({ ...k, turn: turn(k.id) })) });
  };
  const setKw = (req: FastifyRequest, id: string, list: string[]) => {
    const before = K.ofTeam(id), after = K.setTeam(id, list);
    if (before.join('\n') !== after.join('\n')) audit.event(actor(req), 'team.keywords', { kind: 'team', id }, { keywords: after });
  };

  api.get('/api/teams', async (req) => {
    const m = req.member;
    const names = new Map((d.db.prepare('SELECT id,name FROM projects').all() as { id: string; name: string }[]).map((p) => [p.id, p.name]));
    const named = <T extends { project_id: string | null }>(t: T) => ({ ...t, project_name: names.get(t.project_id ?? '') ?? null });
    if (!m) {
      const tk = K.allTeams(), pk = K.allProjects();
      return { teams: teams.teams().map((t) => { const s = { ...teams.summary(t), stall_warnings: stallWarnings(t.id) }; return named(withKw(s, tk.get(s.id) ?? [], s.project_id ? pk.get(s.project_id) ?? [] : [])); }) };
    }
    return { teams: teams.teams().filter((t) => m.team(t.id, 'blueprint')).map((t) => named(m.team(t.id, 'tasks') ? { ...memberSummary(t), tasks: true } : memberBrief(t))) };
  });
  // Home Teams card pins: per operator, in pin order, kept in system_settings so they follow the operator across browsers.
  const pinKey = (req: FastifyRequest) => `home.pinned_teams:${req.admin!.id}`;
  const readPins = (req: FastifyRequest): string[] => {
    const row = d.db.prepare('SELECT value FROM system_settings WHERE key=?').get(pinKey(req)) as { value: string } | undefined;
    let ids: unknown = [];
    try { ids = row ? JSON.parse(row.value) : []; } catch { /* unreadable: no pins */ }
    // A deleted team drops out; for a member, so does a team they no longer see.
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && !!teams.team(x) && (!req.member || req.member.team(x, 'blueprint'))) : [];
  };
  api.get('/api/teams/pins', async (req) => ({ team_ids: readPins(req) }));
  api.put('/api/teams/pins', async (req) => {
    const ids = [...new Set(body(z.object({ team_ids: z.array(z.string().min(1).max(100)).max(MAX_PINS) }).strict(), req).team_ids)];
    const unknown = ids.filter((id) => !teams.team(id) || (req.member && !req.member.team(id, 'blueprint')));
    if (unknown.length) throw new KeyError('invalid_argument', `team_ids: no such team ${unknown.join(', ')}`);
    d.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(pinKey(req), JSON.stringify(ids), Date.now());
    return { team_ids: ids };
  });
  // Folders every coordinator reads (docs/authorization.md): the operator's alone; the hub gives or takes them in every live team at once.
  api.get('/api/settings/coordinator-folders', async () => ({ folders: teams.coordinatorFolders(), defaults: [...COORDINATOR_FOLDERS_DEFAULT], vault_alias: teams.vaultAlias }));
  api.put('/api/settings/coordinator-folders', async (req) => {
    const b = body(z.object({ folders: z.array(z.string().min(1).max(500)).max(COORDINATOR_FOLDERS_MAX) }).strict(), req);
    return { ...teams.setCoordinatorFolders(b.folders, actor(req)), vault_alias: teams.vaultAlias };
  });
  // Project shortcuts share the Home team's visibility and live beside the separate team preferences.
  const projectPinKey = (req: FastifyRequest) => `home.pinned_projects:${req.admin!.id}`;
  const pinnableProjects = (req: FastifyRequest) => new Set(teams.teams()
    .filter((t) => !req.member || req.member.team(t.id, 'blueprint')).map((t) => t.project_id).filter((id): id is string => !!id));
  const projectPins = (req: FastifyRequest, visible: Set<string>): string[] => {
    const row = d.db.prepare('SELECT value FROM system_settings WHERE key=?').get(projectPinKey(req)) as { value: string } | undefined;
    let ids: unknown;
    try { ids = row ? JSON.parse(row.value) : []; } catch { return []; }
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && visible.has(id)) : [];
  };
  api.get('/api/projects/pins', async (req) => ({ project_ids: projectPins(req, pinnableProjects(req)) }));
  api.put('/api/projects/pins', async (req) => {
    const { project_id, pinned } = body(z.object({ project_id: z.string().min(1).max(100), pinned: z.boolean() }).strict(), req);
    const visible = pinnableProjects(req);
    if (!visible.has(project_id)) throw new KeyError('invalid_argument', 'No such project in your team list.');
    const ids = new Set(projectPins(req, visible));
    if (pinned) ids.add(project_id); else ids.delete(project_id);
    if (ids.size > MAX_PINS) throw new KeyError('invalid_argument', `You can pin up to ${MAX_PINS} projects.`);
    const project_ids = [...ids];
    d.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(projectPinKey(req), JSON.stringify(project_ids), Date.now());
    return { project_ids };
  });
  // Teams Organize choice: per operator, stored like the pins. A missing or unknown stored value reads as '' (Attention).
  const ORGANIZE = ['', 'status', 'project', 'name'] as const;
  const organizeKey = (req: FastifyRequest) => `teams.organize:${req.admin!.id}`;
  // Stored as JSON (system_settings.value must be valid JSON).
  api.get('/api/teams/organize', async (req) => {
    const row = d.db.prepare('SELECT value FROM system_settings WHERE key=?').get(organizeKey(req)) as { value: string } | undefined;
    let v: unknown = '';
    try { v = row ? JSON.parse(row.value) : ''; } catch { /* unreadable: Attention */ }
    return { organize: ORGANIZE.find((o) => o === v) ?? '' };
  });
  api.put('/api/teams/organize', async (req) => {
    const { organize } = body(z.object({ organize: z.enum(ORGANIZE) }).strict(), req);
    d.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(organizeKey(req), JSON.stringify(organize), Date.now());
    return { organize };
  });
  // The Teams keyword filter: per operator, stored like Organize. '' is All; a keyword no longer known reads as All.
  const keywordKey = (req: FastifyRequest) => `teams.keyword:${req.admin!.id}`;
  api.get('/api/teams/keyword', async (req) => {
    const row = d.db.prepare('SELECT value FROM system_settings WHERE key=?').get(keywordKey(req)) as { value: string } | undefined;
    let v: unknown = '';
    try { v = row ? JSON.parse(row.value) : ''; } catch { /* unreadable: All */ }
    return { keyword: typeof v === 'string' && K.known().includes(v) ? v : '' };
  });
  api.put('/api/teams/keyword', async (req) => {
    const { keyword } = body(z.object({ keyword: z.string().max(100) }).strict(), req);
    const v = keyword ? K.valid([keyword])[0]! : '';
    d.db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(keywordKey(req), JSON.stringify(v), Date.now());
    return { keyword: v };
  });
  api.post('/api/teams', async (req, reply) => {
    const { keywords, more_teams, ...b } = body(create, req);
    if (keywords) K.valid(keywords); // refused before the team exists
    const t = teams.create(b, actor(req));
    if (keywords) setKw(req, t.id, keywords);
    d.openPart?.(t.id, actor(req), { moreTeams: more_teams === true });
    reply.code(201);
    return { team: adminView(teams.mustTeam(t.id)), warnings: teams.chatWarnings(t.id) };
  });
  /** The actor for a routed act on this team, as the team approvals record it: an active approver, or the admin. */
  const routed = (req: FastifyRequest, teamId: string) => (d.approvals ? d.approvals.act(actor(req), req.member, teamId, 'team not found') : actor(req));
  const teamOut = (req: FastifyRequest, t: ReturnType<typeof teams.mustTeam>) => (req.member ? memberView(t, req.member) : { ...teams.view(t), stall_warnings: stallWarnings(t.id) });
  api.get('/api/teams/:id', async (req) => {
    if (req.member) return { team: memberView(visibleTeam(req, p(req).id, 'tasks'), req.member) };
    const t = teams.mustTeam(p(req).id), setup = d.setupOf?.(t.id) ?? null;
    const waiting = d.waitingOf?.(teams.members(t.id).map((m) => m.agent_id)) ?? [];
    return { team: { ...adminView(t), placed_recruits: d.connector?.placedRecruits(t.id) ?? [] }, ...(setup ? { setup } : {}), ...(waiting.length ? { waiting_for: waiting } : {}) };
  });
  api.patch('/api/teams/:id', async (req) => {
    const { keywords, ...b } = body(patch, req), id = p(req).id;
    teams.mustTeam(id);
    if (keywords) K.valid(keywords); // refused before anything changes
    if (Object.keys(b).length || !keywords) teams.update(id, b, actor(req));
    if (keywords) setKw(req, id, keywords);
    return { team: adminView(teams.mustTeam(id)) };
  });
  // Start a draft team: the operator, or one of its active approvers.
  api.post('/api/teams/:id/start', async (req) => ({ team: teamOut(req, teams.start(p(req).id, routed(req, p(req).id))) }));
  // An optional end time (any length: the operator's) and reason (see the optional module documentation); on a paused team it changes that pause.
  api.post('/api/teams/:id/pause', async (req) => {
    const b = body(z.object({ reason: z.string().max(200).optional(), until: z.number().int().positive().nullable().optional() }).strict(), req);
    return { team: teams.view(teams.pause(p(req).id, 'admin', actor(req), { until: b.until ?? null, note: b.reason ?? null })) };
  });
  api.post('/api/teams/:id/resume', async (req) => ({ team: teams.view(teams.resume(p(req).id, actor(req))) }));
  api.post('/api/teams/:id/stop', async (req) => ({ team: teams.view(teams.stop(p(req).id, actor(req))) }));
  // Start team: the operator only (an admin route), audited; a paused team is resumed first.
  api.post('/api/teams/:id/start-turns', async (req) => {
    if (!d.teamStart) throw new KeyError('invalid_state', 'This hub does not talk to connectors.');
    return d.teamStart.start(p(req).id, actor(req));
  });
  api.get('/api/teams/:id/start-turns', async (req) => {
    if (!d.teamStart) throw new KeyError('invalid_state', 'This hub does not talk to connectors.');
    return d.teamStart.state(p(req).id);
  });
  api.post('/api/teams/:id/members/:agentId/finish-recruit', async (req) => {
    if (!d.connector) throw new KeyError('invalid_state', 'This hub does not talk to connectors.');
    body(z.object({}).strict(), req);
    return d.connector.retirePlacedRecruit(p(req).id, p(req).agentId!, teams, actor(req));
  });
  api.post('/api/teams/:id/members', async (req) => {
    teams.addMember(p(req).id, body(member, req), actor(req));
    return { team: teams.view(teams.mustTeam(p(req).id)), warnings: teams.chatWarnings(p(req).id) };
  });
  api.patch('/api/teams/:id/members/:agentId', async (req) => {
    teams.setTakesMoved(p(req).id, p(req).agentId!, body(z.object({ takes_moved: z.boolean() }).strict(), req).takes_moved, actor(req));
    return { team: teams.view(teams.mustTeam(p(req).id)) };
  });
  api.delete('/api/teams/:id/members/:agentId', async (req) => {
    teams.removeMember(p(req).id, p(req).agentId!, actor(req));
    return { team: teams.view(teams.mustTeam(p(req).id)) };
  });
  api.put('/api/teams/:id/roles/:role', async (req) => {
    teams.setPlaybook(p(req).id, p(req).role!, body(z.object({ playbook: z.string().min(1).max(8000) }), req).playbook, actor(req));
    return { team: teams.view(teams.mustTeam(p(req).id)) };
  });
  api.get('/api/teams/:id/handoff', async (req) => teams.handoff(teams.mustTeam(p(req).id)));
  api.get('/api/teams/:id/completed', async (req) => {
    const t = visibleTeam(req, p(req).id, 'tasks');
    // Keep the list small enough to browse even after years of work. Full text and lineage are read when a task is selected.
    const rows = d.db.prepare(`SELECT id, title, dismissed_at, plan_refs, assignee_agent_id, reviewer_agent_id,
        COALESCE((SELECT created_at FROM task_events e WHERE e.task_id=k.id AND e.to_status='done' ORDER BY e.id DESC LIMIT 1), updated_at) AS done_at
      FROM tasks k WHERE team_id=? AND status='done' ORDER BY done_at DESC, k.id`).all(t.id) as unknown as (TaskRow & { done_at: number })[];
    // The row badges come from one grouped query per table, not one per row: submissions (reviews), returns for changes,
    // the first start, and the questions asked. Files come from the attachment counts the detail view already uses.
    const ids = JSON.stringify(rows.map((k) => k.id));
    const events = new Map((rows.length ? d.db.prepare(`SELECT task_id, SUM(to_status='in_review') AS reviews,
        SUM(to_status='changes_requested') AS returned, MIN(CASE WHEN to_status='in_progress' THEN created_at END) AS started_at
      FROM task_events WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id`).all(ids) as { task_id: string; reviews: number; returned: number; started_at: number | null }[] : [])
      .map((e) => [e.task_id, e]));
    const questions = new Map((rows.length ? d.db.prepare(`SELECT task_id, COUNT(*) AS n FROM task_questions
      WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id`).all(ids) as { task_id: string; n: number }[] : []).map((q) => [q.task_id, q.n]));
    const files = d.attachments?.counts(rows.map((k) => k.id)) ?? new Map<string, number>();
    const tasks = rows.map((k) => {
      const e = events.get(k.id);
      return { id: k.id, title: k.title, done_at: k.done_at, hidden: !!k.dismissed_at,
        assignee: k.assignee_agent_id ? d.keys.agent(k.assignee_agent_id)?.label ?? null : null,
        reviewer: k.reviewer_agent_id ? d.keys.agent(k.reviewer_agent_id)?.label ?? null : null,
        refs: teams.refsOf(k),
        reviews: Number(e?.reviews ?? 0), returned: Number(e?.returned ?? 0), files: files.get(k.id) ?? 0,
        questions: questions.get(k.id) ?? 0, started_at: e?.started_at ?? null };
    });
    const refs = [...new Set(tasks.flatMap((k) => k.refs))];
    const project = t.project_id && (!req.member || req.member.has(t.project_id, 'blueprint')) ? t.project_id : null;
    const items = refs.length && project
      ? d.db.prepare(`SELECT key, kind, title FROM bp_items WHERE project_id=? AND deleted_at IS NULL
          AND key IN (SELECT value FROM json_each(?))`).all(project, JSON.stringify(refs))
      : [];
    return { tasks, items, team: t.name, project_id: project };
  });
  api.get('/api/teams/:id/tasks/:taskId', async (req) => {
    const t = teams.task(p(req).taskId!);
    // Out of a member's grant reads like a task that does not exist.
    if (!t || t.team_id !== p(req).id || (req.member && !req.member.team(t.team_id, 'tasks'))) return { task: null, events: [] };
    const events = teams.taskEvents(t.id) as { actor_kind: string; actor_id: string | null }[];
    // A member sees no console user id: the operator's events carry a null actor id.
    // A member gets the count only here; an approver reads the files through the review's routes while the task waits for them.
    const count = d.attachments?.count(t.id) ?? 0;
    const completion: { criteria?: unknown[] } = {};
    if (t.status === 'done') {
      const project = teams.mustTeam(t.team_id).project_id;
      const refs = teams.refsOf(t);
      if (project && refs.length && (!req.member || req.member.has(project, 'blueprint'))) {
        completion.criteria = d.db.prepare(`WITH refs(key) AS (SELECT value FROM json_each(?))
          SELECT key,title,status FROM bp_items WHERE project_id=? AND kind='ac' AND archived=0 AND deleted_at IS NULL
          AND (key IN refs OR parent_key IN refs) ORDER BY parent_key,position,key`).all(JSON.stringify(refs), project);
      }
    }
    const relevant_knowledge = d.knowledge?.console(t.id,t.team_id,req.member,d.approvals) ?? [];
    const lineage = d.requests?.taskLineage(t.id, req.member?.teams('tasks')) ?? null;
    const architecture_note = t.status === 'done' ? t.architecture_note ?? null : null;
    const architectureReviewer = t.architecture_requested && !architecture_note ? teams.architectureReviewer(t) : null;
    const architecture_reviewer = architectureReviewer ? d.keys.agent(architectureReviewer)?.label ?? null : null;
    if (req.member) return { relevant_knowledge, task: { ...taskFor(req, t), ...completion, attachments_count: count, lineage, architecture_note, architecture_reviewer }, events: events.map((e) => (e.actor_kind === 'admin' ? { ...e, actor_id: null } : e)) };
    const recorded_tokens = t.status === 'done' ? d.connector?.wakeBudget.recordedTaskTokens(t.team_id, t.id) ?? null : null;
    const walkthrough_tokens_missing = t.status === 'done' && !!architecture_note && (d.connector?.wakeBudget.walkthroughTokensMissing(t.team_id, t.id) ?? false);
    return { relevant_knowledge, task: { ...teams.taskView(t), ...completion, people_changes: teams.taskPeopleChanges(t), operator_brief: t.operator_brief ?? null, attachments_count: count, attachments: d.attachments?.consoleView(t.id) ?? { brief: null, rounds: [] }, turn: turnsOf([t.id])(t.id), module_panels:teams.taskPanel?.(t.id) ?? [], recorded_tokens, walkthrough_tokens_missing, lineage, architecture_note, architecture_reviewer }, events };
  });
  // Questions about a task (docs/task-questions.md): the thread for whoever sees the task; asking is the operator's (it wakes an agent).
  const taskOf = (req: FastifyRequest) => {
    const t = teams.task(p(req).taskId!);
    if (!t || t.team_id !== p(req).id || (req.member && !req.member.team(t.team_id, 'tasks'))) return null;
    return t;
  };
  const knowledgeTask = (req: FastifyRequest) => {
    if (req.member || !isAdmin(actor(req))) throw new KeyError('denied','Only the operator can edit task knowledge.');
    const task = taskOf(req);
    if (!task || !d.knowledge) throw new KeyError('not_found','Task not found.');
    return { task, team:p(req).id, knowledge:d.knowledge };
  };
  api.post('/api/teams/:id/tasks/:taskId/knowledge', async req => {
    const { task, team, knowledge } = knowledgeTask(req);
    const input = body(z.object({kind:z.enum(['note','decision']),source:z.string().trim().min(1).max(1024),reason:z.string().trim().min(1).max(500),section:z.string().trim().max(200).optional()}).strict(),req);
    await knowledge.attach(task.id,team,input);
    return { relevant_knowledge:knowledge.console(task.id,team,undefined,d.approvals) };
  });
  api.delete('/api/teams/:id/tasks/:taskId/knowledge/:referenceId', async req => {
    const { task, team, knowledge } = knowledgeTask(req);
    knowledge.remove(task.id,(req.params as {referenceId:string}).referenceId);
    return { relevant_knowledge:knowledge.console(task.id,team,undefined,d.approvals) };
  });
  api.get('/api/teams/:id/tasks/:taskId/questions', async (req) => {
    const t = taskOf(req), q = teams.questions;
    if (!t || !q) return { thread: [], people: [] };
    const label = (id: string) => (d.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined)?.label ?? id;
    return { thread: q.thread(t.id, actor(req).id), people: q.addressees(t).map((x) => ({ ...x, label: label(x.agent_id) })) };
  });
  api.post('/api/teams/:id/tasks/:taskId/questions', async (req) => {
    if (req.member) throw new KeyError('denied', 'Only the operator asks an agent a question.');
    const t = taskOf(req);
    if (!t || !teams.questions) throw new KeyError('not_found', 'task not found');
    const b = body(z.object({ agent_id: z.string().min(1).max(100), body: z.string().max(4000), reply_to: z.string().min(1).max(100).optional() }).strict(), req);
    return teams.questions.ask(actor(req), t.id, b.agent_id, b.body, b.reply_to);
  });
  // The operator's Attach: images and HTML mockups added to the brief as its next version (a path given again replaces
  // that file). At most 1 MB of files a call, the task's version guards a stale screen, and every limit is the hub's.
  const ATTACH_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/html'];
  const attachBody = z.object({ files: z.array(z.object({ path: z.string().min(1).max(200), content: z.string().max(1_500_000), encoding: z.literal('base64') }).strict()).min(1).max(20), version: z.number().int().min(1) }).strict();
  api.post('/api/teams/:id/tasks/:taskId/attachments', async (req) => {
    if (req.member || !d.attachments) throw new KeyError('denied', 'Only the operator attaches files to a brief.');
    const t = teams.task(p(req).taskId!);
    if (!t || t.team_id !== p(req).id) throw new KeyError('not_found', 'task not found');
    const b = body(attachBody, req);
    if (b.version !== t.version) throw new KeyError('conflict', 'The task changed since you opened it. Reopen it and attach again.');
    for (const f of b.files) {
      const type = sniff(Buffer.from(f.content, 'base64'));
      if (!ATTACH_TYPES.includes(type)) throw new KeyError('invalid_argument', `"${f.path}" is not a PNG, JPEG, GIF, WebP or HTML file.`);
    }
    const A = d.attachments, w = { agentId: null, credId: null, actor: actor(req) };
    const staged = (await A.stage(w, b.files, undefined))!;
    try { A.inTx(() => { A.touchTask(t.id, t.version); A.commit(t, 'brief', staged, w); }); } catch (e) { staged.refund(); throw e; }
    const k = teams.task(t.id)!;
    return { task: { ...teams.taskView(k), attachments_count: A.count(k.id), attachments: A.consoleView(k.id) } };
  });
  api.post('/api/teams/:id/tasks/:taskId/approve', async (req) => ({ task: taskFor(req, teams.approve(p(req).id, p(req).taskId!, routed(req, p(req).id))) }));
  api.post('/api/teams/:id/tasks/:taskId/close', async (req) => {
    const b = body(z.strictObject({ version: z.number().int().positive(), note: z.string().trim().min(1).max(1000) }), req);
    const { id, taskId } = p(req);
    return { task: teams.taskView(teams.adminClose(id, taskId!, b, actor(req))) };
  });
  // A person's verdict on a submitted task that no agent reviews (see the optional module documentation).
  api.post('/api/teams/:id/tasks/:taskId/verdict', async (req) => {
    const b = z.object({ decision: z.enum(['approve', 'request_changes']), comments: z.string().max(8000).default(''), version: z.number().int().min(1) }).strict().parse(req.body ?? {});
    return { task: taskFor(req, teams.personReview(p(req).id, p(req).taskId!, b, routed(req, p(req).id))) };
  });
  // Whether a task needs review (review policy): required or none, with the reason, audited. In review → none approves it.
  api.post('/api/teams/:id/tasks/:taskId/review', async (req) => {
    const b = z.object({ review: z.enum(['required', 'none']), reason: z.string().trim().min(1).max(400) }).strict().parse(req.body ?? {});
    const who = routed(req, p(req).id);
    // An approver switches a task's review only where the project lets the task decide (per_task); the policy stays admin-only.
    if (req.member && teams.reviewPolicy(p(req).id) !== 'per_task') throw (d.approvals ?? approvalsOf(d.db)).refusal("Only an admin can change a task's review under this project's review policy.");
    return { task: teams.taskView(teams.adminSetReview(p(req).id, p(req).taskId!, b.review, b.reason, who)) };
  });
  const prepSelection = z.object({ id:z.string().min(1).max(100), version:z.number().int().min(1) }).strict();
  api.post('/api/teams/:id/preparation/go', async (req) => {
    const b=body(z.object({ cards:z.array(prepSelection).min(1).max(200), top:z.boolean().optional() }).strict(),req);
    return { cards:teams.adminPreparationGo(p(req).id,b.cards,actor(req),b.top).map((card)=>({ task:teams.taskView(card.task),note:card.note })) };
  });
  const draftEdit = z.object({ version: z.number().int().min(1), title: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(20000).nullable().optional(), ready: z.boolean().optional() }).strict();
  api.patch('/api/teams/:id/preparation/:taskId', async (req) => ({
    task: teams.taskView(teams.adminUpdateDraft(p(req).id, p(req).taskId!, body(draftEdit, req), actor(req))),
  }));
  api.post('/api/teams/:id/preparation/:taskId/rank', async (req) => {
    const version = z.number().int().min(1);
    const { version: current, ...position } = body(z.union([
      z.object({ version, direction: z.enum(['top','up','down']) }).strict(),
      z.object({ version, target: z.string().min(1).max(100), targetVersion: version }).strict(),
    ]),req);
    return { task: teams.taskView(teams.adminPreparationRank(p(req).id,p(req).taskId!,current,position,actor(req))) };
  });
  // The operator's backlog: accept (backlog → open), discard (backlog → discarded, kept for history), demote (open or
  // live → backlog). Audited; the creator and the coordinators get a notice.
  const backlogNote = z.object({ note: z.string().max(1000).nullable().optional() }).strict();
  api.post('/api/teams/:id/tasks/:taskId/accept', async (req) => ({ task: teams.taskView(teams.adminAccept(p(req).id, p(req).taskId!, body(backlogNote, req).note?.trim() || null, actor(req))) }));
  api.post('/api/teams/:id/tasks/:taskId/discard', async (req) => ({ task: teams.taskView(teams.adminDiscard(p(req).id, p(req).taskId!, body(backlogNote, req).note?.trim() || null, actor(req))) }));
  api.post('/api/teams/:id/tasks/:taskId/demote', async (req) => ({ task: teams.taskView(teams.adminDemote(p(req).id, p(req).taskId!, body(backlogNote, req).note?.trim() || null, actor(req))) }));
  // Stop a live task (the task page's Stop): block (Unblock brings it back) or cancel; demote above is the third way.
  // The operator only: the worker is told to stop and the coordinator gets one notice.
  api.post('/api/teams/:id/tasks/:taskId/block', async (req) => ({ task: teams.taskView(teams.adminBlock(p(req).id, p(req).taskId!, body(backlogNote, req).note?.trim() || null, actor(req))) }));
  api.post('/api/teams/:id/tasks/:taskId/cancel', async (req) => ({ task: teams.taskView(teams.adminCancel(p(req).id, p(req).taskId!, body(backlogNote, req).note?.trim() || null, actor(req))) }));
  // Record past work as done (docs/teams.md, "Record past work"): the operator, always. No review round, no files; audited.
  const recordBody = z.object({
    title: z.string().trim().min(1).max(200), description: z.string().max(20000).optional(), summary: z.string().trim().min(1).max(20000),
    refs: z.array(z.string().max(16)).max(20).optional(), tags: z.array(z.string().max(24)).max(8).optional(), fixes: z.string().max(100).optional(),
  }).strict();
  api.post('/api/teams/:id/tasks/record', async (req) => {
    const b = body(recordBody, req);
    return { task: teams.taskView(teams.recordDone({ kind: 'admin', actor: actor(req) }, { team_id: p(req).id, ...b })) };
  });
  // An operator may open work for the coordinator or assign it directly to a member.
  const taskMember = z.string().min(1).max(100).optional();
  const newTaskBody = z.object({
    title: z.string().trim().min(1).max(200),
    description: z.string().max(20000).optional(),
    operator_brief: z.string().max(20000).refine(brief => brief.trim().length > 0).optional(),
    assignee: taskMember,
    reviewer: taskMember,
    draft: z.boolean().optional(),
  }).strict();
  api.post('/api/teams/:id/tasks', async (req) => ({ task: teams.taskView(teams.createByOperator(actor(req), { team_id: p(req).id, ...body(newTaskBody, req) })) }));
  // Postpone a backlog task and return it to active: it stays backlog (postponed_at), versioned and audited, no notice.
  const postponeBody = z.object({ note: z.string().max(1000).nullable().optional(), version: z.number().int().min(1).optional() }).strict();
  api.post('/api/teams/:id/tasks/:taskId/postpone', async (req) => {
    const b = body(postponeBody, req);
    return { task: teams.taskView(teams.adminPostpone(p(req).id, p(req).taskId!, b.note?.trim() || null, b.version, actor(req))) };
  });
  api.post('/api/teams/:id/tasks/:taskId/restore', async (req) => {
    const b = body(postponeBody, req);
    return { task: teams.taskView(teams.adminRestore(p(req).id, p(req).taskId!, b.note?.trim() || null, b.version, actor(req))) };
  });
  // The backlog across every team (Home's Backlog card, Work → Backlog): oldest first, with the team's name.
  // ?list=active (default) or postponed, ?project=, ?team= and ?tag= combine before paging and counting: total counts the matching
  // tasks of the list, active_total and postponed_total the matching tasks of each list, all_total the whole active
  // backlog; tags and projects count the chosen list (with the other filter), for the console's filters. ?limit (1-200,
  // default 50) and ?cursor page it. The relayed tasks are open, never postponed: their own group, by project and tag.
  const hasTag = "EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(k.tags) THEN k.tags ELSE '[]' END) j WHERE j.value=?)";
  const blQuery = z.object({
    list: z.enum(['active', 'postponed', 'delivery']).optional(), project: z.string().max(100).optional(), team: z.string().max(100).optional(), tag: z.string().max(64).optional(),
    stage: z.enum(['ready', 'request', 'design', 'review']).optional(), found: z.enum(['1']).optional(), migrated: z.enum(['1']).optional(),
    q: z.string().max(200).optional(), prep:z.enum(['1']).optional(), limit: z.coerce.number().int().min(1).max(200).optional(), cursor: z.string().max(100).optional(),
  });
  // The cursor is the last row's (created_at, rowid), opaque to the console, and names its list.
  const blCursor = (list: string, at: number, rowid: number) => Buffer.from(`${list}:${at}:${rowid}`).toString('base64url');
  const blCursorIn = (list: string, c: string | undefined): [number, number] | null => {
    if (!c) return null;
    const m = /^([a-z-]+):(-?\d{1,16}):(\d{1,16})$/.exec(Buffer.from(c, 'base64url').toString());
    if (!m || m[1] !== list) throw new KeyError('invalid_argument', 'cursor is a next_cursor from this list');
    return [Number(m[2]), Number(m[3])];
  };
  // The display name of a tag where some project's list names it (Project settings, Tags); a tag no list names has none.
  const tagNames = () => { const m = new Map<string, string>(); for (const r of d.db.prepare('SELECT task_tags FROM projects').all() as { task_tags: string }[]) for (const e of parseTagList(r.task_tags)) if (!m.has(e.tag)) m.set(e.tag, e.name); return m; };
  const named = <T extends { tag: string }>(rows: T[]) => { const m = tagNames(); return rows.map((r) => (m.has(r.tag) ? { ...r, name: m.get(r.tag)! } : r)); };
  api.get('/api/tasks/backlog', async (req) => {
    const q = blQuery.parse(req.query ?? {}), list = q.list ?? 'active', tag = tagFilter(q.tag) ?? null, project = q.project || null, team = q.team || null, limit = q.limit ?? 50;
    // The search: words in the title or the brief, as typed (LIKE, its wildcards escaped), with the other filters.
    const text = (q.q || '').trim(), like = text ? '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%' : '';
    if (q.migrated && (list !== 'active' || q.stage !== 'ready')) throw new KeyError('invalid_argument', 'Migrated findings belong to the Ready stage.');
    const cursorList = q.stage ? `${list}-${q.stage}${q.migrated ? '-migrated' : ''}` : q.found ? `${list}-found` : list;
    const after = blCursorIn(cursorList, q.cursor);
    // One WHERE for the filters, so each list, count and page names the same tasks. k is the task, t its team.
    const filt = (o: { tag?: boolean; project?: boolean } = {}) => {
      const w: string[] = [], a: (string | number)[] = [];
      if (o.project !== false && project) { w.push('t.project_id=?'); a.push(project); }
      if (team) { w.push('k.team_id=?'); a.push(team); }
      if (o.tag !== false && tag) { w.push(hasTag); a.push(tag); }
      if (like) { w.push("(k.title LIKE ? ESCAPE '\\' OR COALESCE(k.description, '') LIKE ? ESCAPE '\\')"); a.push(like, like); }
      return { w: w.map((x) => ` AND ${x}`).join(''), a };
    };
    const inList = (l: string) => (l === 'postponed' ? "k.status='backlog' AND k.postponed_at IS NOT NULL" : "k.status='backlog' AND k.postponed_at IS NULL");
    const F = filt();
    const view = (r: TaskRow & { team_name: string; rid?: number; page_order?: number }) => {
      const { rid: _r, page_order: _order, ...k } = r;
      return { ...teams.taskView(k), team_name: r.team_name };
    };
    if (q.stage || list === 'delivery') {
      if (q.stage && list !== 'active') throw new KeyError('invalid_argument', 'Preparation stages belong to the active list.');
      const rank = q.stage === 'ready' ? 'COALESCE(k.prep_rank,0)' : 'k.created_at';
      const stage = q.stage === 'request' ? "COALESCE(k.prep_stage,'request')" : 'k.prep_stage';
      const base = q.stage ? inList(list) + ` AND ${stage}=?` + (q.migrated ? ' AND k.prep_migrated=1 AND k.found_from IS NOT NULL' : '') : "k.status NOT IN ('backlog','discarded','cancelled','done')";
      const from = ' FROM tasks k JOIN teams t ON t.id=k.team_id WHERE ' + base + F.w;
      const args = q.stage ? [q.stage, ...F.a] : F.a;
      const recent = " AND k.found_from IS NOT NULL AND k.found_from<>'hub' AND k.created_at>=?";
      const since = Date.now() - 7 * 864e5;
      const foundTotal = list === 'delivery'
        ? (d.db.prepare('SELECT COUNT(*) n' + from + recent).get(...args, since) as {n:number}).n : 0;
      const query = q.found && list === 'delivery' ? from + recent : from;
      const values = q.found && list === 'delivery' ? [...args, since] : args;
      const page = after ? ` AND (${rank}>? OR (${rank}=? AND k.rowid>?))` : '';
      const pa = after ? [after[0], after[0], after[1]] : [];
      const rows = d.db.prepare(`SELECT k.*, k.rowid AS rid, t.name AS team_name, ${rank} AS page_order${query}${page}
        ORDER BY ${rank}, k.rowid LIMIT ?`).all(...values, ...pa, limit + 1) as unknown as
        (TaskRow & {team_name:string;rid:number;page_order:number})[];
      const shown = rows.slice(0, limit), last = shown.at(-1);
      const total = (d.db.prepare('SELECT COUNT(*) n' + query).get(...values) as {n:number}).n;
      const P = filt({ project: false });
      const projects = list === 'delivery' ? d.db.prepare(`SELECT p.id, p.name, COUNT(*) AS n FROM tasks k
        JOIN teams t ON t.id=k.team_id JOIN projects p ON p.id=t.project_id
        WHERE ${base}${P.w}${q.found ? recent : ''} GROUP BY p.id ORDER BY p.name, p.id`).all(...P.a, ...(q.found ? [since] : [])) : undefined;
      return { tasks:shown.map(view), total, found_total:foundTotal,
        ...(projects ? { projects } : {}),
        next_cursor: rows.length > limit && last ? blCursor(cursorList, last.page_order, last.rid) : null };
    }
    const page = after ? ' AND (k.created_at>? OR (k.created_at=? AND k.rowid>?))' : '', pa = after ? [after[0], after[0], after[1]] : [];
    const rows = d.db.prepare(`SELECT k.*, k.rowid AS rid, t.name AS team_name FROM tasks k JOIN teams t ON t.id=k.team_id WHERE ${inList(list)}${F.w}${page} ORDER BY k.created_at, k.rowid LIMIT ?`)
      .all(...F.a, ...pa, limit + 1) as unknown as (TaskRow & { team_name: string; rid: number })[];
    const more = rows.length > limit, shown = rows.slice(0, limit), last = shown.at(-1);
    const count = (l: string) => (d.db.prepare(`SELECT COUNT(*) AS n FROM tasks k JOIN teams t ON t.id=k.team_id WHERE ${inList(l)}${F.w}`).get(...F.a) as { n: number }).n;
    const activeTotal = count('active'), postponedTotal = count('postponed');
    const allTotal = (d.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status='backlog' AND postponed_at IS NULL").get() as { n: number }).n;
    // Opened at once on a coordinator's relayed request in the last 7 days and still held by nobody, newest first: the
    // operator can send each back to the backlog (demote) in one click, so a relay never skips the backlog unseen.
    const since = Date.now() - RELAYED_DAYS * 86_400_000;
    const relayedWhere = "k.status='open' AND k.assignee_agent_id IS NULL AND k.operator_request_source IS NOT NULL AND k.operator_request_at>=?";
    const relayed = d.db.prepare(`SELECT k.*, t.name AS team_name FROM tasks k JOIN teams t ON t.id=k.team_id WHERE ${relayedWhere}${F.w} ORDER BY k.operator_request_at DESC, k.rowid DESC LIMIT 50`)
      .all(since, ...F.a) as unknown as (TaskRow & { team_name: string })[];
    // Tag chips: the chosen list and the relayed group, within the project filter. Project choices: the chosen list and the
    // relayed group, within the tag filter, with the project's name.
    const T = filt({ tag: false }), P = filt({ project: false });
    const tagRows = d.db.prepare(`SELECT j.value AS tag, COUNT(*) AS n FROM tasks k JOIN teams t ON t.id=k.team_id, json_each(CASE WHEN json_valid(k.tags) THEN k.tags ELSE '[]' END) j
      WHERE ((${inList(list)}) OR (${relayedWhere}))${T.w} GROUP BY j.value ORDER BY n DESC, j.value`).all(since, ...T.a) as { tag: string; n: number }[];
    const projectRows = d.db.prepare(`SELECT p.id, p.name, COUNT(*) AS n FROM tasks k JOIN teams t ON t.id=k.team_id JOIN projects p ON p.id=t.project_id
      WHERE ((${inList(list)}) OR (${relayedWhere}))${P.w} GROUP BY p.id ORDER BY p.name, p.id`).all(since, ...P.a) as { id: string; name: string; n: number }[];
    const readyTotal = (d.db.prepare("SELECT COUNT(*) n FROM tasks k JOIN teams t ON t.id=k.team_id WHERE k.status='backlog' AND k.prep_stage='ready' AND k.postponed_at IS NULL"+F.w).get(...F.a) as {n:number}).n;
    const migrated = d.db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(k.found_from IS NOT NULL),0) found FROM tasks k
      JOIN teams t ON t.id=k.team_id WHERE ${inList('active')} AND k.prep_stage='ready' AND k.prep_migrated=1${F.w}`).get(...F.a);
    return {
      migrated, ready_total:readyTotal, list, tasks: shown.map(view), total: list === 'postponed' ? postponedTotal : activeTotal, active_total: activeTotal, postponed_total: postponedTotal, all_total: allTotal,
      next_cursor: more && last ? blCursor(list, last.created_at, last.rid) : null,
      relayed: relayed.map(view), relayed_days: RELAYED_DAYS, tag, project, q: text || null, tags: named(tagRows), projects: projectRows,
      team_name: team ? (d.db.prepare('SELECT name FROM teams WHERE id=?').get(team) as { name: string } | undefined)?.name ?? null : null,
      project_name: project ? (d.db.prepare('SELECT name FROM projects WHERE id=?').get(project) as { name: string } | undefined)?.name ?? null : null,
    };
  });
  // A team's tasks, filtered (members: teams granted their tasks). ?status= one status, "all", or (default) every status
  // but done, cancelled and discarded; ?tag= only tasks carrying it. tags counts the tags over the status filter.
  api.get('/api/teams/:id/tasks', async (req) => {
    const t = visibleTeam(req, p(req).id, 'tasks');
    const q = z.object({ status: z.string().max(30).optional(), tag: z.string().max(64).optional() }).parse(req.query ?? {}), tag = tagFilter(q.tag);
    const ended = ['done', 'cancelled', 'discarded'];
    const L = teams.tasks(t.id).filter((k) => (q.status === 'all' ? true : q.status ? k.status === q.status : !ended.includes(k.status)));
    const counts = new Map<string, number>();
    for (const k of L) for (const g of parseTags(k.tags)) counts.set(g, (counts.get(g) ?? 0) + 1);
    const out = tag ? L.filter((k) => parseTags(k.tags).includes(tag)) : L;
    const turn = req.member ? null : turnsOf(out.map((k) => k.id));
    return { tasks: out.map((k) => ({ ...taskFor(req, k), ...(turn ? { turn: turn(k.id) } : {}) })), total: out.length, tag: tag ?? null,
      tags: named([...counts].map(([g, n]) => ({ tag: g, n })).sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag))) };
  });
  // The operator files a task: replace its tags (1 or 2 from the project list, else at most 2; [] clears them), on a task in any status. Audited.
  api.put('/api/teams/:id/tasks/:taskId/tags', async (req) => {
    const b = body(z.object({ tags: z.array(z.string().max(64)).max(64), version: z.number().int().min(1).optional() }).strict(), req);
    return { task: teams.taskView(teams.adminSetTags(p(req).id, p(req).taskId!, b.tags, b.version, actor(req))) };
  });
  // The operator sets a task's "In short" (at most 280 characters of plain text; null or "" clears it), any status. Audited.
  api.put('/api/teams/:id/tasks/:taskId/short-summary', async (req) => {
    const b = body(z.object({ short_summary: z.string().max(SHORT_SUMMARY_MAX).nullable(), version: z.number().int().min(1).optional() }).strict(), req);
    return { task: teams.taskView(teams.adminSetShortSummary(p(req).id, p(req).taskId!, b.short_summary, b.version, actor(req))) };
  });
  api.post('/api/teams/:id/tasks/:taskId/architecture', async (req) => teams.adminRequestArchitecture(p(req).id, p(req).taskId!, actor(req)));
  api.put('/api/teams/:id/tasks/:taskId/architecture', async (req) => {
    const b = body(z.object({ enabled: z.boolean(), version: z.number().int().min(1) }).strict(), req);
    return { task: teams.taskView(teams.adminSetArchitecture(p(req).id, p(req).taskId!, b.enabled, b.version, actor(req))) };
  });
  // Reassign (one delivery model: nothing returns to open by itself): a task waiting on or started by its worker goes to another.
  api.post('/api/teams/:id/tasks/:taskId/reassign', async (req) => {
    const agent_id = z.string().min(1).max(100);
    const b = body(z.union([z.object({ agent_id }).strict(), z.object({
      agent_id, role: z.enum(['assignee', 'reviewer']), version: z.number().int().min(1),
    }).strict()]), req);
    return { task: teams.taskView(teams.adminReassign(p(req).id, p(req).taskId!, b.agent_id, actor(req), 'role' in b ? b : undefined)) };
  });
  // Lift a block (F-34): the task returns to the status it was blocked from.
  api.post('/api/teams/:id/tasks/:taskId/unblock', async (req) => {
    const b = z.object({ note: z.string().max(2000).nullable().optional() }).parse(req.body ?? {});
    return { task: taskFor(req, teams.adminUnblock(p(req).id, p(req).taskId!, b.note?.trim() || null, routed(req, p(req).id))) };
  });
  // Recruit requests from coordinators in teams set to 'propose'. Approving creates the agent; its key waits for pickup on the coordinator's PC and is never returned.
  api.get('/api/recruits', async (req) => ({ requests: teams.recruitRequests(undefined, (req.query as { status?: string }).status) }));
  api.post('/api/recruits/:id/approve', async (req) => {
    const b = body(z.object({ destination: workDestination.optional() }).strict(), req);
    const r = teams.approveRecruit(p(req).id, actor(req), b.destination);
    return { agent: r.agent, pickup: r.pickup };
  });
  api.post('/api/recruits/:id/deny', async (req) => {
    teams.denyRecruit(p(req).id, body(z.object({ note: z.string().trim().max(500).optional() }), req).note || null, actor(req));
    return { denied: true };
  });
  api.post('/api/teams/:id/plan-request', async (req) => {
    // With `scope` (the keys, frozen at send time) it is a refine request: `note` (what should change) is required, up to 2000 characters.
    const b = body(z.object({
      note: z.string().trim().max(2000).optional(), scope: z.array(z.string().max(60)).min(1).max(1000).optional(),
      checks: z.object({ consistency: z.boolean().optional(), duplicates: z.boolean().optional(), missing_ac: z.boolean().optional(), criteria: z.boolean().optional(), roadmap: z.boolean().optional() }).strict().optional(),
    }).strict(), req);
    if (b.scope) {
      const checks = { consistency: true, duplicates: true, missing_ac: false, ...b.checks };
      const r = teams.requestRefine(p(req).id, { note: b.note ?? '', keys: b.scope, checks }, routed(req, p(req).id));
      return { team: teamOut(req, r.team), request_id: r.request_id };
    }
    if ((b.note?.length ?? 0) > 500 || b.checks) throw new KeyError('invalid_argument', 'A plan request holds a note of at most 500 characters; checks come with a scope.');
    return { team: teamOut(req, teams.requestPlan(p(req).id, b.note || null, routed(req, p(req).id))) };
  });
  api.get('/api/teams/:id/status', async (req) => {
    const t = visibleTeam(req, p(req).id, 'tasks', 'blueprint');
    // The newest open request, asked of this team or of its whole project.
    const rq = teams.statusRequest(t.id);
    return { reports: teams.statusReports(t.id, 20), requested_at: rq?.requested_at ?? null, request_note: rq?.note ?? null, request_scope: rq?.scope ?? null,
      request_delivery: teams.statusDelivery(t.id), asked: teams.statusAnswers(t.id) };
  });
  api.post('/api/teams/:id/status-request', async (req) => {
    const b = body(z.object({ note: z.string().trim().max(500).optional() }), req);
    return { team: teamOut(req, teams.requestStatus(p(req).id, b.note || null, routed(req, p(req).id))) };
  });
  // Many at once: the board's "Hide all" in the Done column, and its undo. Same rules as one task; all or nothing.
  api.post('/api/teams/:id/tasks/dismiss', async (req) => {
    const b = body(z.object({ task_ids: z.array(z.string().max(100)).min(1).max(500), dismissed: z.boolean() }), req);
    return { tasks: teams.dismissMany(p(req).id, b.task_ids, b.dismissed, routed(req, p(req).id)).map((t) => taskFor(req, t)) };
  });
  api.post('/api/teams/:id/tasks/:taskId/dismiss', async (req) => {
    const b = body(z.object({ dismissed: z.boolean() }), req);
    return { task: taskFor(req, teams.dismiss(p(req).id, p(req).taskId!, b.dismissed, routed(req, p(req).id))) };
  });
}
