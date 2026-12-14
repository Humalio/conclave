/**
 * What the hub can undo for the Assistant (docs/assistant.md, "Route tags" and "Undo"): for each route tagged undo, what
 * it changes, how that thing reads now, and the calls that put it back. Every undo-tagged route has an entry here (a test
 * checks it); a change with no stored state to restore is not tagged undo.
 */
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { parseSystems } from '../blueprint/external.js';
import { statusMeanings, MEANING_KINDS } from '../blueprint/blueprint.js';
import type { Db } from '../db/db.js';
import type { Directives, DirectiveChange, DirectivePlan } from '../directives/directives.js';
import { DIRECTIVE_BODY } from '../admin/directivesApi.js';
import { LIBRARY_BODY } from '../admin/libraryApi.js';
import type { BriefMode, Library } from '../library/library.js';
import { KeyError } from '../keys/keys.js';
import { Keywords } from '../teams/keywords.js';
import { peopleOf } from '../modules/people.js';

export interface UndoKit { db: Db; directives: Directives; /** The agent library (docs/agent-library.md); set once the hub has built it. */ library?: Library }

/** A change as it is checked before it is made or held. */
export interface Planned {
  /** What it changes, "<kind>:<id>"; a new thing has "<kind>:new" until the call names it. */
  target: string;
  /** How it reads now: shown in the panel, and what Undo restores. */
  before: unknown;
  /** For a held change, how it will read. */
  after?: unknown;
}
export interface Done { target: string; after: unknown; undo: Record<string, unknown> }
/** One step of an Undo: a console call made with the operator's session, or a service call made as the operator. */
export type Step = { method: 'POST' | 'PATCH' | 'DELETE'; url: string; pattern: string; body?: unknown } | { run: (actor: Actor) => void };

export interface Call { params: Record<string, string>; body: Record<string, unknown>; /** The Assistant's agent id. */ holder: string }

export interface UndoRoute {
  /** The hub waits before applying it (docs/assistant.md, "The directive hold"). */
  hold?: boolean;
  /** Check the call and say what it changes. Throws the refusal; writes nothing. */
  plan(kit: UndoKit, c: Call): Planned;
  /** How a target reads now, as a string: equal strings mean nothing changed it. */
  state(kit: UndoKit, target: string): string;
  /** After the call: the target (a new thing's id from the answer), how it reads, and what Undo needs. */
  done(kit: UndoKit, c: Call, p: Planned, answer: unknown): Done;
  undo(kit: UndoKit, target: string, before: unknown, undo: Record<string, unknown>): Step[];
  /** A reason Undo cannot work that says more than "it changed since". Throws it; checked first. */
  blocked?(kit: UndoKit, target: string): void;
}

const bad = (m: string) => new KeyError('invalid_argument', m);
const parse = <T extends z.ZodType>(s: T, v: unknown): z.infer<T> => {
  const r = s.safeParse(v);
  if (!r.success) throw bad(r.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
};
/** The body holds only fields the Assistant may set; any other is the operator's to change in the console. */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const no = Object.keys(body).filter((k) => !allowed.includes(k));
  if (no.length) throw bad(`The Assistant does not change ${no.join(', ')} of ${what}: the operator does that in the console. It may change: ${allowed.join(', ')}.`);
}
const row = (db: Db, sql: string, ...a: string[]) => db.prepare(sql).get(...a) as Record<string, unknown> | undefined;
const idOf = (target: string) => target.slice(target.indexOf(':') + 1);

// ───── directives: held, then made by their own routes; undone from the stored versions ─────
const directiveState = (db: Db, id: string) => row(db, 'SELECT status, version, title, body, scope_kind, scope_ref, category, tags FROM directives WHERE id=?', id) ?? null;
/** An exemption's state: whether its directive is active and which exemption of that target is in force. */
function exemptionState(db: Db, target: string): unknown {
  const [, dir, kind, ...ref] = target.split(':');
  const x = row(db, 'SELECT id FROM directive_exemptions WHERE directive_id=? AND target_kind=? AND target_ref=? AND removed_at IS NULL', dir!, kind!, ref.join(':'));
  return { status: directiveState(db, dir!)?.['status'] ?? null, exemption: x?.['id'] ?? null };
}
const stateString = (v: unknown) => JSON.stringify(v ?? null);

