/**
 * Blueprint proposal routing. Who accepts a proposal:
 *
 * - The approvers (TeamApprovals, modules/people.ts) of the one team that owns every item it touches. That includes a new track (module or line) that lands
 *   in the proposing team's part, as accepting it places it: under one of that team's tracks, naming that team, or
 *   naming neither a parent nor a team.
 * - The admin (decision D2), when it touches a project-level item (summary, stakeholder, architecture, term,
 *   reference), anything with no team (a risk or decision with no parent and no team) or more than one part; says "no
 *   team" (`team_id: null`); removes a track; changes the owner of a track or paper; opens a track in any other part;
 *   submits a re-plan; or restores from an export. One such op sends the whole proposal: the admin alone
 *   accepts or rejects it, and the proposing team's approvers read it, marked "Part of this needs the admin".
 *
 * An approver's own writes are the operator's status moves (kinds.ts `isOperatorAct`) on items of their team's part that
 * no open re-plan marks. Routes are computed from the items as they are now, and from those the proposal itself creates:
 * each is placed as applying it will place it, so a new line or paper and what sits under it stay in one part.
 */
import type { Db } from '../db/db.js';
import type { Blueprint, Op, Proposal } from '../blueprint/blueprint.js';
import { isOperatorAct } from '../blueprint/kinds.js';
import { anA, type TeamApprovals } from '../modules/people.js';

/** Items with no team: summary, stakeholders, architecture, terms and references stay with the admin (D2). */
const PROJECT_KINDS = new Set(['summary', 'stakeholder', 'architecture', 'term', 'reference']);
const TRACKS = new Set(['module', 'line']);
/** Kinds whose owner (team) only the admin changes; a new one is the proposer's unless the op says otherwise. */
const OWNED = new Set(['module', 'line', 'paper']);

type Place = { kind: string; team_id: string | null; parent_key: string | null; status: string | null; replan_id: string | null };

/** The team whose approvers decide one proposal, or null for the admin; `row` finds live items. */
function route(pr: Pick<Proposal, 'type' | 'ops' | 'team_id'>, row: (k: string | null | undefined) => Place | undefined): string | null {
  if (pr.type !== 'ops') return null;
  // A restore from an export (blueprint.md §4.2) is the admin's, whatever it touches.
  if ((pr.ops as Op[]).some((o) => o.op === 'upsert' && !!o.restore)) return null;
  const teams = new Set<string | null>();
  // Items this proposal creates or moves, as the ops after it find them.
  const made = new Map<string, Place>();
  const at = (k: string | null | undefined) => (typeof k === 'string' ? made.get(k) : undefined) ?? row(k);
  for (const any of pr.ops as Op[]) {
    if (any.op === 'link' || any.op === 'unlink') { teams.add(at(any.from)?.team_id ?? null); teams.add(at(any.to)?.team_id ?? null); continue; }
    const op = any as Exclude<Op, { op: 'link' | 'unlink' }>;
    const cur = at(op.key);
    if (op.op === 'remove') { if (cur && TRACKS.has(cur.kind)) return null; teams.add(cur?.team_id ?? null); continue; }
    const kind = op.op === 'upsert' ? op.kind : cur?.kind;
    if (!kind || PROJECT_KINDS.has(kind)) return null;
    const parentKey = op.parent_key === undefined ? (cur?.parent_key ?? null) : op.parent_key;
    const parent = at(parentKey);
    if (parentKey && !parent) return null;
    const named = op.op === 'upsert' ? op.team_id : undefined;
    if (named === null) return null;
    // As Blueprint.apply places it: the parent's team, the one the op names, the item's own; a new track or paper is the proposer's.
    const to = parent ? parent.team_id : named !== undefined ? named : cur ? cur.team_id : OWNED.has(kind) ? pr.team_id : null;
    if (cur && OWNED.has(kind) && to !== cur.team_id) return null;
    // A new track is a deciding team's only in the proposing team's own part.
    if (!cur && TRACKS.has(kind) && to !== pr.team_id) return null;
    if (cur) teams.add(cur.team_id);
    teams.add(to);
    if (!op.key.endsWith('*')) made.set(op.key, { kind, team_id: to, parent_key: parentKey, status: cur?.status ?? null, replan_id: cur?.replan_id ?? null });
  }
  return teams.size === 1 ? [...teams][0]! : null;
}

