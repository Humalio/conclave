/**
 * Admin routes of the Project Blueprint (docs/blueprint.md §6), behind the /api cookie and CSRF hook, bounded
 * and paged; the operator writes as `operator` and is never held by lockdown or pause. Members (see the optional module documentation)
 * read granted projects only, and a person who approves for a team (TeamApprovals) decides the proposals routed to that team
 * and takes the operator acts of its part (bpRouting.ts); the rest stays admin-only. The import route is the docs import (§8).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { ModuleManifest } from '../modules/registry.js';
import { tx } from '../db/db.js';
import type { Actor } from '../audit/audit.js';
import { Audit, isAdmin } from '../audit/audit.js';
import { KeyError, type Keys } from '../keys/keys.js';
import { adminOnly } from './scopes.js';
import { Blueprint, type BpActor, type IssueAct, type Item, type Op, type Proposal } from '../blueprint/blueprint.js';
import { statusMeanings, MEANING_KINDS } from '../blueprint/blueprint.js';
import { BlueprintViews } from '../blueprint/views.js';
import { reviewDiff } from '../blueprint/proposalReview.js';
import { assignBudgetManager, budgetManager, budgetMilestones, budgetUpdate, readBudget, saveBudget } from '../blueprint/budget.js';
import { browse, itemActions, paperDrop, paperStep, PAPER_DROP_NOTE, PAPER_STEPS, PAPER_STEP_NOTE, BROWSE_MAX, type PaperStep } from '../blueprint/browse.js';
import { BlueprintArchive } from '../blueprint/archive.js';
import { citedSources, issueText } from '../blueprint/plain.js';
import type { Sources, Source } from '../blueprint/sources.js';
import type { Meetings } from '../blueprint/meetings.js';
import { questions, QUESTION_STATUS } from '../blueprint/questions.js';
import { DEFAULT_LIMITS, LIMIT_SETTINGS, MAX_OPS, MAX_BODY, milestoneLate, type BpLimits } from '../blueprint/kinds.js';
import { MAX_RESTORE_BODY, MAX_RESTORE_TEXT } from '../blueprint/restore.js';
import { milestoneOpenWorkSql } from '../blueprint/milestones.js';
import { parseSystems, refsOf, refUrl, SYSTEMS_MAX, TEMPLATE_MAX } from '../blueprint/external.js';
import { projectExternalIds, projectExternalIdsUpdate } from '../blueprint/projectExternalIds.js';
import { budgetHandoffs } from '../blueprint/budgetHandoffs.js';
import { projectRoadmap } from '../blueprint/roadmap.js';
import { anA, approvalsOf, capFirst, type People, type TeamApprovals } from '../modules/people.js';
import { heldForAdmin, type BpRouting } from './bpRouting.js';
import { Keywords } from '../teams/keywords.js';
import { ProjectDelete } from '../blueprint/projectDelete.js';
import { writeDbBackup } from '../safety/resetBackup.js';
import type { Config } from '../config.js';
import { registerBlueprintViewsApi } from './blueprintViewsApi.js';

export interface BlueprintApiDeps { /** Whether a Blueprint sub-feature is on (module settings); default: all on. */ featureOn?: (key: string) => boolean; db: Db; keys?: Keys; /** Where a project delete writes its backup and looks for vault files. */ modules?: readonly ModuleManifest[]; config?: Pick<Config, 'backupDir' | 'dataDir' | 'vaultDir'>; blueprint: Blueprint; teams?: Teams; users?: People; approvals: TeamApprovals; bpRouting?: BpRouting; sources?: Sources; meetings?: Meetings }

import type { Teams } from '../teams/teams.js';

const SETTINGS_KEY = 'blueprint_limits';

const asApi = (l: BpLimits) => Object.fromEntries(Object.entries(LIMIT_SETTINGS).map(([k, s]) => [k, l[s.key]]));
/** The stored limits (API names), or {} when the operator never changed them. */
function stored(db: Db): Record<string, number> {
  const r = db.prepare('SELECT value FROM system_settings WHERE key=?').get(SETTINGS_KEY) as { value: string } | undefined;
  try { const v = r ? JSON.parse(r.value) : {}; return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
const toService = (api: Record<string, number>): Partial<BpLimits> => {
  const out: Partial<BpLimits> = {};
  for (const [k, v] of Object.entries(api)) { const s = LIMIT_SETTINGS[k]; if (s && Number.isInteger(v) && v >= 1 && v <= s.max) out[s.key] = v; }
  return out;
};
/** At start: the operator's limits over the defaults. */
export function loadBlueprintLimits(db: Db, bp: Blueprint): void { bp.setLimits(toService(stored(db))); }

const limitsBody = z.object(Object.fromEntries(Object.entries(LIMIT_SETTINGS).map(([k, s]) => [k, z.number().int().min(1).max(s.max).nullable().optional()]))).strict();
const opSchema = z.union([
  z.object({ op: z.literal('upsert'), kind: z.string().max(20), key: z.string().min(1).max(60), parent_key: z.string().max(60).nullable().optional(), title: z.string().max(400).optional(),
    body: z.string().max(MAX_BODY).nullable().optional(), fields: z.record(z.string(), z.unknown()).optional(), status: z.string().max(20).nullable().optional(), team_id: z.string().max(100).nullable().optional(),
    position: z.number().int().min(0).max(1_000_000).optional() }).strict(),
  z.object({ op: z.literal('remove'), key: z.string().min(1).max(60) }).strict(),
  z.object({ op: z.enum(['link', 'unlink']), from: z.string().min(1).max(60), to: z.string().min(1).max(60), rel: z.string().max(20) }).strict(),
  z.object({ op: z.literal('move'), key: z.string().min(1).max(60), parent_key: z.string().max(60).nullable().optional(), position: z.number().int().min(0).max(1_000_000).optional() }).strict(),
]);
/**
 * Opaque cursors (F-25): a list answers `next_cursor` and takes it back as `cursor`; its content is the hub's business and
 * a cursor from another list is refused. Leaving `limit` out gives a full page (bp_read's 100 for the blueprint).
 */
const cursorOf = (list: string, at: number | null): string | null => (at === null ? null : Buffer.from(`${list}:${at}`).toString('base64url'));
const cursorIn = (list: string) => z.string().max(100).optional().transform((s, ctx) => {
  if (s === undefined) return undefined;
  const m = /^([a-z]+):(\d{1,9})$/.exec(Buffer.from(s, 'base64url').toString());
  if (!m || m[1] !== list) { ctx.addIssue({ code: 'custom', message: 'cursor is a next_cursor from this list' }); return z.NEVER; }
  return Number(m[2]);
});
/**
 * A browse cursor is bound to the filters and the viewer it was made for (§6.1, Scope): it carries the offset and a hash of
 * both, and a cursor from other filters or another viewer is refused rather than paging a different list.
 */
const browseSig = (filters: Record<string, unknown>, viewer: string): string => {
  const { limit: _l, x: _x, ...f } = filters;
  return createHash('sha256').update(JSON.stringify([f, viewer])).digest('base64url').slice(0, 12);
};
const browseCursor = (at: number | null, sig: string): string | null => (at === null ? null : Buffer.from(`browse:${at}:${sig}`).toString('base64url'));
const browseCursorIn = z.string().max(100).optional().transform((s, ctx) => {
  if (s === undefined) return undefined;
  const m = /^browse:(\d{1,9}):([A-Za-z0-9_-]{12})$/.exec(Buffer.from(s, 'base64url').toString());
  if (!m) { ctx.addIssue({ code: 'custom', message: 'cursor is a next_cursor from this list' }); return z.NEVER; }
  return { at: Number(m[1]), sig: m[2]! };
});
const list = (max: number) => z.string().max(max * 24).optional().transform((s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean).slice(0, max) : undefined));
/** `shared=1` with a team: its items and the project-level ones, those marked `project_level` (docs/blueprint.md §9). */
const sharedIn = z.enum(['1', 'true']).optional();

/**
 * A member's copy of one item's answer (see the optional module documentation): agents by their label and console users as plain
 * `operator`, never an agent id or a username; no History (its revisions name both and hold earlier snapshots); and
 * nothing addressed to the operator or the team (Next, the plain-reading issue marks). Standing stays: it is a fact.
 * Who clarified a requirement reads "the operator", or the member's own name when they answered it ("Clarified by you").
 */
export function forMember(db: Db, out: Record<string, unknown>, userId: string, mine = false): void {
  const label = (a: unknown): unknown => {
    if (typeof a !== 'string') return a;
    const [kind, ...rest] = a.split(':'), id = rest.join(':');
    if (kind === 'agent') return id ? (db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string } | undefined)?.label ?? 'an agent' : 'an agent';
    if (kind === 'operator') return 'operator';
    // A person other than the operator: their own name on their own items, "another person" on every other (§1.5).
    if (kind === 'member') { const [uid, ...nm] = id.split('|'); return uid === userId ? (nm.join('|') || 'you') : 'another person'; }
    return a;
  };
  // A field that holds an agent's id (an owner, an author) reads that agent's label.
  const named = (v: unknown): unknown => typeof v === 'string' && /^agent-[a-z0-9]+$/.test(v) && db.prepare('SELECT 1 FROM agents WHERE id=?').get(v) ? label(`agent:${v}`)
    : Array.isArray(v) ? v.map(named) : v;
  const it = out['item'] as Record<string, unknown> | undefined;
  if (it) {
    it['created_by'] = label(it['created_by']); it['updated_by'] = label(it['updated_by']);
    const f = it['fields'] as Record<string, unknown> | undefined;
    if (f && typeof f === 'object') for (const k of Object.keys(f)) f[k] = named(f[k]);
  }
  // A hypothesis's research: who moved its status, by label.
  for (const c of (out['research'] as { changes?: { actor: unknown }[] } | undefined)?.changes ?? []) c.actor = label(c.actor);
  out['actions'] = [];
  // History is the operator's, except on the person's own items (§1.5, a deliberate change to §3).
  const h = out['history'] as { total?: number; revisions?: unknown[] } | undefined;
  out['history'] = mine ? { revisions: h?.revisions ?? [], total: h?.total ?? 0 } : { revisions: [], total: h?.total ?? 0 };
  delete out['next'];
  const plain = out['plain'] as Record<string, unknown> | undefined;
  if (plain) plain['issues'] = [];
  const cl = out['clarification'] as { by_label?: string | null } | undefined;
  if (cl) {
    const answered = (db.prepare('SELECT answered_by FROM decisions WHERE id=?').get((cl as { decision_id?: string }).decision_id ?? '') as { answered_by: string | null } | undefined)?.answered_by;
    const me = answered === userId ? (db.prepare('SELECT username FROM admin_users WHERE id=?').get(userId) as { username: string } | undefined)?.username : undefined;
    cl.by_label = me ?? 'the operator';
  }
}