function directiveRoute(change: (kit: UndoKit, c: Call) => { change: DirectiveChange; target: (p: DirectivePlan) => string }, rest: Pick<UndoRoute, 'done' | 'undo'>): UndoRoute {
  return {
    hold: true,
    plan(kit, c) {
      const x = change(kit, c), p = kit.directives.plan(x.change);
      return { target: x.target(p), before: p.before, after: { ...p.after, reach: p.reach, gained: p.gained, lost: p.lost } };
    },
    state: (kit, target) => stateString(target.startsWith('exemption:') ? exemptionState(kit.db, target) : directiveState(kit.db, idOf(target))),
    ...rest,
  };
}
const scopeOfBody = (s: { kind: 'hub' | 'project' | 'team' | 'role' | 'agent'; ref?: string | null } | undefined) => (s ? { kind: s.kind, ref: s.ref ?? null } : undefined);

const createDirective = directiveRoute(
  (_kit, c) => {
    const b = parse(DIRECTIVE_BODY.create, c.body);
    return { change: { kind: 'create', title: b.title, body: b.body, scope: scopeOfBody(b.scope)!, category: b.category, tags: b.tags }, target: () => 'directive:new' };
  },
  {
    done: (kit, _c, _p, answer) => {
      const id = (answer as { directive: { id: string } }).directive.id;
      return { target: `directive:${id}`, after: directiveState(kit.db, id), undo: { id } };
    },
    undo: (kit, _t, _b, u) => [{ run: (actor) => void kit.directives.retire(String(u['id']), 'Undone', actor) }],
  });

const updateDirective = directiveRoute(
  (_kit, c) => {
    const b = parse(DIRECTIVE_BODY.update, c.body);
    return { change: { kind: 'update', id: c.params['id']!, title: b.title, body: b.body, scope: scopeOfBody(b.scope), category: b.category, tags: b.tags, minor: b.minor }, target: () => `directive:${c.params['id']}` };
  },
  {
    done: (kit, _c, p) => ({ target: p.target, after: directiveState(kit.db, idOf(p.target)), undo: { id: idOf(p.target) } }),
    undo: (kit, _t, before, u) => {
      const b = before as { title: string; body: string; scope: { kind: 'hub' | 'project' | 'team' | 'role' | 'agent'; ref: string | null }; category: string | null; tags: string[] };
      return [{ run: (actor) => void kit.directives.update(String(u['id']), { title: b.title, body: b.body, scope: b.scope, category: b.category, tags: b.tags, note: 'Undone' }, actor) }];
    },
  });

const retireDirective = directiveRoute(
  (_kit, c) => {
    parse(DIRECTIVE_BODY.retire, c.body);
    return { change: { kind: 'retire', id: c.params['id']! }, target: () => `directive:${c.params['id']}` };
  },
  {
    done: (kit, _c, p) => ({ target: p.target, after: directiveState(kit.db, idOf(p.target)), undo: { id: idOf(p.target) } }),
    undo: (kit, _t, _b, u) => [{ run: (actor) => void kit.directives.restore(String(u['id']), actor) }],
  });

const exemptDirective = directiveRoute(
  (_kit, c) => {
    const b = parse(DIRECTIVE_BODY.exempt, c.body), id = c.params['id']!;
    return { change: { kind: 'exempt', id, target: { kind: b.target_kind, ref: b.target_ref } }, target: (p) => `exemption:${id}:${p.exemption!.kind}:${p.exemption!.ref}` };
  },
  {
    done: (kit, _c, p, answer) => {
      const a = answer as { exemption: { id: string }; directive: { id: string } };
      return { target: p.target, after: exemptionState(kit.db, p.target), undo: { id: a.directive.id, exemption: a.exemption.id } };
    },
    undo: (kit, _t, _b, u) => [{ run: (actor) => void kit.directives.unexempt(String(u['id']), String(u['exemption']), actor) }],
  });