export interface RoutedProposal { id: string; project_id: string; team_id: string | null; route: string | null; agent_id: string | null; ops: number; reason: string | null; created_at: number }

/**
 * Whether an approver of `mine` reads this proposal without deciding it: an open change their own team proposed that is the
 * admin's to accept. A re-plan and a restore have their own screens and stay the admin's alone.
 */
export const heldForAdmin = (p: Proposal, route: string | null, mine: ReadonlySet<string>): boolean =>
  !route && p.status === 'open' && p.type === 'ops' && !!p.team_id && mine.has(p.team_id) && !(p.ops as Op[]).some((o) => o.op === 'upsert' && !!o.restore);

export class BpRouting {
  constructor(private readonly db: Db, private readonly bp: Blueprint, private readonly approvals: TeamApprovals) {}

  /** The team whose approvers decide this proposal, or null for the admin. */
  proposalTeam(pr: Proposal): string | null { return this.routes(pr.project_id, [pr]).get(pr.id) ?? null; }

  /** Who accepts a team's proposal of these ops, as its writer and reviewers are told: the admin, or the approvers. */
  approvalLabel(projectId: string, teamId: string, teamName: string, ops: Op[]): string {
    const team = this.routes(projectId, [{ id: '', type: 'ops', team_id: teamId, ops }]).get('');
    if (!team) return 'the admin';
    const active = this.approvals.activeApprovers(team);
    if (!active.length) return 'the admin';
    if (team !== teamId) return `${anA(this.approvals.noun)} for the affected team`;
    const names = (this.db.prepare("SELECT display_name FROM admin_users WHERE id IN (SELECT value FROM json_each(?)) ORDER BY display_name, id").all(JSON.stringify(active)) as { display_name: string | null }[])
      .map((u) => u.display_name?.trim())
      .filter((name): name is string => !!name);
    return names.length === active.length ? new Intl.ListFormat('en', { type: 'disjunction' }).format(names) : `${anA(this.approvals.noun)} for ${teamName}`;
  }

  /** The deciding team of each proposal of one project (null: the admin), from two item lookups for the whole list. */
  routes(projectId: string, prs: (Pick<Proposal, 'type' | 'ops' | 'team_id'> & { id: string })[]): Map<string, string | null> {
    const keys = new Set<string>();
    for (const pr of prs) {
      if (pr.type !== 'ops') continue;
      for (const any of pr.ops as Op[]) {
        if (any.op === 'link' || any.op === 'unlink') { keys.add(any.from); keys.add(any.to); continue; }
        const op = any as Exclude<Op, { op: 'link' | 'unlink' }>;
        keys.add(op.key);
        if (op.op !== 'remove' && op.parent_key) keys.add(op.parent_key);
      }
    }
    const live = [...keys].filter((k) => typeof k === 'string' && !k.endsWith('*'));
    const places: Map<string, Place> = live.length ? this.bp.places(projectId, live) : new Map();
    const parents = [...places.values()].map((x) => x.parent_key).filter((k): k is string => !!k && !places.has(k));
    if (parents.length) for (const [k, v] of this.bp.places(projectId, parents)) places.set(k, v);
    const row = (k: string | null | undefined) => (typeof k === 'string' && !k.endsWith('*') ? places.get(k) : undefined);
    return new Map(prs.map((pr) => [pr.id, route(pr, row)]));
  }