export function registerBlueprintApi(api: FastifyInstance, d: BlueprintApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { db, blueprint: bp } = d;
  const views = new BlueprintViews(db, bp);
  const archiver = new BlueprintArchive(db, bp);
  // Audit only inserts into the append-only table, so an instance over the same db records exactly like the hub's.
  const audit = new Audit(db);
  const K = new Keywords(db);
  const externalIds = projectExternalIds(db);
  const handoffs = budgetHandoffs(db, d.keys);
  // Console user ids in answers to members (item and revision labels, a proposal's decided_by) are replaced by plain
  // `operator` for every /api route, by the hook in api.ts.
  const op = (req: FastifyRequest): BpActor => { const a = actor(req); if (!isAdmin(a)) throw adminOnly(); return { kind: 'operator', id: a.id }; };
  const params = (req: FastifyRequest) => req.params as { id: string; key?: string };
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  // A member reads only projects granted with `blueprint`; any other answers exactly like an unknown id (see the optional module documentation).
  const project = (req: FastifyRequest) => {
    const p = views.mustProject(params(req).id);
    if (req.member && !req.member.has(p.id, 'blueprint')) throw new KeyError('not_found', 'No such project.');
    return p;
  };
  const pref = (p: { id: string; key: string; name: string }) => ({ id: p.id, key: p.key, name: p.name });
  /**
   * The actor of a routed act on a team's part, as the team approvals record it (TeamApprovals.act). A person who can
   * see the item but does not approve for it gets the approvals' refusal (403); anything else answers like an unknown id.
   * The operator acts always.
   */
  const approvals = d.approvals ?? approvalsOf(db);
  const routed = (req: FastifyRequest, teamId: string | null, visible: boolean, notFound: string): Actor => {
    const a = actor(req);
    if (!req.member || (teamId && approvals.isApprover(req.member.userId, teamId))) return approvals.act(a, req.member, teamId, notFound);
    if (visible) throw approvals.refusal(`Only ${anA(approvals.noun)} of this team can do this; the admin decides the rest.`);
    throw new KeyError('not_found', notFound);
  };
  const bpActor = (a: Actor): BpActor => ({ kind: 'operator', id: a.id });

  // ───── projects ─────
  api.get('/api/projects', async (req) => {
    const q = z.object({ status: z.enum(['active', 'paused', 'closed']).optional(), cursor: cursorIn('projects'), limit: z.coerce.number().int().min(1).max(100).optional() }).strict().parse(req.query ?? {});
    const r = views.list({ ...q, limit: q.limit ?? 100, ...(req.member ? { only: new Set(req.member.projects('blueprint')) } : {}) });
    // Keywords are for the operator's console (docs/proposals/team-keywords.md): admins only.
    const pk = req.member ? null : K.allProjects();
    return { ...r, projects: pk ? r.projects.map((p) => ({ ...p, keywords: pk.get(p.id) ?? [], missed_warnings: missedWarnings(p.id) })) : r.projects, next_cursor: cursorOf('projects', r.next_cursor) };
  });
  const kwList = z.array(z.string().max(100)).max(20).optional();
  // Missed milestones show For awareness only where the project switched them on (migration 0123); admins see the setting.
  const missedWarnings = (id: string) => !!(db.prepare('SELECT missed_warnings FROM projects WHERE id=?').get(id) as { missed_warnings: number } | undefined)?.missed_warnings;
  const projectOut = (p: { id: string; external_systems?: string | null; status_meanings?: string }) => ({ ...p, external_systems: parseSystems(p.external_systems), keywords: K.ofProject(p.id), missed_warnings: missedWarnings(p.id), status_meanings: statusMeanings(p) });
  // The operator's outside systems (§3); the service checks names and templates and says what is wrong.
  const systemsIn = z.array(z.object({ system: z.string().max(24), url_template: z.string().max(TEMPLATE_MAX).nullable().optional() }).strict()).max(SYSTEMS_MAX).nullable().optional();
  // What each status means (§3): a sentence per status of fr, nfr and ac; the service checks the statuses and the length.
  const meaningsBody = z.object(Object.fromEntries(MEANING_KINDS.map((k) => [k, z.record(z.string().max(20), z.string().max(1000)).refine((m) => Object.keys(m).length <= 10, 'At most 10 statuses.').optional()]))).strict().optional();
  const setKw = (req: FastifyRequest, id: string, list: string[]) => {
    const before = K.ofProject(id), after = K.setProject(id, list);
    if (before.join('\n') !== after.join('\n')) audit.event(actor(req), 'project.keywords', { kind: 'project', id }, { keywords: after });
  };
  api.post('/api/projects', async (req) => {
    const { keywords, ...b } = body(z.object({ key: z.string().max(8), name: z.string().max(200), kind: z.enum(['implementation', 'research']).optional(), single_team: z.boolean().optional(), parent_id: z.string().max(100).nullable().optional(), keywords: kwList }).strict(), req);
    const a = op(req);
    if (keywords) K.valid(keywords); // refused before the project exists
    const p = bp.createProject(b, a);
    bp.deps.audit?.event(actor(req), 'blueprint.project_create', { kind: 'project', id: p.id }, { key: p.key, kind: p.kind, ...(p.single_team ? { single_team: true } : {}), ...(p.parent_id ? { parent_id: p.parent_id } : {}) });
    if (keywords) setKw(req, p.id, keywords);
    return { project: projectOut(p) };
  });
  api.get('/api/projects/:id/external-ids', async (req) => {
    op(req);
    return externalIds.read(project(req).id);
  });
  api.patch('/api/projects/:id', async (req) => {
    const { keywords, external_ids, ...b } = body(z.object({ name: z.string().max(200).optional(), kind: z.enum(['implementation', 'research']).optional(), status: z.enum(['active', 'paused', 'closed']).optional(), review_policy: z.enum(['required', 'per_task', 'none']).optional(), task_intake: z.enum(['backlog', 'open']).optional(), prep_found_cap:z.number().int().min(0).max(20).optional(), board_shared: z.boolean().optional(), single_team: z.boolean().optional(), lead_team_id: z.string().max(100).nullable().optional(), parent_id: z.string().max(100).nullable().optional(), external_systems: systemsIn, external_ids: projectExternalIdsUpdate.optional(), keywords: kwList, status_meanings: meaningsBody }).strict(), req);
    const id = project(req).id, a = op(req);
    if (keywords) K.valid(keywords); // refused before anything changes
    return tx(db, () => {
      if (external_ids) {
        const state = externalIds.replace(id, external_ids);
        if (state.revision !== external_ids.revision) {
          audit.event(actor(req), 'project.external_ids', { kind: 'project', id }, { systems: [...new Set(state.refs.map((ref) => ref.system))] });
        }
      }
      const p = bp.updateProject(id, b, a);
      if (keywords) setKw(req, id, keywords);
      return { project: projectOut(p) };
    });
  });
  const canBudget = (req: FastifyRequest, id: string) => isAdmin(actor(req)) ||
    (req.member?.has(id, 'blueprint') && req.member.userId === budgetManager(db, id));
  const requireBudget = (req: FastifyRequest, id: string) => {
    if (!canBudget(req, id)) throw new KeyError('budget_denied', 'Only the project’s Budget Manager or an administrator can use its budget.');
  };
  const budgetCandidates = (id: string) => {
    const users = d.users;
    if (!users) return [];
    return users.projectPeople(id).filter((u) => {
      if (u.role !== 'member') return false;
      const person = users.row(u.id);
      return !!person && users.memberScope(u.id, !!person.external).has(id, 'blueprint');
    }).map(({ id, name }) => ({ id, name }));
  };
  // The module that brings project figures registers a work item kind `<module id>_budget_handoff` and serves
  // `/<module id>/budget-handoff/staffing`; core finds it by that name and names no module itself.
  const budgetSource = (): string | undefined => [...(d.teams?.itemKinds.keys() ?? [])].find((k) => k.endsWith('_budget_handoff'));
  api.get('/api/projects/:id/budget', async (req) => {
    const p = project(req);
    requireBudget(req, p.id);
    const state = { project: pref(p), ...readBudget(db, p.id), milestones: budgetMilestones(db, p.id), handoffs: handoffs.list(p.id) };
    if (!isAdmin(actor(req))) return state;
    const eligible = budgetCandidates(p.id), managerId = budgetManager(db, p.id);
    const kind = budgetSource();
    return { ...state, staffing_path: kind ? `/${kind.slice(0, -'_budget_handoff'.length)}/budget-handoff/staffing` : null, responsibility: { manager: eligible.find((u) => u.id === managerId) ?? null, inactive: !!managerId && !eligible.some((u) => u.id === managerId), eligible } };
  });
  api.post('/api/projects/:id/budget-handoffs/:handoff', async (req) => {
    const { id } = project(req);
    requireBudget(req, id);
    const { handoff } = z.object({ handoff: z.uuid() }).parse(req.params);
    const { action, focus } = body(z.strictObject({ action: z.enum(['applied', 'dismissed', 'retry', 'forecast', 'revise']), focus: z.string().trim().max(800).optional() }), req);
    if (action === 'forecast' || action === 'revise') return tx(db, () => {
      const request = handoffs.requestForecast(id, handoff, focus ?? '', action === 'revise');
      const kind = budgetSource();
      if (kind) d.teams!.enqueue(handoffs.recipient(id, request), kind, request, 2, 'L0');
      audit.event(actor(req), 'project.budget_handoff', { kind: 'project', id }, { handoff: request, action, ...(action === 'revise' ? { previous_handoff: handoff } : {}) });
      return { status: 'queued', id: request };
    });
    if (action === 'retry') {
      handoffs.remind(id, handoff, true);
      audit.event(actor(req), 'project.budget_handoff', { kind: 'project', id }, { handoff, action });
      return { status: 'queued' };
    }
    return tx(db, () => {
      handoffs.decide(id, handoff, action);
      audit.event(actor(req), 'project.budget_handoff', { kind: 'project', id }, { handoff, action });
      return { status: action };
    });
  });
  api.put('/api/projects/:id/budget', async (req) => {
    const p = project(req);
    return tx(db, () => {
      requireBudget(req, p.id);
      const phases = handoffs.list(p.id).filter(h => h.status === 'applied').flatMap(h => h.snapshot.phases);
      const state = saveBudget(db, p.id, body(budgetUpdate, req), phases);
      audit.event(actor(req), 'project.budget', { kind: 'project', id: p.id }, { revision: state.revision });
      return state;
    });
  });
  api.put('/api/projects/:id/budget-manager', async (req) => {
    op(req);
    const p = project(req), { user_id } = body(z.strictObject({ user_id: z.string().min(1).max(100).nullable() }), req);
    return tx(db, () => {
      const manager = user_id === null ? null : budgetCandidates(p.id).find((u) => u.id === user_id);
      if (manager === undefined) throw new KeyError('invalid_argument', 'Choose an active person with access to the project’s Blueprint.');
      assignBudgetManager(db, p.id, user_id);
      audit.event(actor(req), 'project.budget_manager', { kind: 'project', id: p.id }, { user_id });
      return { manager };
    });
  });
  // Deleting a project that holds nothing (§3, Deleting a project): what holds it, then backup, delete and audit (admin only).
  const pdel = new ProjectDelete(db, d.config?.vaultDir, d.modules);
  api.get('/api/projects/:id/holds', async (req) => { op(req); return pdel.holds(project(req).id); });
  api.delete('/api/projects/:id', async (req) => {
    op(req);
    if (!d.config) throw new KeyError('backup_failed', 'The hub has no backups folder, so nothing was deleted.');
    const p = pdel.check(project(req).id);
    // The backup comes first and is whole before anything is deleted; if it fails the project stays.
    const backup = await writeDbBackup(db, d.config, p.key);
    const gone = pdel.remove(p.id);
    audit.event(actor(req), 'blueprint.project_delete', { kind: 'project', id: gone.id }, { code: gone.key, name: gone.name, backup: backup.name });
    return { deleted: gone, backup: { name: backup.name, dir: backup.dir } };
  });
  // The project's fixed task-tag list (Project settings, Tags; admin only): the list with the tags its tasks carry, a preview
  // of a list and map that changes nothing, and the save that runs the map over every task (docs/specification.md, "Task tags").
  const tagBody = z.object({ tags: z.array(z.object({ tag: z.string().max(64).optional(), name: z.string().max(64).optional() }).strict()).max(50), map: z.record(z.string().max(64), z.string().max(64).nullable()).optional() }).strict();
  if (d.teams) {
    const T = d.teams;
    api.get('/api/projects/:id/task-tags', async (req) => { op(req); return T.projectTagState(project(req).id); });
    api.post('/api/projects/:id/task-tags/preview', async (req) => { op(req); const b = body(tagBody, req); return T.previewTagMap(project(req).id, b.tags, b.map); });
    api.put('/api/projects/:id/task-tags', async (req) => {
      op(req); const b = body(tagBody, req);
      return T.applyTagMap(project(req).id, b.tags, b.map, actor(req));
    });
  }
  // The known keywords (hub setting): editing the list takes a removed keyword off every project and team.
  const kwOut = () => ({ keywords: K.known(), default: K.defaults(), usage: K.usage() });
  api.get('/api/settings/keywords', async (req) => { op(req); return kwOut(); });
  api.put('/api/settings/keywords', async (req) => {
    op(req);
    const { keywords } = body(z.object({ keywords: z.array(z.string().max(100)).max(50) }).strict(), req);
    const before = K.known(), r = K.setKnown(keywords);
    if (before.join('\n') !== r.keywords.join('\n')) audit.event(actor(req), 'keywords.update', { kind: 'setting', id: 'keywords.known' }, { keywords: r.keywords, removed: r.removed });
    return { ...kwOut(), removed: r.removed };
  });
  api.put('/api/teams/:id/project', async (req) => {
    const b = body(z.object({ project_id: z.string().max(100), owns: z.array(z.string().max(60)).max(200).default([]) }).strict(), req);
    const r = bp.assignTeam(params(req).id, b.project_id, b.owns, op(req));
    return { team_id: params(req).id, project: r.project, project_id: r.project.id, owns: r.owns, released: r.released, moved_from: r.moved_from };
  });

  // ───── reading the blueprint ─────
  api.get('/api/projects/:id/roadmap', async (req) => {
    op(req);
    const p = project(req);
    const teams = (db.prepare(`SELECT t.id, t.name FROM teams t WHERE t.project_id=? AND t.status IN ('running','paused') AND EXISTS (
      SELECT 1 FROM team_members m JOIN agents a ON a.id=m.agent_id
      WHERE m.team_id=t.id AND m.role='coordinator' AND m.removed_at IS NULL AND a.status='active')
      ORDER BY t.name, t.id`).all(p.id) as { id: string; name: string }[]).map((team) => {
      const request = bp.openRefineOf(team.id, false, true);
      return { ...team, request: request ? { id: request.id, at: request.requested_at, proposal_id: request.proposal_id } : null };
    });
    return { project: { ...pref(p), kind: p.kind }, ...projectRoadmap(db, p.id), teams };
  });
  api.get('/api/projects/:id/blueprint', async (req) => {
    const q = z.object({
      section: z.coerce.number().int().min(1).max(6).optional(), track: z.string().max(60).optional(), team: z.string().max(100).optional(), kind: list(20), status: list(20),
      q: z.string().max(200).optional(), detail: z.enum(['index', 'full']).optional(), cursor: cursorIn('items'), limit: z.coerce.number().int().min(1).max(100).optional(),
      external: z.string().max(130).optional(), shared: sharedIn,
    }).strict().parse(req.query ?? {});
    const p = project(req);
    if (q.team && q.team !== 'project' && !db.prepare('SELECT 1 FROM teams WHERE id=? AND project_id=?').get(q.team, p.id)) throw new KeyError('invalid_argument', `Team ${q.team} is not part of project ${p.key}.`);
    const r = bp.read(p.id, null, { scope: 'project', section: q.section, track: q.track, team: q.team, shared: !!q.shared, kinds: q.kind, status: q.status, q: q.q, external: q.external, detail: q.detail, cursor: q.cursor, limit: q.limit ?? 100 });
    // Per item, only when there is something: the codes nobody defined and an empty acceptance criterion (§2.3), and every issue in short words (E2).
    const known = bp.glossary(p.id), issues = bp.plainIssues(p.id);
    const items = r.items.map((i) => {
      const row = bp.item(p.id, i.key);
      const undef = row ? bp.plainOf(p.id, row, known).codes.filter((c) => !c.term).map((c) => c.token) : [];
      const ws = issues.get(i.key) ?? [];
      return undef.length || ws.length ? { ...i, plain: { undef, empty_ac: ws.some((w) => w.kind === 'empty_ac'), issues: ws.map(issueText) } } : i;
    });
    // A section's first page carries the counts of its browse list (§6.1: All, Open, Dropped, the statuses it offers and the
    // status chips' counts, which ignore the selection), so the console's filter row and status chips need no request of their own.
    const counts = q.section && !q.cursor ? (({ counts: c, statuses, status_counts }) => ({ counts: c, statuses, status_counts }))(browse(db, p, { section: q.section, team: q.team, shared: !!q.shared, limit: 1 })) : undefined;
    return { ...r, items, next_cursor: cursorOf('items', r.next_cursor), project_id: p.id, ...(counts ? { browse: counts } : {}) };
  });
  // Keys may hold a slash (FR-TEAM-04/AC1, PAP-1/C3): the client encodes it (%2F).
  /** Is this item the person's own (§1.5)? His History, and only his, stays visible to him. */
  const ownsItem = (projectId: string, key: string, userId: string): boolean => !!db.prepare('SELECT 1 x FROM bp_items WHERE project_id=? AND key=? AND created_by_kind=? AND created_by_id=?').get(projectId, key, 'member', userId);
  api.get('/api/projects/:id/items/:key', async (req) => {
    z.object({}).strict().parse(req.query ?? {});
    const p = project(req), out = views.detail(p.id, params(req).key!);
    // What this viewer may do with it (§6.1); the route of each action checks it again.
    const di = out['item'] as Omit<Item, 'archived'> & { archived: boolean };
    // The issue or question action bar: shown to the operator, or to a member who approves for the owning team (the route checks it again).
    { const open = ['issue', 'question'].includes(di.kind) && di.status === 'open' && !di.archived && !di.deleted_at; out['issue_actions'] = open && !req.member && isAdmin(actor(req)); }
    out['actions'] = itemActions({ ...di, archived: di.archived ? 1 : 0 }, (out['history'] as { revisions: { rev: number; note: string | null; snapshot: Record<string, unknown> }[] }).revisions, !req.member && isAdmin(actor(req)), (out['dropped'] as { from: string } | undefined) ?? null, (out['step'] as { from: string } | undefined) ?? null);
    // The tasks that name an item are part of the `tasks` component, and so are a hypothesis's experiment runs. A milestone's
    // progress comes from these counts, so a viewer without the component sees none (§6.1).
    if (req.member && !req.member.has(p.id, 'tasks')) {
      out['tasks'] = { items: [], done: 0, total: 0 };
      if (out['research']) out['research'] = { ...(out['research'] as Record<string, unknown>), runs: [] };
    }
    // Every source the item cites, resolved for this viewer (E4): a member gets missing for anything outside their grant.
    const it = out['item'] as { team_id: string | null; body: string | null; fields: Record<string, unknown>; deleted_at: number | null };
    if (d.sources && !it.deleted_at) out['sources'] = await d.sources.resolve(p.id, it.team_id, citedSources(it), req.member);
    // The note it came from (§2.7): its `source` resolved to a vault note for this viewer, with the note's title and date.
    const from = d.meetings && out['sources'] ? await d.meetings.from(it.fields, out['sources'] as Source[]) : null;
    if (from) out['from'] = from;
    // Outside references (§2.2), each linked only through the operator's URL template for its system.
    const systems = parseSystems(p.external_systems);
    out['external'] = refsOf(it.fields).map((r) => ({ ...r, url: refUrl(r, systems) }));
    const decisions = [...new Set((it.body ?? '').match(/\bADR-\d+\b/g) ?? [])].slice(0, 100);
    if (decisions.length) out['inline_decisions'] = db.prepare(`SELECT key, title FROM bp_items
      WHERE project_id=? AND kind='decision' AND deleted_at IS NULL AND key IN (SELECT value FROM json_each(?))`)
      .all(p.id, JSON.stringify(decisions));
    if (req.member) forMember(db, out, req.member.userId, ownsItem(p.id, params(req).key!, req.member.userId));
    return out;
  });
  // The Meetings view (§9): the vault notes live items cite in `source`, newest first; a note this viewer can't read is left out.
  api.get('/api/projects/:id/meetings', async (req) => {
    const q = z.object({ team: z.string().max(100).optional(), shared: sharedIn }).strict().parse(req.query ?? {});
    const p = project(req);
    if (q.team && q.team !== 'project' && !db.prepare('SELECT 1 FROM teams WHERE id=? AND project_id=?').get(q.team, p.id)) throw new KeyError('invalid_argument', `Team ${q.team} is not part of project ${p.key}.`);
    const notes = d.meetings ? await d.meetings.list(p.id, { team: q.team, shared: !!q.shared }, req.member) : [];
    return { notes, items: notes.reduce((n, x) => n + x.items.length, 0), project_id: p.id };
  });
  // The Questions view (§6, §9): the questions of the part or project with what groups them, and the issues that block work.
  api.get('/api/projects/:id/questions', async (req) => {
    const q = z.object({ team: z.string().max(100).optional(), shared: sharedIn, status: z.enum(QUESTION_STATUS).optional() }).strict().parse(req.query ?? {});
    const p = project(req);
    if (q.team && q.team !== 'project' && !db.prepare('SELECT 1 FROM teams WHERE id=? AND project_id=?').get(q.team, p.id)) throw new KeyError('invalid_argument', `Team ${q.team} is not part of project ${p.key}.`);
    const all = d.blueprint.items(p.id), team = q.team === 'project' ? null : q.team;
    // The lead team writes the project-level items, so its questions take them without asking (§3).
    const shared = !!team && (!!q.shared || d.blueprint.leadTeam(p.id) === team);
    const part = q.team === undefined || q.team === '' ? all : all.filter((i) => i.team_id === team || (shared && i.team_id === null));
    const r = questions(part, all, d.blueprint.links(p.id), p.kind === 'research', q.status ?? 'open');
    if (shared) for (const row of [...r.items, ...r.blocking]) if (!row.team_id) row.project_level = true;
    return { ...r, project_id: p.id };
  });
  // What we know (§6, §9): papers and hypotheses, filtered by milestone or hypothesis with the reason for each match. A
  // manuscript is resolved like a source for this viewer, so a member sees its path only where they may read it. A
  // hypothesis's `result` names its latest evidence finding: a member who may read this Blueprint may open every item of
  // it (the item route lets them), so the finding's title shows nothing they could not already open.
  api.get('/api/projects/:id/research', async (req) => {
    const key = z.string().min(1).max(60).optional();
    const q = z.object({ team: z.string().max(100).optional(), shared: sharedIn, milestone: key, hypothesis: key }).strict().parse(req.query ?? {});
    const p = project(req);
    if (q.team && q.team !== 'project' && !db.prepare('SELECT 1 FROM teams WHERE id=? AND project_id=?').get(q.team, p.id)) throw new KeyError('invalid_argument', `Team ${q.team} is not part of project ${p.key}.`);
    const r = views.research(p.id, { ...q, shared: !!q.shared });
    const papers = await Promise.all(r.papers.map(async (x) => {
      if (!x.manuscript) return { ...x, manuscript: null };
      const [m] = d.sources ? await d.sources.resolve(p.id, x.team_id, [x.manuscript], req.member) : [];
      // The text is the paper's own field (Blueprint content); only the vault path that opens it is gated.
      return { ...x, manuscript: m ? { text: m.text, where: m.where, ...(m.path ? { path: m.path } : {}), ...(m.folder ? { folder: true } : {}) } : { text: x.manuscript, where: 'missing' } };
    }));
    return { ...r, papers, project_id: p.id };
  });
  api.get('/api/projects/:id/items/:key/history', async (req) => {
    const q = z.object({ cursor: cursorIn('history'), limit: z.coerce.number().int().min(1).max(50).optional() }).strict().parse(req.query ?? {});
    const { next, ...r } = views.history(project(req).id, params(req).key!, { before: q.cursor, limit: q.limit ?? 50 });
    // A member has no History (see the optional module documentation): revisions name agents and people and hold earlier snapshots.
    if (req.member && !ownsItem(project(req).id, params(req).key!, req.member.userId)) return { ...r, revisions: [], next_cursor: null };
    if (req.member) return { ...r, next_cursor: null };
    return { ...r, next_cursor: cursorOf('history', next) };
  });

  // One page of a Blueprint list (§6.1): the rows, the exact total, the cursors and the filters the hub applied.
  api.get('/api/projects/:id/browse', async (req) => {
    const q = z.object({
      section: z.coerce.number().int().min(1).max(6).optional(), kind: list(20), status: list(20), sel: z.enum(['open', 'live', 'dropped', 'month', 'decide', 'risk']).optional(),
      team: z.string().max(100).optional(), shared: sharedIn, q: z.string().max(200).optional(), cursor: browseCursorIn, limit: z.coerce.number().int().min(1).max(BROWSE_MAX).optional(),
      // List analysis (§6.1): dimension filters, one gap, the count table.
      f: list(40), gap: z.string().max(40).optional(), x: z.string().max(40).optional(),
      // Sort and group (§6.1).
      g: z.string().max(40).optional(), s: z.string().max(10).optional(),
      // The insights of the whole filtered list, for the console's wide-screen rail.
      ins: z.enum(['1']).optional(),
    }).strict().parse(req.query ?? {});
    if ((q.f?.length || q.gap || q.x) && d.featureOn && !d.featureOn('listAnalysis')) throw new KeyError('module_disabled', 'List analysis is off in the Blueprint module on this hub, so filters by dimension, gaps and count tables are not available.');
    const p = project(req), a = actor(req);
    // Counts that read tasks follow what the viewer may read, as the section summary does.
    const tasks = req.member ? (req.member.has(p.id, 'tasks') ? 'all' as const : null) : 'all' as const;
    const viewer = `${a.kind}:${a.id ?? ''}:${req.member ? 'member' : 'admin'}:${tasks ? 'tasks' : '-'}`;
    const { next, prev, ...r } = browse(db, p, { section: q.section, kinds: q.kind, status: q.status, sel: q.sel, team: q.team, shared: !!q.shared, q: q.q, f: q.f, gap: q.gap, x: q.x, g: q.g, s: q.s, tasks, ins: q.ins === '1', offset: q.cursor?.at, limit: q.limit });
    const sig = browseSig(r.filters, viewer);
    if (q.cursor && q.cursor.sig !== sig) throw new KeyError('invalid_argument', 'This cursor was made for other filters or another viewer; start again from the first page.');
    // may_archive: whether this viewer may archive what the list shows (the admin only, §6.1); the route checks it again.
    return { ...r, next_cursor: browseCursor(next, sig), prev_cursor: browseCursor(prev, sig), project_id: p.id, may_archive: !req.member && isAdmin(a) };
  });
  // Archive a dropped item with its subtree, or bring it back (§6.1), one write each. Rights as for any operator write that
  // is not an approver's status move (§1.3): the admin's (op), and the route scope is admin. The kind table decides what may
  // go: only a retired status (RETIRED in kinds.ts), never a status report; archive.ts checks both again in the transaction.
  for (const to of ['archive', 'unarchive'] as const) {
    api.post(`/api/projects/:id/items/:key/${to}`, async (req) => {
      const b = body(z.object({ check: z.boolean().optional(), note: z.string().max(2000).nullable().optional() }).strict(), req);
      const p = project(req), a = op(req);
      const r = archiver.apply(p.id, params(req).key!, to, a, b);
      if (r.done) audit.event(actor(req), `blueprint.${to}`, { kind: 'project', id: p.id }, { key: p.key, item: params(req).key!, items: r.keys.length, version: r.version });
      return { project_id: p.id, ...r };
    });
  }

  // A requirement marked unclear before the question route has no ask: the operator sends its team one fixed notice to ask it (admin only).
  api.post('/api/projects/:id/items/:key/ask-unclear', async (req) => {
    body(z.object({}).strict(), req);
    const p = project(req), a = op(req), key = params(req).key!;
    const r = bp.askClarify(p.id, key);
    audit.event(actor(req), 'blueprint.ask_unclear', { kind: 'project', id: p.id }, { key: p.key, item: key, notified: r.notified });
    return { project_id: p.id, key, ...r };
  });

  api.post('/api/projects/:id/items/:key/clarify', async (req) => {
    const b = body(z.object({ text: z.string().trim().min(1).max(2000), item_rev: z.number().int().positive() }).strict(), req);
    const p = project(req), a = op(req), key = params(req).key!;
    return tx(db, () => {
      const r = bp.clarifyDirect(p.id, key, b.item_rev, b.text, a);
      audit.event(actor(req), 'blueprint.clarify', { kind: 'project', id: p.id }, { key: p.key, item: key, notified: r.notified });
      return { project_id: p.id, key, ...r };
    });
  });

  // The action bar of an open issue or question (the item page): answer, ask its team, name who it waits on, or close it. The operator
  // only; the owning team's coordinator does the same through bp_issue_act. Each action is one history note; the route audits it.
  api.post('/api/projects/:id/items/:key/issue-act', async (req) => {
    const rv = z.number().int().positive();
    const b = body(z.discriminatedUnion('action', [
      z.object({ action: z.literal('answer'), rev: rv, text: z.string().trim().min(1).max(2000), close: z.boolean().optional() }).strict(),
      z.object({ action: z.literal('ask'), rev: rv, text: z.string().trim().min(1).max(2000) }).strict(),
      z.object({ action: z.literal('waiting'), rev: rv, text: z.string().trim().max(120).nullable() }).strict(),
      z.object({ action: z.literal('close'), rev: rv, how: z.enum(['resolved', 'wont_fix', 'duplicate']), reason: z.string().trim().min(1).max(500), duplicate_of: z.string().trim().max(40).optional() }).strict(),
    ]), req);
    if (b.action === 'close' && b.how === 'duplicate' && !b.duplicate_of) throw new KeyError('invalid_argument', 'Name the item this one duplicates.');
    const p = project(req), key = params(req).key!, a = actor(req);
    // The operator acts here; the owning team's coordinator acts through bp_issue_act (an agent), not the console.
    if (req.member) throw approvals.refusal('Only the operator can act on this item here. The owning team\'s coordinator acts through its agent tools.');
    const { rev, ...act } = b;
    const r = bp.issueAct(p.id, key, rev, act as IssueAct, op(req));
    audit.event(actor(req), 'blueprint.issue_act', { kind: 'project', id: p.id }, { key: p.key, item: key, action: b.action, notified: r.notified });
    return { project_id: p.id, key, ...r };
  });

  // ───── writing, proposals, requests ─────
  // Late milestones, one or several at once (the team page): move the date, mark reached, or drop with a reason. All or
  // nothing; each is audited, the Blueprint keeps the history, and each owning team's coordinators get one notice.
  const rev = z.number().int().positive();
  const reason = z.string().trim().min(1).max(500);
  const outcomeSchema = <T extends z.ZodRawShape>(extra: T) => z.discriminatedUnion('action', [
    z.object({ ...extra, action: z.literal('move'), target_at: z.number().int().max(8.64e15), reason: reason.optional() }).strict(),
    z.object({ ...extra, action: z.literal('reach'), reason: reason.optional() }).strict(),
    z.object({ ...extra, action: z.literal('drop'), reason }).strict(),
  ]);
  type Outcome = { action: 'move'; target_at: number; reason?: string } | { action: 'reach' | 'drop'; reason?: string };
  const resolveMissed = (req: FastifyRequest, targets: { key: string; rev: number }[], outcome: Outcome) => {
    const who = op(req), p = project(req);
    if (outcome.action === 'move' && outcome.target_at <= Date.now()) throw new KeyError('invalid_argument', 'Choose a future date.');
    if (new Set(targets.map((t) => t.key)).size !== targets.length) throw new KeyError('invalid_argument', 'Each milestone may be listed once.');
    return tx(db, () => {
      const items = targets.map((t) => {
        const item = bp.item(p.id, t.key);
        if (!item || item.kind !== 'milestone' || item.archived) throw new KeyError('not_found', `No such milestone: ${t.key}.`);
        // Late by the one definition (kinds.ts): the same open-work test the For awareness row was listed by.
        const open = !!(db.prepare(`SELECT ${milestoneOpenWorkSql('i')} w FROM bp_items i WHERE i.project_id=? AND i.key=?`).get(p.id, t.key) as { w: number } | undefined)?.w;
        if (item.rev !== t.rev || !milestoneLate({ status: item.status, target_at: item.fields.target_at, open_work: open })) {
          throw new KeyError('conflict', `Milestone ${t.key} changed. Reopen the team page to see its current state.`);
        }
        return item;
      });
      const changed = items.map((item) => {
        // A moved date keeps a milestone that is under way in progress; a missed one goes back to planned.
        const status = outcome.action === 'move' ? (item.status === 'in_progress' ? 'in_progress' : 'planned') : outcome.action === 'reach' ? 'reached' : 'dropped';
        return { item, status };
      });
      const what = outcome.action === 'move' ? 'Moved the missed milestone to a new date' : `Marked the missed milestone ${outcome.action === 'reach' ? 'reached' : 'dropped'}`;
      const note = outcome.reason ? `${what}: ${outcome.reason}` : what;
      // One write per team part, so each item keeps its own team's history note.
      for (const team of new Set(changed.map((c) => c.item.team_id))) {
        const mine = changed.filter((c) => c.item.team_id === team);
        bp.write(p.id, { version: bp.project(p.id)!.version, note, item_note: note, team_id: team, ops: mine.map(({ item, status }) => (
          { op: 'upsert' as const, kind: 'milestone', key: item.key, rev: item.rev, status, ...(outcome.action === 'move' ? { fields: { target_at: outcome.target_at } } : {}) })) }, who);
        if (team) {
          const keys = mine.map((c) => c.item.key), date = outcome.action === 'move' ? new Date(outcome.target_at).toISOString().slice(0, 10) : '';
          const done = outcome.action === 'move' ? `moved to ${date}` : outcome.action === 'reach' ? 'marked reached' : 'dropped';
          bp.tellCoordinators(team, `The operator ${done} your team's missed milestone${keys.length === 1 ? '' : 's'} ${keys.join(', ')} in ${p.key}${outcome.reason ? `. Reason: ${outcome.reason}` : ''}. Read them with bp_read; plan follow-up work if the change needs it.`);
        }
      }
      for (const { item, status } of changed) {
        audit.event(actor(req), 'blueprint.milestone_resolved', { kind: 'bp_item', id: item.id }, {
          milestone: item.key, project_id: p.id, team_id: item.team_id, from: item.status, to: status,
          ...(outcome.action === 'move' ? { target_at: outcome.target_at } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(targets.length > 1 ? { batch: targets.length } : {}),
        });
      }
      return changed.map(({ item }) => bp.item(p.id, item.key)!);
    });
  };
  api.post('/api/projects/:id/items/:key/resolve-missed', async (req) => {
    const { rev: r, ...outcome } = body(outcomeSchema({ rev }), req);
    return { item: resolveMissed(req, [{ key: params(req).key!, rev: r }], outcome)[0] };
  });
  api.post('/api/projects/:id/milestones/resolve-missed', async (req) => {
    const { items, ...outcome } = body(outcomeSchema({ items: z.array(z.object({ key: z.string().min(1).max(100), rev }).strict()).min(1).max(50) }), req);
    return { items: resolveMissed(req, items, outcome) };
  });
  // Drop a paper the operator no longer pursues, from any status (submitted included), or bring a dropped one back to the
  // status it had. The operator's own act, applied at once: one write with the reason as its history note, an audit event,
  // and one notice to the owning team's coordinators. Claims, findings and the manuscript link stay; a dropped paper's
  // deadline no longer counts, since every paper list that reads it (team page, Home, Research) leaves dropped papers out.
  const paperMove = (req: FastifyRequest, to: 'drop' | 'back', b: { rev: number; reason?: string }) => {
    const who = op(req), p = project(req), key = params(req).key!;
    return tx(db, () => {
      const item = bp.item(p.id, key);
      if (!item || item.kind !== 'paper' || item.archived || item.deleted_at) throw new KeyError('not_found', `No such paper: ${key}.`);
      if (item.rev !== b.rev) throw new KeyError('conflict', `Paper ${key} changed. Reopen it to see its current state.`);
      if ((to === 'drop') === (item.status === 'dropped')) throw new KeyError('conflict', to === 'drop' ? `Paper ${key} is already dropped.` : `Paper ${key} is not dropped.`);
      const status = to === 'drop' ? 'dropped' : paperDrop(bp.revisions(item.id).map((r) => ({ rev: r.rev, at: r.at, note: r.change_note, snapshot: r.snapshot })))!.from;
      const note = to === 'drop' ? (b.reason ? `${PAPER_DROP_NOTE}: ${b.reason}` : PAPER_DROP_NOTE) : `Brought the paper back to ${status}`;
      bp.write(p.id, { version: bp.project(p.id)!.version, note, item_note: note, team_id: item.team_id, ops: [{ op: 'upsert', kind: 'paper', key, rev: item.rev, status }] }, who);
      if (item.team_id) {
        bp.tellCoordinators(item.team_id, to === 'drop'
          ? `The operator dropped your team's paper ${key} in ${p.key}${b.reason ? `. Reason: ${b.reason}` : ''}. Stop planning work for it; its claims, findings and manuscript stay in the Blueprint.`
          : `The operator brought your team's paper ${key} in ${p.key} back to ${status}. Read it with bp_read and plan its work again.`);
      }
      audit.event(actor(req), to === 'drop' ? 'blueprint.paper_dropped' : 'blueprint.paper_brought_back', { kind: 'bp_item', id: item.id }, {
        paper: key, project_id: p.id, team_id: item.team_id, from: item.status, to: status, ...(b.reason ? { reason: b.reason } : {}),
      });
      return bp.item(p.id, key)!;
    });
  };
  api.post('/api/projects/:id/items/:key/drop-paper', async (req) => ({ item: paperMove(req, 'drop', body(z.object({ rev, reason: reason.optional() }).strict(), req)) }));
  api.post('/api/projects/:id/items/:key/bring-back-paper', async (req) => ({ item: paperMove(req, 'back', body(z.object({ rev }).strict(), req)) }));
  // The operator's steps after submission (PAPER_STEPS): a submitted paper accepted, rejected or published, an accepted one
  // published, a rejected one back to drafting; `undo` returns the paper to the status it had before the last such step.
  // Applied at once like a drop: one write with the step (and the operator's note: a venue, DOI or link) as its history note,
  // an audit event and one notice to the owning team's coordinators. A published paper leaves the live lists (views.ts).
  const PAPER_TOLD: Record<PaperStep, string> = {
    accepted: 'Read it with bp_read and plan any final work before it is published.',
    rejected: 'The operator decides next whether it goes back to drafting for resubmission or is dropped; plan no work for it until then.',
    published: 'It leaves the live paper list and its deadline no longer counts; its claims, findings and manuscript stay in the Blueprint.',
    drafting: 'Read it with bp_read and plan its work for resubmission.',
  };
  const stepPaper = (req: FastifyRequest, b: { rev: number; to: PaperStep | 'undo'; note?: string }) => {
    const who = op(req), p = project(req), key = params(req).key!;
    return tx(db, () => {
      const item = bp.item(p.id, key);
      if (!item || item.kind !== 'paper' || item.archived || item.deleted_at) throw new KeyError('not_found', `No such paper: ${key}.`);
      if (item.rev !== b.rev) throw new KeyError('conflict', `Paper ${key} changed. Reopen it to see its current state.`);
      let status: string, note: string;
      if (b.to === 'undo') {
        const last = paperStep(bp.revisions(item.id).map((r) => ({ rev: r.rev, at: r.at, note: r.change_note, snapshot: r.snapshot })));
        if (!last) throw new KeyError('conflict', `Paper ${key} has no step to undo.`);
        status = last.from; note = `Undid the last step: back to ${status}`;
      } else {
        if (!(PAPER_STEPS[item.status ?? ''] ?? []).includes(b.to)) throw new KeyError('conflict', `Paper ${key} is ${item.status}, so it cannot move to ${b.to}.`);
        status = b.to; note = b.note ? `${PAPER_STEP_NOTE[b.to]}: ${b.note}` : PAPER_STEP_NOTE[b.to];
      }
      bp.write(p.id, { version: bp.project(p.id)!.version, note, item_note: note, team_id: item.team_id, ops: [{ op: 'upsert', kind: 'paper', key, rev: item.rev, status }] }, who);
      if (item.team_id) {
        bp.tellCoordinators(item.team_id, b.to === 'undo'
          ? `The operator undid the last step on your team's paper ${key} in ${p.key}: it is ${status} again. Read it with bp_read.`
          : b.to === 'drafting'
            ? `The operator moved your team's paper ${key} in ${p.key} back to drafting${b.note ? `. Note: ${b.note}` : ''}. ${PAPER_TOLD.drafting}`
            : `The operator marked your team's paper ${key} in ${p.key} ${b.to}${b.note ? `. Note: ${b.note}` : ''}. ${PAPER_TOLD[b.to]}`);
      }
      audit.event(actor(req), b.to === 'undo' ? 'blueprint.paper_step_undone' : 'blueprint.paper_step', { kind: 'bp_item', id: item.id }, {
        paper: key, project_id: p.id, team_id: item.team_id, from: item.status, to: status, ...(b.note ? { note: b.note } : {}),
      });
      return bp.item(p.id, key)!;
    });
  };
  api.post('/api/projects/:id/items/:key/paper-step', async (req) => ({ item: stepPaper(req, body(z.object({ rev, to: z.enum(['accepted', 'rejected', 'published', 'drafting']), note: reason.optional() }).strict(), req)) }));
  api.post('/api/projects/:id/items/:key/undo-paper-step', async (req) => ({ item: stepPaper(req, { ...body(z.object({ rev }).strict(), req), to: 'undo' }) }));
  // The admin's Undo of a change a collaborator's agent applied without asking (ADR-035): the earlier state, written back as the operator.
  api.post('/api/projects/:id/items/:key/undo-auto', async (req) => {
    const who = op(req), p = project(req), key = params(req).key!, b = body(z.object({ rev }).strict(), req);
    const r = bp.undoMemberAuto(p.id, key, b.rev, who);
    audit.event(actor(req), 'blueprint.member_auto_undone', { kind: 'project', id: p.id }, { project: p.key, key, rev: b.rev });
    return r;
  });
  api.post('/api/projects/:id/ops', async (req) => {
    const b = body(z.object({ version: z.number().int().min(0), ops: z.array(opSchema).min(1).max(MAX_OPS), note: z.string().max(2000).nullable().optional(), team_id: z.string().max(100).nullable().optional() }).strict(), req);
    const p = project(req), watch = bp.supportWatch(p.id, b.ops as Op[]);
    // A person who approves for a team writes only the operator acts of §1.3 in their team's part; everything else is the admin's (D2).
    const team = d.bpRouting?.actTeam(p.id, b.ops as Op[], b.team_id) ?? null;
    if (req.member && !team) throw approvals.refusal(`${capFirst(anA(approvals.noun))} makes the operator's status moves in their team's part (agree, drop or reopen a requirement, decide a decision entry, move a paper on), except on items an open re-plan marks; the admin makes every other change.`);
    if (!req.member) op(req);
    const who = routed(req, team, true, 'No such project.');
    const r = bp.write(p.id, { version: b.version, ops: b.ops as Op[], note: b.note?.trim() || (req.member ? approvals.noun : 'operator'), item_note: b.note?.trim() || null, team_id: b.team_id ?? null }, bpActor(who));
    bp.deps.audit?.event(who, 'blueprint.write', { kind: 'project', id: p.id }, { key: p.key, version: r.version, ops: b.ops.length });
    return { project_id: p.id, ...r, support_changed: watch(r) };
  });
  // A person's own writes (see the account module's documentation): the hub checks guards, validity and rights, in that order.
  api.post('/api/projects/:id/member-ops', async (req) => {
    const b = body(z.object({ version: z.number().int().min(0), ops: z.array(opSchema).min(1).max(MAX_OPS), note: z.string().max(2000).nullable().optional() }).strict(), req);
    const p = project(req);
    if (!req.member) throw new KeyError('invalid_argument', 'An admin writes with ops; this route is for the other people of the hub.');
    const c = req.member.collab(p.id);
    if (c.collab === 'viewer' || !c.teams.length) throw new KeyError('read_only', 'You can read this project; you do not write in it.');
    const u = db.prepare('SELECT username, display_name FROM admin_users WHERE id=?').get(req.member.userId) as { username: string; display_name: string | null } | undefined;
    const r = bp.memberWrite(p.id, req.member.userId, { version: b.version, ops: b.ops as Op[], reason: b.note ?? null }, { teams: c.teams, collab: c.collab, approves: c.approves, label: u?.display_name || u?.username || 'a person' });
    return { project_id: p.id, ...r };
  });
  const wallsBody = z.object({ teams: z.array(z.string().max(100)).max(20), into: z.string().max(100).nullable().optional(), move: z.union([z.enum(['all', 'none']), z.array(z.string().max(100)).max(500)]).optional() }).strict();
  // The walled parts of a project (ADR-016): the admin names them; open proposals across them turn stale and links across them are pinned.
  api.put('/api/projects/:id/walls', async (req) => {
    const b = body(wallsBody, req);
    const p = project(req);
    return { project_id: p.id, ...bp.setWalls(p.id, b.teams, op(req), { into: b.into ?? null, move: b.move }) };
  });
  // What walling would do, saved nowhere: the items that move, the pins, the links that stay frozen, what is placed by hand (docs/blueprint.md section 3.1).
  api.post('/api/projects/:id/walls/preview', async (req) => {
    const b = body(wallsBody, req);
    const p = project(req);
    return { project_id: p.id, plan: bp.wallPlan(p.id, { teams: b.teams, into: b.into ?? null }) };
  });
  // The owner of a claim takes in what its evidence from the other side of a wall changed ("source changed").
  api.post('/api/projects/:id/accept-source', async (req) => {
    const b = body(z.object({ claim: z.string().min(1).max(100) }).strict(), req);
    const p = project(req);
    if (!req.member) return { project_id: p.id, ...bp.acceptSource(p.id, b.claim, op(req)) };
    const c = req.member.collab(p.id);
    const claim = bp.item(p.id, b.claim);
    if (c.collab === 'viewer' || !c.approves || !claim || claim.kind !== 'claim' || !claim.team_id || !c.teams.includes(claim.team_id)) throw new KeyError('read_only', 'You can read this project; you do not write in it.');
    return { project_id: p.id, ...bp.acceptSource(p.id, b.claim, { kind: 'member', id: req.member.userId }) };
  });
  // The person takes back one of their own open requests.
  api.post('/api/proposals/:id/withdraw', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    if (!req.member) throw new KeyError('invalid_argument', 'An admin rejects a proposal; only the proposer withdraws.');
    const pr = bp.proposal(params(req).id);
    if (!pr || pr.member_user_id !== req.member.userId || !req.member.has(pr.project_id, 'blueprint')) throw new KeyError('not_found', 'No such proposal.');
    return { project_id: pr.project_id, proposal: bp.withdrawMemberProposal(pr.id, req.member.userId) };
  });
  api.get('/api/projects/:id/proposals', async (req) => {
    const q = z.object({ id: z.string().min(1).max(100).optional(), status: z.enum(['open', 'applied', 'rejected', 'withdrawn', 'stale']).optional(), cursor: cursorIn('proposals'), limit: z.coerce.number().int().min(1).max(100).optional() }).strict().parse(req.query ?? {});
    const p = project(req);
    const limit = q.limit ?? 100, offset = q.cursor ?? 0;
    const selected = q.id ? bp.proposal(q.id) : undefined;
    const target = selected?.project_id === p.id && (!q.status || selected.status === q.status) ? selected : undefined;
    if (!req.member) { // newest first, paged in SQL
      const r = q.id ? { proposals: target && !offset ? [target] : [], total: target ? 1 : 0 }
        : bp.proposalsPage(p.id, { status: q.status, limit, offset });
      return { project: pref(p), proposals: r.proposals.map(withReview(req)), total: r.total, next_cursor: cursorOf('proposals', offset + limit < r.total ? offset + limit : null) };
    }
    // A person who approves lists the proposals routed to the teams they approve for now, and reads those of their teams that wait for
    // the admin (`needs_admin`, never theirs to decide); filtered before paging.
    const mine = new Set(approvals.approverTeams(req.member.userId));
    const list = !mine.size ? [] : q.id ? (target ? [target] : []) : bp.proposals(p.id, { status: q.status });
    const routes = d.bpRouting?.routes(p.id, list) ?? new Map<string, string | null>();
    const all = list.flatMap((x) => { const t = routes.get(x.id) ?? null; return t && mine.has(t) ? [x] : d.bpRouting && heldForAdmin(x, t, mine) ? [{ ...x, needs_admin: true }] : []; }).reverse(); // newest first
    return { project: pref(p), proposals: all.slice(offset, offset + limit).map(unnamed).map(withReview(req)), total: all.length, next_cursor: cursorOf('proposals', offset + limit < all.length ? offset + limit : null) };
  });
  /** The review diff of a proposal: what it sends out, brings in or replaces (proposalReview.ts). */
  const withReview = (req: FastifyRequest) => <T extends Proposal>(pr: T) => ({ ...pr, diff: reviewDiff(db, bp, pr, {
    member: req.member ? { tasks: req.member.has(pr.project_id, 'tasks'), owns: (key: string) => ownsItem(pr.project_id, key, req.member!.userId) } : null,
  }) });
  /** A person reads no other person's name (§1.5): where a kept change line lists the approvers, theirs names the team. */
  const unnamed = <T extends Proposal>(pr: T): T => {
    if (!pr.verdicts) return pr;
    const team = (db.prepare('SELECT name FROM teams WHERE id=?').get(pr.team_id) as { name: string } | undefined)?.name ?? 'this team';
    const forTeam = `${anA(approvals.noun)} for `;
    return { ...pr, verdicts: pr.verdicts.map((v) => v.to && v.to !== 'the admin' && !v.to.startsWith(forTeam) ? { ...v, to: forTeam + team } : v) };
  };
  const decided = (req: FastifyRequest, r: { proposal: Proposal }) => ({ project_id: r.proposal.project_id, ...r, proposal: req.member ? unnamed(r.proposal) : r.proposal });
  /**
   * The actor deciding a proposal: routed to the approvers of the team that owns everything it touches (§1.3). A person
   * decides only proposals routed to them, so any other, one they may read included, answers like an unknown proposal.
   * Audited with `via`.
   */
  const decidesProposal = (req: FastifyRequest): Actor => {
    const pr = bp.proposal(params(req).id);
    if (!req.member) op(req);
    if (!pr) { if (req.member) throw new KeyError('not_found', 'No such proposal.'); return actor(req); }
    if (req.member && !req.member.has(pr.project_id, 'blueprint')) throw new KeyError('not_found', 'No such proposal.');
    return routed(req, d.bpRouting?.proposalTeam(pr) ?? null, false, 'No such proposal.');
  };
  const audited = (who: Actor, what: 'applied' | 'rejected' | 'stale', pr: { id: string; project_id: string }) => {
    if (who.via) bp.deps.audit?.event(who, 'blueprint.proposal_decide', { kind: 'bp_proposal', id: pr.id }, { project: pr.project_id, status: what });
  };
  api.post('/api/proposals/:id/apply', async (req) => {
    // `ops`: the op numbers (1-based) to apply; the others are declined (partial apply, docs/blueprint.md §2.6).
    const b = body(z.object({ note: z.string().max(2000).nullable().optional(), ops: z.array(z.number().int().min(1)).min(1).max(500).optional() }).strict(), req);
    const who = decidesProposal(req), r = bp.applyProposal(params(req).id, bpActor(who), b.note ?? null, b.ops?.map((i) => i - 1));
    audited(who, r.proposal.status === 'stale' ? 'stale' : 'applied', r.proposal);
    return decided(req, r);
  });
  api.post('/api/proposals/:id/reject', async (req) => {
    const b = body(z.object({ note: z.string().max(2000).nullable().optional() }).strict(), req);
    const who = decidesProposal(req), pr = bp.rejectProposal(params(req).id, bpActor(who), b.note ?? null);
    audited(who, 'rejected', pr);
    return decided(req, { proposal: pr });
  });
  // Ask for a fresh one (docs/blueprint.md §4): whoever decides the proposal asks its proposer and the proposing team's coordinators.
  api.post('/api/proposals/:id/ask-fresh', async (req) => {
    body(z.object({}).strict(), req);
    const who = decidesProposal(req), pr = bp.askFreshProposal(params(req).id);
    bp.deps.audit?.event(who, 'blueprint.proposal_ask_fresh', { kind: 'bp_proposal', id: pr.id }, { project: pr.project_id });
    return { ok: true, project_id: pr.project_id, proposal_id: pr.id };
  });
  api.post('/api/projects/:id/report-request', async (req) => {
    const b = body(z.object({ note: z.string().trim().max(500).optional(), team_id: z.string().max(100).optional() }).strict(), req);
    const p = project(req);
    if (!req.member) op(req);
    // A person who approves asks their own team for a report on its part; the admin asks one team or every running team.
    if (req.member && !b.team_id) throw new KeyError('invalid_argument', 'Name the team (team_id) whose part you ask a report for.');
    const inProject = !!b.team_id && !!db.prepare('SELECT 1 FROM teams WHERE id=? AND project_id=?').get(b.team_id, p.id);
    if (b.team_id && !inProject) throw new KeyError(req.member ? 'not_found' : 'invalid_argument', req.member ? 'team not found' : `Team ${b.team_id} is not part of project ${p.key}.`);
    const who = b.team_id ? routed(req, b.team_id, true, 'team not found') : actor(req);
    const r = bp.requestReport(p.id, b.note || null, bpActor(who), { ...(b.team_id ? { teamId: b.team_id } : {}), as: who, ...(req.member ? { by: `${capFirst(anA(approvals.noun))} of your team` } : {}) });
    return { project: r.project, project_id: r.project.id, teams: r.teams };
  });

  // ───── start over: re-plans ─────
  const rpParams = (req: FastifyRequest) => req.params as { id: string };
  const withDiff = (id: string) => { const r = bp.replan(id); if (!r) throw new KeyError('not_found', 'No such re-plan.'); return { project_id: r.project_id, replan: r, diff: bp.replanDiff(id) }; };
  api.post('/api/projects/:id/replan', async (req) => {
    const b = body(z.object({ team_id: z.string().max(100).nullable().optional(), kinds: z.array(z.string().max(20)).min(1).max(20).optional(), note: z.string().max(1000).nullable().optional() }).strict(), req);
    const r = bp.startReplan(project(req).id, b, op(req));
    return { project_id: r.replan.project_id, replan: r.replan, reset: r.reset };
  });
  api.get('/api/projects/:id/replans', async (req) => {
    z.object({}).strict().parse(req.query ?? {});
    const p = project(req), list = bp.replans(p.id), open = list.filter((r) => r.status === 'open');
    return { project: pref(p), project_id: p.id, replans: list, open: open.map((r) => ({ ...r, diff: bp.replanDiff(r.id) })) };
  });
  api.get('/api/replans/:id', async (req) => { z.object({}).strict().parse(req.query ?? {}); op(req); return withDiff(rpParams(req).id); });
  api.get('/api/replans/:id/snapshot.md', async (req, reply) => {
    op(req);
    const s = bp.replanSnapshot(rpParams(req).id);
    if (!s) throw new KeyError('not_found', 'No such re-plan.');
    const p = bp.project(s.replan.project_id)!;
    return reply.type('text/markdown; charset=utf-8').header('content-disposition', `attachment; filename="${p.key}-${s.replan.id}-snapshot.md"`).header('x-project-id', p.id).send(s.text);
  });
  api.post('/api/replans/:id/cancel', async (req) => {
    const b = body(z.object({ note: z.string().max(1000).nullable().optional() }).strict(), req);
    const r = bp.cancelReplan(rpParams(req).id, op(req), b.note ?? null);
    return { project_id: r.replan.project_id, ...r };
  });
  api.post('/api/replans/:id/submit', async (req) => {
    const b = body(z.object({ note: z.string().max(2000).nullable().optional() }).strict(), req);
    const r = bp.submitReplanAsOperator(rpParams(req).id, op(req), b.note ?? null);
    return { project_id: r.replan.project_id, ...r, diff: bp.replanDiff(r.replan.id) };
  });

  // ───── export, summary, Home ─────
  api.get('/api/projects/:id/export.md', async (req, reply) => {
    const q = z.object({ paper: z.string().regex(/^PAP-\d+$/).optional() }).strict().parse(req.query ?? {});
    const p = project(req);
    if (req.member && !req.member.mayExport(p.id)) throw new KeyError('export_denied', 'Exports are not part of your access to this project.');
    const r = views.exportMarkdown(p.id, q.paper);
    // A member's export is audited (see the optional module documentation); the admin's is not.
    if (req.member) audit.event(actor(req), 'export.read', { kind: 'project', id: p.id }, { what: 'blueprint', project_id: p.id, ...(q.paper ? { paper: q.paper } : {}), bytes: Buffer.byteLength(r.text) });
    return reply.type('text/markdown; charset=utf-8').header('content-disposition', `attachment; filename="${r.name}"`).header('x-project-id', p.id).send(r.text);
  });
  // The lossless JSON export (blueprint.md §4.2) carries agent and team ids: the admin's alone (scope `admin`), and
  // refused here too should a member ever reach it.
  api.get('/api/projects/:id/export.json', async (req, reply) => {
    z.object({}).strict().parse(req.query ?? {});
    if (!isAdmin(actor(req))) throw adminOnly();
    const p = project(req);
    const r = views.exportJson(p.id);
    return reply.type('application/json; charset=utf-8').header('content-disposition', `attachment; filename="${r.name}"`).header('x-project-id', p.id).send(r.text);
  });
  // Restore from an export in one write (§4.2): the admin's alone; check returns the plan and writes nothing.
  api.post('/api/projects/:id/restore', { bodyLimit: MAX_RESTORE_BODY, config: { bodyLimitMessage: `The restore is too large: this route takes at most ${MAX_RESTORE_BODY} bytes and accepts export text of up to ${MAX_RESTORE_TEXT} characters.` } }, async (req) => {
    const b = body(z.object({
      text: z.string().min(1).max(MAX_RESTORE_TEXT), team_id: z.string().max(100).nullable().optional(), tracks: z.array(z.string().min(1).max(60)).max(200).optional(),
      remove_missing: z.boolean().optional(), check: z.boolean().optional(), note: z.string().max(2000).nullable().optional(),
      // Applying names the base version the check returned; backup, authors and team_map are for authorship and team remap.
      version: z.number().int().min(0).optional(), backup: z.string().max(124).nullable().optional(),
      authors: z.record(z.string().max(100), z.string().min(1).max(100)).refine((m) => Object.keys(m).length <= 500, 'At most 500 authors.').optional(),
      team_map: z.record(z.string().max(100), z.string().min(1).max(100)).refine((m) => Object.keys(m).length <= 200, 'At most 200 teams.').optional(),
    }).strict(), req);
    const p = project(req), a = op(req);
    const r = bp.restore(p.id, b, a);
    if (r.status === 'applied' && r.result && !r.retried) bp.deps.audit?.event(actor(req), 'blueprint.restore', { kind: 'project', id: p.id }, { key: p.key, version: r.result.version, format: r.plan.format, added: r.plan.added.length, restored: r.plan.restored.length, changed: r.plan.changed.length, removed: r.plan.removed.length, verified: r.plan.authors.verified, l2: r.plan.authors.l2, digest: r.plan.digest, ...(b.backup ? { backup: b.backup } : {}), ...(b.team_id ? { team_id: b.team_id } : {}) });
    const { ops: _ops, ...plan } = r.plan; // the ops can be thousands; the counts are what the operator reviews
    return { project_id: p.id, ...r, plan };
  });
  api.get('/api/projects/:id/summary', async (req) => {
    const q = z.object({ team: z.string().max(100).optional(), shared: sharedIn }).strict().parse(req.query ?? {});
    const p = project(req);
    // Coverage's No task list counts only tasks this viewer may see: a member needs the `tasks` component (§6).
    const mine = req.member ? { only: new Set(req.member.projects('blueprint')), tasks: req.member.has(p.id, 'tasks') ? 'all' as const : null } : {};
    const summary = views.summary(p.id, q.team, Date.now(), { ...mine, shared: !!q.shared });
    return req.member ? { ...summary, can_manage_budget: !!canBudget(req, p.id) } : { ...summary, capacity:bp.capacity(p.id) };
  });
  api.get('/api/projects/:id/refinements', async (req) => {
    const p = project(req);
    const { team, scope } = z.object({ team: z.string().max(100).optional(), scope: z.literal('criteria').optional() }).strict().parse(req.query ?? {});
    const recent = Date.now() - 24 * 60 * 60_000;
    const refinements = db.prepare(`WITH latest AS (
      SELECT r.id, r.team_id, t.name AS team_name, r.requested_at, r.answered_at, r.proposal_id,
        json_array_length(r.scope_keys) AS requirements, row_number() OVER (PARTITION BY r.team_id ORDER BY r.requested_at DESC, r.id DESC) AS position
      FROM bp_report_requests r JOIN teams t ON t.id=r.team_id
      WHERE r.project_id=? AND t.project_id=r.project_id AND r.kind='plan' AND r.scope_keys IS NOT NULL
        AND COALESCE(json_extract(r.checks, '$.criteria'), 0)=?
        AND COALESCE(json_extract(r.checks, '$.roadmap'), 0)=0
        AND (? IS NULL OR r.team_id=?) AND (r.answered_at IS NULL OR r.answered_at>=?)
    )
    SELECT id, team_id, team_name, requested_at, answered_at, proposal_id, requirements
    FROM latest WHERE position=1 ORDER BY answered_at IS NOT NULL, requested_at DESC, id DESC`)
      .all(p.id, scope === 'criteria' ? 1 : 0, team ?? null, team ?? null, recent);
    return { refinements };
  });
  // Project settings (docs/blueprint.md §3): what a change of kind changes and keeps, before the save.
  api.get('/api/projects/:id/kind-effects', async (req) => {
    const q = z.object({ kind: z.enum(['implementation', 'research']) }).strict().parse(req.query ?? {});
    op(req);
    return bp.kindEffects(project(req).id, q.kind);
  });
  // Rules (docs/blueprint.md §4 Rules, ADR-006): each team's state of every rule, and the changes they applied. Reading
  // follows the project's grant; turning one on, pausing it or turning it off is the operator's, audited.
  api.get('/api/projects/:id/rules', async (req) => {
    z.object({}).strict().parse(req.query ?? {});
    return { rules: bp.rules(project(req).id) };
  });
  api.put('/api/projects/:id/rules', async (req) => {
    const b = body(z.object({ team_id: z.string().min(1).max(100), rule: z.enum(['release_notes']), state: z.enum(['on', 'paused', 'off']) }).strict(), req);
    const a = op(req), p = project(req);
    const r = bp.setRule(p.id, b.team_id, b.rule, b.state, a.id);
    if (r.was !== r.state) audit.event(actor(req), 'blueprint.rule', { kind: 'project', id: p.id }, { team: b.team_id, rule: b.rule, was: r.was, state: r.state });
    return { rule: bp.rules(p.id).find((x) => x.team_id === b.team_id && x.rule === b.rule) };
  });
  api.get('/api/projects/:id/rules/applied', async (req) => {
    const q = z.object({ team_id: z.string().max(100).optional(), since: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).strict().parse(req.query ?? {});
    const p = project(req);
    return { project: pref(p), changes: bp.appliedByRules(p.id, { ...(q.team_id ? { team: q.team_id } : {}), ...(q.since ? { since: q.since } : {}), ...(q.limit ? { limit: q.limit } : {}) }), rules: bp.rules(p.id).filter((x) => !q.team_id || x.team_id === q.team_id) };
  });
  // An ecosystem's projects, each read only after the viewer's grant on it is checked (see the optional module documentation).
  api.get('/api/projects/:id/overview', async (req) => {
    z.object({}).strict().parse(req.query ?? {});
    const p = project(req);
    return views.overview(p.id, req.member ? { only: new Set(req.member.projects('blueprint')), proposals: new Set((d.bpRouting?.routedTo(req.member.userId) ?? []).map((x) => x.id)) } : {});
  });
  api.get('/api/blueprint/attention', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(50).optional() }).strict().parse(req.query ?? {});
    // A member: granted projects only, and the proposals routed to them.
    const only = req.member ? { projects: new Set(req.member.projects('blueprint')), proposals: new Set((d.bpRouting?.routedTo(req.member.userId) ?? []).map((p) => p.id)) } : undefined;
    return views.attention({ limit: q.limit ?? 50, ...(only ? { only } : {}) });
  });

  // Saved list views, per user: a project is seen when it exists and, for a member, is granted with blueprint.
  registerBlueprintViewsApi(api, { featureOn: d.featureOn, db, sees: (req, id) => { try { const p = views.mustProject(id); return !req.member || req.member.has(p.id, 'blueprint'); } catch { return false; } } });

  // ───── Settings: limits ─────
  api.get('/api/settings/blueprint', async () => ({ limits: asApi(bp.limits), defaults: asApi(DEFAULT_LIMITS), max: Object.fromEntries(Object.entries(LIMIT_SETTINGS).map(([k, s]) => [k, s.max])) }));
  api.put('/api/settings/blueprint', async (req) => {
    const b = body(z.object({ limits: limitsBody }).strict(), req);
    // null resets one limit to its default; a value left out keeps the current one.
    const next: Record<string, number> = { ...stored(db) };
    for (const [k, v] of Object.entries(b.limits)) { if (v === null) delete next[k]; else if (v !== undefined) next[k] = v as number; }
    db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(SETTINGS_KEY, JSON.stringify(next), Date.now());
    bp.setLimits(toService(next));
    // A lowered reports_per_project archives the reports over it now (§6).
    bp.archiveAllReports();
    bp.deps.audit?.event(actor(req), 'blueprint.limits', null, b.limits);
    return { limits: asApi(bp.limits), defaults: asApi(DEFAULT_LIMITS) };
  });
}