const unexemptDirective = directiveRoute(
  (_kit, c) => {
    const id = c.params['id']!;
    return { change: { kind: 'unexempt', id, exemptionId: c.params['exemptionId']! }, target: (p) => `exemption:${id}:${p.exemption!.kind}:${p.exemption!.ref}` };
  },
  {
    done: (kit, c, p) => {
      const x = p.before as { exemption: { note: string | null } };
      return { target: p.target, after: exemptionState(kit.db, p.target), undo: { id: c.params['id'], note: x.exemption.note } };
    },
    undo: (kit, target, _b, u) => {
      const [, , kind, ...ref] = target.split(':');
      return [{ run: (actor) => void kit.directives.exempt(String(u['id']), { kind: kind as 'agent' | 'team' | 'project', ref: ref.join(':'), note: (u['note'] as string | null) ?? null }, actor) }];
    },
  });

// ───── projects ─────
const PROJECT_FIELDS = ['name', 'kind', 'status', 'parent_id', 'single_team', 'lead_team_id', 'external_systems', 'status_meanings', 'keywords'] as const;
const projectRow = (db: Db, id: string) => row(db, `SELECT name, kind, status, review_policy, task_intake, ${peopleOf(db).sql.boardShared('projects.id')} AS board_shared, single_team, lead_team_id, parent_id, external_systems, status_meanings FROM projects WHERE id=?`, id);
const projectState = (kit: UndoKit, target: string) => {
  const p = projectRow(kit.db, idOf(target));
  return stateString(p ? { ...p, keywords: new Keywords(kit.db).ofProject(idOf(target)) } : null);
};

const createProject: UndoRoute = {
  plan(_kit, c) {
    onlyFields(c.body, ['key', 'name', 'kind', 'single_team', 'parent_id', 'keywords'], 'a new project');
    return { target: 'project:new', before: null };
  },
  state: projectState,
  done(kit, _c, _p, answer) {
    const x = (answer as { project: { id: string; key: string; name: string } }).project;
    return { target: `project:${x.id}`, after: { id: x.id, key: x.key, name: x.name }, undo: { id: x.id } };
  },
  undo: (_kit, _t, _b, u) => [{ method: 'PATCH', url: `/api/projects/${encodeURIComponent(String(u['id']))}`, pattern: '/api/projects/:id', body: { status: 'closed' } }],
};

const editProject: UndoRoute = {
  plan(kit, c) {
    onlyFields(c.body, PROJECT_FIELDS, 'a project');
    if (!Object.keys(c.body).length) throw bad('Nothing to change.');
    const id = c.params['id']!, p = projectRow(kit.db, id);
    if (!p) throw new KeyError('not_found', "No such project: use the project's id.");
    const before: Record<string, unknown> = {};
    for (const k of Object.keys(c.body)) {
      if (k === 'keywords') before[k] = new Keywords(kit.db).ofProject(id);
      else if (k === 'single_team') before[k] = !!p[k];
      else if (k === 'external_systems') { const l = parseSystems(p[k] as string | null); before[k] = l.length ? l : null; }
      else if (k === 'status_meanings') {
        // Only the statuses sent change, so only those are restored; '' removes a sentence that was not there before.
        const was = statusMeanings(p as { status_meanings?: string }), sent = (c.body[k] ?? {}) as Record<string, Record<string, unknown>>;
        before[k] = Object.fromEntries(MEANING_KINDS.filter((m) => sent[m] && typeof sent[m] === 'object')
          .map((m) => [m, Object.fromEntries(Object.keys(sent[m]!).map((s) => [s, was[m]?.[s] ?? '']))]));
      } else before[k] = p[k] ?? null;
    }
    return { target: `project:${id}`, before };
  },
  state: projectState,
  done: (_kit, c, p) => ({ target: p.target, after: c.body, undo: { id: idOf(p.target) } }),
  undo: (_kit, _t, before, u) => [{ method: 'PATCH', url: `/api/projects/${encodeURIComponent(String(u['id']))}`, pattern: '/api/projects/:id', body: before }],
};

// ───── teams ─────
const TEAM_FIELDS = ['name', 'keywords', 'lease_minutes', 'max_review_rounds', 'stall_minutes', 'close_on_approve', 'feedback_nudge', 'wake_all'] as const;
const TEAM_FLAGS = ['close_on_approve', 'feedback_nudge', 'wake_all'];
const teamRow = (db: Db, id: string) => row(db, `SELECT name, goal, limits, checkpoints, lease_minutes, max_review_rounds, stall_minutes, close_on_approve, coordinator_reviews, feedback_nudge, wake_all,
  coordinator_decides_blueprint, coordinator_records_done, recruiting, recruit_max, recruit_roles, recruit_template_id, recruit_days FROM teams WHERE id=?`, id);