  /**
   * The team a batch of ops belongs to when every op is an operator act in that one team's part (a status move only,
   * on an existing item that no open re-plan marks), else null.
   */
  actTeam(projectId: string, ops: Op[], teamId?: string | null): string | null {
    const places = this.bp.places(projectId, ops.flatMap((o) => (o.op === 'upsert' && typeof o.key === 'string' ? [o.key] : [])));
    let team: string | null = null;
    for (const op of ops) {
      if (op.op !== 'upsert' || Object.keys(op).some((k) => !['op', 'kind', 'key', 'status'].includes(k))) return null;
      const cur = places.get(op.key);
      if (!cur || cur.kind !== op.kind || !cur.team_id || cur.replan_id || typeof op.status !== 'string') return null;
      if (!isOperatorAct(cur.kind, cur.status, op.status)) return null;
      if (team && team !== cur.team_id) return null;
      team = cur.team_id;
    }
    if (teamId && teamId !== team) return null;
    return team;
  }

  /** Proposals with their deciding team, routed one project at a time. */
  private routed(prs: Proposal[]): { p: Proposal; t: string | null }[] {
    const byProject = new Map<string, Proposal[]>();
    for (const p of prs) (byProject.get(p.project_id) ?? byProject.set(p.project_id, []).get(p.project_id)!).push(p);
    const team = new Map<string, string | null>();
    for (const [projectId, list] of byProject) for (const [id, t] of this.routes(projectId, list)) team.set(id, t);
    return prs.map((p) => ({ p, t: team.get(p.id) ?? null }));
  }
  /** The open proposals of the projects where this user decides now, routed: only the projects of those teams are read. */
  private openFor(userId: string, projectId?: string): { mine: Set<string>; list: { p: Proposal; t: string | null }[] } {
    const teams = this.approvals.approverTeams(userId), mine = new Set(teams);
    if (!teams.length) return { mine, list: [] };
    const projects = (this.db.prepare('SELECT DISTINCT project_id FROM teams WHERE project_id IS NOT NULL AND id IN (SELECT value FROM json_each(?))').all(JSON.stringify(teams)) as { project_id: string }[])
      .map((r) => r.project_id).filter((id) => !projectId || id === projectId);
    return { mine, list: this.routed(this.bp.openProposals(projects)) };
  }
  /** Open proposals routed to teams this user decides for now. */
  private routedFor(userId: string, projectId?: string): { p: Proposal; t: string | null }[] {
    const { mine, list } = this.openFor(userId, projectId);
    return list.filter(({ t }) => !!t && mine.has(t));
  }
  routedTo(userId: string, projectId?: string): Proposal[] { return this.routedFor(userId, projectId).map(({ p }) => p); }
  /** Open proposals of this user's deciding teams that wait for the admin (`heldForAdmin`): theirs to read. */
  waitingOnAdmin(userId: string): Proposal[] {
    const { mine, list } = this.openFor(userId);
    return list.filter(({ p, t }) => heldForAdmin(p, t, mine)).map(({ p }) => p);
  }
  private view(p: Proposal, route: string | null): RoutedProposal {
    return { id: p.id, project_id: p.project_id, team_id: p.team_id, route, agent_id: p.agent_id, ops: p.ops.length, reason: p.reason, created_at: p.created_at };
  }
  /** Needs you lists proposals assigned to people. Team coordinators get their own proposal queue and wake. */
  needsYou(userId: string, isAdmin: boolean): RoutedProposal[] {
    if (!isAdmin) return this.routedFor(userId).filter(({ p }) => !this.bp.coordinatorDecisionReview(p)).map(({ p, t }) => this.view(p, t));
    const active = new Map<string, boolean>();
    const decided = (t: string) => active.get(t) ?? active.set(t, this.approvals.activeApprovers(t).length > 0).get(t)!;
    return this.routed(this.bp.openProposals()).filter(({ p, t }) => !this.bp.coordinatorDecisionReview(p) && (!t || !decided(t))).map(({ p, t }) => this.view(p, t));
  }
}