const teamPause = (db: Db, id: string) => row(db, 'SELECT status, paused_reason, paused_until, paused_note FROM teams WHERE id=?', id);
const edits = (kit: UndoKit, id: string) => { const t = teamRow(kit.db, id); return t ? { ...t, keywords: new Keywords(kit.db).ofTeam(id) } : null; };
const teamUrl = (id: string, rest = '') => `/api/teams/${encodeURIComponent(id)}${rest}`;
const mustTeam = (kit: UndoKit, id: string) => {
  const t = teamRow(kit.db, id);
  if (!t) throw new KeyError('not_found', 'No such team.');
  return t;
};

// Messaging grants, limits, checkpoints and a member's chosen key are the operator's to set.
const NEW_TEAM_FIELDS = ['name', 'goal', 'members', 'project_id', 'more_teams', 'keywords', 'lease_minutes', 'max_review_rounds', 'stall_minutes'] as const;

const createTeam: UndoRoute = {
  plan(_kit, c) {
    onlyFields(c.body, NEW_TEAM_FIELDS, 'a new team');
    const members = Array.isArray(c.body['members']) ? (c.body['members'] as unknown[]) : [];
    for (const m of members) if (m && typeof m === 'object') onlyFields(m as Record<string, unknown>, ['agent_id', 'role'], "a new team's member");
    // The role's rights and team rights are never mixed (docs/assistant.md): joining a team is the operator's to do.
    if (members.some((m) => m && typeof m === 'object' && (m as Record<string, unknown>)['agent_id'] === c.holder)) {
      throw new KeyError('denied', 'You cannot put yourself in a new team. The operator adds the Assistant to a team in the console.');
    }
    return { target: 'newteam:new', before: null };
  },
  // A new team is stopped only while nothing about it changed: its settings, whether it runs, its members and its tasks.
  state(kit, target) {
    const id = idOf(target), t = edits(kit, id);
    return stateString(t && { ...t, status: teamPause(kit.db, id)?.['status'],
      members: kit.db.prepare('SELECT agent_id, role FROM team_members WHERE team_id=? AND removed_at IS NULL ORDER BY agent_id, role').all(id),
      tasks: row(kit.db, 'SELECT COUNT(*) n FROM tasks WHERE team_id=?', id)?.['n'] });
  },
  done(_kit, _c, _p, answer) {
    const x = (answer as { team: { id: string; name: string } }).team;
    return { target: `newteam:${x.id}`, after: { id: x.id, name: x.name }, undo: { id: x.id } };
  },
  undo: (_kit, _t, _b, u) => [{ method: 'POST', url: teamUrl(String(u['id']), '/stop'), pattern: '/api/teams/:id/stop' }],
};

const editTeam: UndoRoute = {
  plan(kit, c) {
    onlyFields(c.body, TEAM_FIELDS, 'a team');
    if (!Object.keys(c.body).length) throw bad('Nothing to change.');
    const id = c.params['id']!, t = mustTeam(kit, id);
    const before = Object.fromEntries(Object.keys(c.body).map((k) => [k, k === 'keywords' ? new Keywords(kit.db).ofTeam(id) : TEAM_FLAGS.includes(k) ? !!t[k] : t[k]]));
    return { target: `team:${id}`, before };
  },
  state: (kit, target) => stateString(edits(kit, idOf(target))),
  done: (_kit, c, p) => ({ target: p.target, after: c.body, undo: { id: idOf(p.target) } }),
  undo: (_kit, _t, before, u) => [{ method: 'PATCH', url: teamUrl(String(u['id'])), pattern: '/api/teams/:id', body: before }],
};

/** Pause and resume change only whether a team runs, so their Undo is the other one. */
function runState(kind: 'pause' | 'resume'): UndoRoute {
  return {
    plan(kit, c) {
      if (kind === 'resume') onlyFields(c.body, [], 'a resume');
      const id = c.params['id']!;
      mustTeam(kit, id);
      return { target: `teamrun:${id}`, before: teamPause(kit.db, id) };
    },
    state: (kit, target) => stateString(teamPause(kit.db, idOf(target))),
    done: (kit, _c, p) => ({ target: p.target, after: teamPause(kit.db, idOf(p.target)), undo: { id: idOf(p.target) } }),
    undo(_kit, _t, before, u) {
      const b = before as { status: string; paused_until: number | null; paused_note: string | null };
      const id = String(u['id']);
      if (b.status !== 'paused') return [{ method: 'POST', url: teamUrl(id, '/resume'), pattern: '/api/teams/:id/resume' }];
      // It was paused before: pause it again with the old note, and the old end while that is still ahead.
      const body = { ...(b.paused_note ? { reason: b.paused_note } : {}), until: b.paused_until && b.paused_until > Date.now() ? b.paused_until : null };
      return [{ method: 'POST', url: teamUrl(id, '/pause'), pattern: '/api/teams/:id/pause', body }];
    },
  };
}

// ───── a new PC (only through assistant_onboarding) ─────
const pcState = (db: Db, id: string) => ({
  code: row(db, "SELECT status FROM enrolment_codes WHERE machine_id=? AND expires_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1", id)?.['status'] ?? null,
  paired: row(db, 'SELECT COUNT(*) n FROM connector_pairings WHERE machine_id=?', id)?.['n'] ?? 0,
});
const addPc: UndoRoute = {
  plan: () => ({ target: 'pc:new', before: null }),
  state: (kit, target) => stateString(pcState(kit.db, idOf(target))),
  done(_kit, _c, _p, answer) {
    const x = (answer as { pc: { id: string; name: string } }).pc;
    return { target: `pc:${x.id}`, after: { id: x.id, name: x.name }, undo: { id: x.id } };
  },
  blocked(kit, target) {
    if (pcState(kit.db, idOf(target)).paired) throw new KeyError('invalid_state', 'This PC has paired, so there is no code left to void. Remove the PC in the console if you do not want it.');
  },
  undo: (_kit, _t, _b, u) => [{ method: 'DELETE', url: `/api/pcs/${encodeURIComponent(String(u['id']))}/enrolment`, pattern: '/api/pcs/:id/enrolment' }],
};

// ───── the agent library (docs/agent-library.md): undone through its own service, from the stored state ─────
const libraryOf = (kit: UndoKit): Library => { if (!kit.library) throw new KeyError('unavailable', 'The agent library is not running on this hub.'); return kit.library; };
const itemState = (db: Db, id: string) => {
  const item = row(db, 'SELECT status, version, kind, title, body, name, description, model, category, tags, required_guides, resource, brief_mode FROM library_items WHERE id=?', id);
  if (!item) return null;
  const { resource, ...fields } = item;
  return resource ? { ...fields, kind: 'resource', resource } : fields;
};
/** An assignment or exemption reads as whether it is still in force, and its item's status. */
const libraryPartState = (db: Db, target: string) => {
  const [kind, item, part] = target.split(':');
  if (kind === 'library_item') return itemState(db, item!);
  const table = kind === 'library_assignment' ? 'library_assignments' : 'library_exemptions';
  return { status: itemState(db, item!)?.['status'] ?? null, removed_at: row(db, `SELECT removed_at FROM ${table} WHERE id=? AND item_id=?`, part!, item!)?.['removed_at'] ?? null };
};
const mustItem = (kit: UndoKit, id: string) => { const i = itemState(kit.db, id); if (!i) throw new KeyError('not_found', 'Library item not found.'); return i; };
const libraryRoute = (r: Omit<UndoRoute, 'state'>): UndoRoute => ({ ...r, state: (kit, target) => stateString(libraryPartState(kit.db, target)) });

const createLibraryItem = libraryRoute({
  plan(kit, c) { libraryOf(kit); parse(LIBRARY_BODY.create, c.body); return { target: 'library_item:new', before: null, after: c.body }; },
  done(kit, _c, _p, answer) {
    const id = (answer as { item: { id: string } }).item.id;
    return { target: `library_item:${id}`, after: itemState(kit.db, id), undo: { id } };
  },
  undo: (kit, _t, _b, u) => [{ run: (actor) => void libraryOf(kit).retire(String(u['id']), 'Undone', actor) }],
});
const updateLibraryItem = libraryRoute({
  plan(kit, c) { libraryOf(kit); parse(LIBRARY_BODY.update, c.body); const id = c.params['id']!; return { target: `library_item:${id}`, before: mustItem(kit, id), after: c.body }; },
  done: (kit, _c, p) => ({ target: p.target, after: itemState(kit.db, idOf(p.target)), undo: { id: idOf(p.target) } }),
  undo: (kit, _t, before, u) => {
    const b = before as { kind: string; title: string; body: string; name: string | null; description: string | null; model: string | null; category: string | null; tags: string; required_guides?: string; resource?: string; brief_mode?: BriefMode };
    const sub = b.kind === 'subagent' ? { name: b.name!, description: b.description, model: b.model } : {};
    return [{ run: (actor) => void libraryOf(kit).update(String(u['id']), { title: b.title, body: b.body, ...sub, ...(b.resource ? { resource: JSON.parse(b.resource) } : {}), category: b.category, tags: JSON.parse(b.tags || '[]'), required_guides: JSON.parse(b.required_guides || '[]'), ...(b.brief_mode ? { brief_mode: b.brief_mode } : {}), note: 'Undone' }, actor) }];
  },
});
const retireLibraryItem = libraryRoute({
  plan(kit, c) { libraryOf(kit); const id = c.params['id']!; return { target: `library_item:${id}`, before: mustItem(kit, id) }; },
  done: (kit, _c, p) => ({ target: p.target, after: itemState(kit.db, idOf(p.target)), undo: { id: idOf(p.target) } }),
  undo: (kit, _t, _b, u) => [{ run: (actor) => void libraryOf(kit).restore(String(u['id']), actor) }],
});
const assignLibraryItem = libraryRoute({
  plan(kit, c) { libraryOf(kit); const id = c.params['id']!; mustItem(kit, id); return { target: `library_assignment:${id}:new`, before: null, after: c.body }; },
  done(kit, c, _p, answer) {
    const id = c.params['id']!, a = (answer as { assignment: { id: string } }).assignment;
    const target = `library_assignment:${id}:${a.id}`;
    return { target, after: libraryPartState(kit.db, target), undo: { id, assignment: a.id } };
  },
  undo: (kit, _t, _b, u) => [{ run: (actor) => void libraryOf(kit).unassign(String(u['id']), String(u['assignment']), actor) }],
});
const exemptLibraryItem = libraryRoute({
  plan(kit, c) { libraryOf(kit); parse(LIBRARY_BODY.exempt, c.body); const id = c.params['id']!; mustItem(kit, id); return { target: `library_exemption:${id}:new`, before: null, after: c.body }; },
  done(kit, c, _p, answer) {
    const id = c.params['id']!, x = (answer as { exemption: { id: string } }).exemption;
    const target = `library_exemption:${id}:${x.id}`;
    return { target, after: libraryPartState(kit.db, target), undo: { id, exemption: x.id } };
  },
  undo: (kit, _t, _b, u) => [{ run: (actor) => void libraryOf(kit).unexempt(String(u['id']), String(u['exemption']), actor) }],
});

export const UNDO_ROUTES: Readonly<Record<string, UndoRoute>> = {
  'POST /api/library': createLibraryItem,
  'PATCH /api/library/:id': updateLibraryItem,
  'POST /api/library/:id/retire': retireLibraryItem,
  'POST /api/library/:id/assignments': assignLibraryItem,
  'POST /api/library/:id/exemptions': exemptLibraryItem,
  'POST /api/directives': createDirective,
  'PATCH /api/directives/:id': updateDirective,
  'POST /api/directives/:id/retire': retireDirective,
  'POST /api/directives/:id/exemptions': exemptDirective,
  'DELETE /api/directives/:id/exemptions/:exemptionId': unexemptDirective,
  'POST /api/projects': createProject,
  'PATCH /api/projects/:id': editProject,
  'POST /api/teams': createTeam,
  'PATCH /api/teams/:id': editTeam,
  'POST /api/teams/:id/pause': runState('pause'),
  'POST /api/teams/:id/resume': runState('resume'),
  'POST /api/pcs/add': addPc,
};

/** The audit's target of a change's target, to name who changed it since. */
export function auditTarget(target: string): { kind: string; id: string } {
  const [kind, id] = target.split(':');
  return { kind: kind === 'exemption' ? 'directive' : kind === 'library_assignment' || kind === 'library_exemption' ? 'library_item' : kind === 'newteam' || kind === 'teamrun' ? 'team' : kind!, id: id! };
}
