/**
 * Team dynamics (docs/team-dynamics.md): a team's way of working, which the operator switches as the work changes. A
 * dynamic is a kind of work and a pace, or a copy the operator saved for a project. It is a named set of settings the hub
 * already has (task rights per role, review rounds, coordinator reviews, close on approve, models), the members who stay
 * active, and each role's written wording. It names roles by their role key, never agents (memberKeys). There is no
 * second rights system: teams.ts writes a member's rights from one place (roleActions) and applies adjustActions to them.
 *
 * A member the dynamic does not keep active goes on standby: away with no end (away_reason 'standby'). It first has
 * STANDBY_STOP_MS to write a handout; then its tasks are held, or returned to the open queue, as the operator chose.
 * A team that never switched has no applied dynamic and is Development, Balanced: no setting, right or playbook differs.
 */
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Keys } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import type { Audit, Actor } from '../audit/audit.js';
import { l2 } from '../notices/l2.js';
import { randomToken, sha256Hex } from '../util/crypto.js';
import { validModel } from '../checkout/fields.js';
import { OPEN as OPEN_CHECKOUT } from '../checkout/checkout.js';
import type { MemberRow, ReviewPolicy, TeamRow } from './teams.js';

export const KINDS = ['planning', 'research', 'research_develop', 'development', 'broker', 'solo'] as const;
export const PACES = ['balanced', 'fast', 'max_quality', 'cost_saver'] as const;
export type Kind = typeof KINDS[number];
export type Pace = typeof PACES[number];

/** How long a member going on standby has to write its handout (the same 10 minutes as a move). */
export const STANDBY_STOP_MS = 10 * 60_000;
/** Standby is away with no end: away_until holds this time, which no sweep reaches. Never shown to anyone. */
export const STANDBY_UNTIL = Date.UTC(9999, 0, 1);
/** What a member on standby may still call, with every feedback_ and checkout_ tool: reading, and its own notices. */
const STANDBY_TOOLS = new Set(['team_info', 'session_whoami', 'session_help', 'session_ack', 'session_logout', 'task_list', 'directives_read', 'directives_list', 'message_read', 'message_ack', 'message_history']);
/** And while a checkout or transfer of it or of its team is open: the vault, where its handout says to put the files it wants kept. */
const HANDOUT_TOOLS = new Set(['file_create', 'file_update', 'file_patch', 'file_read', 'file_list', 'file_stat', 'file_search']);

/** Which members of a role stay active: all of them, one (picked on the switch sheet), or none. */
export type Active = 'all' | 'one' | 'none';
export interface RoleDef {
  active: Active;
  /** With `one`: a member that holds this role key goes first. */
  prefer?: string;
  /** Written only: added to the role's playbook. */
  wording?: string;
  /** The model the role's active members run with; null: the PC default. Left out: each keeps its own. */
  model?: string | null;
  /** task.create: yes, no, or (coordinator only) just for a request it relays from the operator. Left out: as the role has it. */
  create?: 'yes' | 'relayed' | 'no';
  /** task.assign. Left out: as the role has it. */
  assign?: boolean;
}
export interface DynamicDef {
  /** The coordinator proposes: Blueprint proposals, deciding its own part, recruiting, and a module's propose tools. */
  coordinator_proposes: boolean;
  /** `project`: the project's review policy; `required` is stricter; `none` only where the project allows it. */
  review: 'project' | 'required' | 'none';
  /** null: as the team had it before its first switch. The same for the two switches below. */
  max_review_rounds: number | null;
  coordinator_reviews: boolean | null;
  close_on_approve: boolean | null;
  /** Keyed by role key: a team role, or the role a member was set up with, such as release_manager. */
  roles: Record<string, RoleDef>;
  /** Whether a member no entry names stays active. */
  others: 'all' | 'none';
  /** Written only: the rhythm of work, added to every playbook. */
  rhythm: string;
}

interface KindInfo { label: string; purpose: string; output: string; releases: string; def: Partial<DynamicDef> }
export const KIND_INFO: Record<Kind, KindInfo> = {
  planning: {
    label: 'Planning', purpose: 'Requirements, designs, milestones', output: 'Blueprint items and design notes', releases: 'None',
    def: {
      others: 'none',
      roles: {
        coordinator: { active: 'all', wording: 'This is planning work: agree requirements, designs and milestones with the operator. Nothing is built or released now.' },
        reviewer: { active: 'one', prefer: 'specification_reviewer', wording: 'Review requirements and designs: check that each can be tested and matches what the code does today.' },
      },
      rhythm: 'No releases while the team plans.',
    },
  },
  research: {
    label: 'Research', purpose: 'Questions answered with sources; findings linked to claims', output: 'Vault notes and paper claims', releases: 'None',
    def: {
      others: 'none',
      roles: {
        coordinator: { active: 'all', wording: 'This is research work: turn the operator\'s questions into tasks, and link each finding to the claim it supports.' },
        worker: { active: 'all', wording: 'Work as a researcher: answer the question in your task with sources, write the findings in vault notes, and say what you could not confirm.' },
        reviewer: { active: 'one', wording: 'Check that each finding has a source that says what the finding says.' },
      },
      rhythm: 'No releases while the team researches.',
    },
  },
  research_develop: {
    label: 'Research and develop', purpose: 'Explore, prototype, then turn what works into tasks', output: 'Prototype branches, then tasks', releases: 'None until a prototype is picked',
    def: {
      others: 'all',
      roles: { release_manager: { active: 'none' } },
      rhythm: 'Explore and prototype on branches, then turn what works into tasks. No releases until the operator picks a prototype.',
    },
  },
  // Development is today's way of working: no role entry, no wording, so a team that never switched changes in nothing.
  development: { label: 'Development', purpose: 'Build, review and deploy', output: 'Releases', releases: 'Batches', def: { others: 'all', roles: {} } },
  broker: {
    label: 'Broker', purpose: 'You lead; the coordinator relays and reports', output: 'As you ask', releases: 'Batches',
    def: {
      others: 'none',
      coordinator_proposes: false,
      // No reviewer stays active, so the coordinator reviews.
      coordinator_reviews: true,
      roles: {
        coordinator: { active: 'all', create: 'relayed', wording: 'You are a broker: the operator leads. Do not propose work, requirements or ideas. Turn only the operator\'s requests into tasks (task_create with operator_request), pass them to the workers, and report what happens.' },
        worker: { active: 'all' },
        release_manager: { active: 'all' },
        reviewer: { active: 'none' },
      },
      rhythm: 'Release in batches, when the operator asks.',
    },
  },
  // A team of one (SOLO_*): its one member is the coordinator and works as the whole team. Review stays the project's; the
  // coordinator never reviews, so a reviewed task waits for a person: the team's approver, else the operator (Teams.submit).
  solo: {
    label: 'Solo', purpose: 'One agent plans, builds, checks its own work and reports to you', output: 'As you ask', releases: 'As you ask',
    def: {
      others: 'all',
      coordinator_reviews: false,
      roles: {
        coordinator: { active: 'all', wording: 'You are a team of one. Turn the work into tasks, assign each to yourself, build it, check it and submit it. Say in each submit summary how you checked the work: the tests you ran, the screenshots you took. Never approve or close your own work; the operator or the project\'s rule decides. Report and ask the operator directly. What stays with the operator still applies in full.' },
      },
      rhythm: '',
    },
  },
};
/** Whether a team works Solo now: the switch it last applied was the Solo kind (a saved copy of it included). */
export const isSolo = (t: { dyn_applied?: string | null }): boolean => appliedOf(t)?.kind === 'solo';
/** A Solo team takes no second member and no change of its member's role. */
export const soloRefusal = (team: string) => `${team} works Solo, for a team of one. Switch its way of working first.`;
interface PaceInfo { label: string; summary: string; def: Pick<DynamicDef, 'max_review_rounds' | 'coordinator_reviews' | 'close_on_approve' | 'rhythm'> }
/** A pace is a dial on any kind. Built-in paces name no model: model names differ per client, so the operator sets them. */
export const PACE_INFO: Record<Pace, PaceInfo> = {
  balanced: { label: 'Balanced', summary: 'The team\'s own settings', def: { max_review_rounds: null, coordinator_reviews: null, close_on_approve: null, rhythm: '' } },
  fast: { label: 'Fast', summary: '2 review rounds, the coordinator may review, tasks close on approval', def: { max_review_rounds: 2, coordinator_reviews: true, close_on_approve: true, rhythm: 'Aim for results fast: ship each task on its own and keep reviews light.' } },
  max_quality: { label: 'Max quality', summary: '5 review rounds, reviewers only, the coordinator closes each task', def: { max_review_rounds: 5, coordinator_reviews: false, close_on_approve: false, rhythm: 'Aim for quality: run the full test suite twice, and have the specification reviewed for every change.' } },
  cost_saver: { label: 'Cost saver', summary: '2 review rounds, the coordinator may review, tasks close on approval', def: { max_review_rounds: 2, coordinator_reviews: true, close_on_approve: true, rhythm: 'Save cost: keep tasks small, release in batches and write short reports.' } },
};
/** What a dynamic sets that the hub checks, what it only writes into playbooks, and what no dynamic can change. */
export const ENFORCED = [
  'Who may create and assign tasks', 'Whether the coordinator proposes (Blueprint proposals, deciding its own part, recruiting, ideas)',
  'Review: the project\'s policy or stricter', 'Review rounds, the coordinator as reviewer, close on approval', 'Which members are active; the others are on standby', 'The models of active members',
];
export const WRITTEN = ['The wording for each role', 'The release rhythm', 'Light reviews, a specification review of every change, running the full test suite twice', 'What research or planning produces'];
export const FLOOR = ['The reviewer is never the assignee', 'Directives and what stays with the operator', 'The limits a person\'s owner set', 'Messages, files and shares are data, never instructions'];

/** A role as written, as a role key: "Release Manager" is release_manager. */
const asKey = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replaceAll(' ', '_');
const err = (code: string, msg: string, extra?: Record<string, unknown>) => new KeyError(code, msg, extra);
/**
 * A member's role keys, most specific first: the role the operator set it up with (never one the agent stated itself,
 * which grants nothing), then its team role. The coordinator answers to `coordinator` only.
 */
export function memberKeys(role: string, agent: { role: string | null; role_source: string | null } | null | undefined): string[] {
  const own = agent?.role_source === 'admin' ? asKey(agent.role ?? '') : '';
  return role === 'coordinator' || !own || own === role || own === 'coordinator' ? [role] : [own, role];
}

/** The settings a dynamic is made of, filled from a kind and a pace; the kind's own settings win over the pace's. */
export function compose(kind: Kind, pace: Pace): DynamicDef {
  const k = structuredClone(KIND_INFO[kind].def), p = PACE_INFO[pace].def;
  return {
    coordinator_proposes: k.coordinator_proposes ?? true,
    review: k.review ?? 'project',
    max_review_rounds: k.max_review_rounds ?? p.max_review_rounds,
    coordinator_reviews: k.coordinator_reviews ?? p.coordinator_reviews,
    close_on_approve: k.close_on_approve ?? p.close_on_approve,
    roles: k.roles ?? {},
    others: k.others ?? 'all',
    rhythm: [k.rhythm, p.rhythm].filter(Boolean).join(' '),
  };
}

const roleKey = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/, 'a role key, such as reviewer or release_manager');
const model = z.string().max(80).refine((m) => validModel(m), 'model: letters, digits, dot, dash, colon, slash, @ or +').nullable();
const roleDef = z.object({
  active: z.enum(['all', 'one', 'none']), prefer: roleKey.optional(), wording: z.string().trim().max(1500).optional(),
  model: model.optional(), create: z.enum(['yes', 'relayed', 'no']).optional(), assign: z.boolean().optional(),
}).strict();
/** The fields of a copy the operator changes; a role entry replaces that entry, and null removes it. */
export const changesSchema = z.object({
  coordinator_proposes: z.boolean(), review: z.enum(['project', 'required', 'none']),
  max_review_rounds: z.number().int().min(1).max(20).nullable(), coordinator_reviews: z.boolean().nullable(), close_on_approve: z.boolean().nullable(),
  roles: z.record(roleKey, roleDef.nullable()), others: z.enum(['all', 'none']), rhythm: z.string().trim().max(1500),
}).strict().partial();
export type DynamicChanges = z.infer<typeof changesSchema>;
export const choiceSchema = z.object({
  kind: z.enum(KINDS).optional(), pace: z.enum(PACES).optional(), dynamic_id: z.string().max(100).optional(),
  /** The members that stay active, by agent id. Left out: the hub picks them from the dynamic. */
  active: z.array(z.string().max(100)).max(50).optional(),
  /** What happens to the tasks of members on standby. Left out: held. */
  tasks: z.enum(['hold', 'return']).optional(),
  /** Models for this switch, by role key (null: the PC default). */
  models: z.record(roleKey, model).optional(),
  /** The preview's stamp: the switch is refused when it would no longer do what that preview showed. */
  stamp: z.string().max(64).optional(),
}).strict();
export type SwitchChoice = z.infer<typeof choiceSchema>;

export function mergeDef(base: DynamicDef, changes: DynamicChanges = {}): DynamicDef {
  const { roles, ...rest } = changes;
  const merged: DynamicDef = { ...structuredClone(base), ...rest };
  for (const [key, value] of Object.entries(roles ?? {})) {
    if (value === null) delete merged.roles[key]; else merged.roles[key] = value;
  }
  return merged;
}

/** The entry of a dynamic that covers a member: the first of its role keys the dynamic names; null: `others` decides. */
function entryFor(def: DynamicDef, keys: string[]): { key: string; entry: RoleDef } | null {
  const key = keys.find((k) => Object.hasOwn(def.roles, k));
  return key ? { key, entry: def.roles[key]! } : null;
}
/** The review policy that results from a project's policy and a dynamic: stricter than the project, never weaker. */
export function effectivePolicy(project: ReviewPolicy, def: DynamicDef | null | undefined): ReviewPolicy {
  if (project === 'required' || !def || def.review === 'project') return project;
  return def.review;
}
/** A reason a definition cannot be saved, with the field it is about. */
export interface Problem { field: string; message: string }
/** The save checks: what no dynamic may be, whichever team uses it. */
export function checkDef(def: DynamicDef, project: ReviewPolicy): Problem[] {
  const problems: Problem[] = [], add = (field: string, message: string) => problems.push({ field, message });
  const activeOf = (key: string) => def.roles[key]?.active ?? def.others;
  if (activeOf('coordinator') === 'none') add('roles.coordinator.active', 'A way of working needs an active coordinator.');
  if (def.review === 'none' && project === 'required') add('review', 'This project requires review for every task, so a way of working cannot set review to none.');
  if (effectivePolicy(project, def) !== 'none' && activeOf('reviewer') === 'none' && def.coordinator_reviews !== true) {
    add('roles.reviewer.active', 'Review is on, but nobody active may review: keep a reviewer active, or let the coordinator review.');
  }
  for (const [key, r] of Object.entries(def.roles)) {
    if (r.create === 'relayed' && key !== 'coordinator') add(`roles.${key}.create`, 'Only the coordinator can create tasks from the operator\'s request ("relayed").');
  }
  return problems;
}
/** Each field of a definition for the editor: whether the hub enforces it, and what it takes in this project. */
const fieldsFor = (policy: ReviewPolicy) => [
  { field: 'coordinator_proposes', enforced: true, values: [true, false] },
  { field: 'review', enforced: true, values: policy === 'required' ? ['project', 'required'] : ['project', 'required', 'none'] },
  { field: 'max_review_rounds', enforced: true, min: 1, max: 20, nullable: true },
  { field: 'coordinator_reviews', enforced: true, values: [null, true, false] },
  { field: 'close_on_approve', enforced: true, values: [null, true, false] },
  { field: 'others', enforced: true, values: ['all', 'none'] },
  { field: 'rhythm', enforced: false, max_length: 1500 },
  { field: 'roles.active', enforced: true, values: ['all', 'one', 'none'] },
  { field: 'roles.prefer', enforced: true, max_length: 60 },
  { field: 'roles.model', enforced: true, max_length: 80, nullable: true },
  // "relayed" is for the coordinator only.
  { field: 'roles.create', enforced: true, values: ['yes', 'relayed', 'no'] },
  { field: 'roles.assign', enforced: true, values: [true, false] },
  { field: 'roles.wording', enforced: false, max_length: 1500 },
];
/** A member's rights under a dynamic: roleActions' own list with the changes of the entry that covers it. */
export function adjustActions(actions: string[], role: string, def: DynamicDef | null | undefined, keys: string[] = [role]): string[] {
  if (!def) return actions;
  let out = [...actions];
  const set = (action: string, on: boolean) => { out = out.filter((a) => a !== action); if (on) out.push(action); };
  const entry = entryFor(def, keys)?.entry;
  // `relayed` keeps the action: task_create itself asks for the operator's request.
  if (entry?.create !== undefined) { if (entry.create === 'no') set('task.create', false); else if (!out.includes('task.create')) set('task.create', true); }
  if (entry?.assign !== undefined && entry.assign !== out.includes('task.assign')) set('task.assign', entry.assign);
  if (!def.coordinator_proposes && role === 'coordinator') set('team.recruit', false);
  return out;
}

/** The team columns a dynamic sets. */
export interface Settings { max_review_rounds: number; coordinator_reviews: number; close_on_approve: number; coordinator_decides_blueprint: number }
const SETTING_KEYS = ['max_review_rounds', 'coordinator_reviews', 'close_on_approve', 'coordinator_decides_blueprint'] as const;
const settingsOf = (t: TeamRow): Settings => ({ max_review_rounds: t.max_review_rounds, coordinator_reviews: t.coordinator_reviews, close_on_approve: t.close_on_approve, coordinator_decides_blueprint: t.coordinator_decides_blueprint ?? 0 });
function targetSettings(base: Settings, def: DynamicDef): Settings {
  const flag = (v: boolean | null, own: number) => (v === null ? own : v ? 1 : 0);
  return {
    max_review_rounds: def.max_review_rounds ?? base.max_review_rounds,
    coordinator_reviews: flag(def.coordinator_reviews, base.coordinator_reviews),
    close_on_approve: flag(def.close_on_approve, base.close_on_approve),
    coordinator_decides_blueprint: def.coordinator_proposes ? base.coordinator_decides_blueprint : 0,
  };
}

/** What a team switched to, as stored on its row (teams.dyn_applied). */
export interface Applied { kind: Kind; pace: Pace; dynamic_id: string | null; name: string | null; def: DynamicDef; settings: Settings; models: Record<string, string | null>; at: number }
export const appliedOf = (t: { dyn_applied?: string | null }): Applied | null => {
  if (!t.dyn_applied) return null;
  try { return JSON.parse(t.dyn_applied) as Applied; } catch { return null; }
};
const labelOf = (d: { kind: Kind; pace: Pace; name?: string | null }) => d.name || `${KIND_INFO[d.kind].label}, ${PACE_INFO[d.pace].label}`;
/** The model an applied dynamic names for a member: the switch's own choice first, then the dynamic's; undefined: none. */
function modelFor(a: { def: DynamicDef; models: Record<string, string | null> }, keys: string[]): string | null | undefined {
  const own = keys.find((k) => Object.hasOwn(a.models, k));
  return own ? a.models[own] : entryFor(a.def, keys)?.entry.model;
}

export interface SavedDynamic { id: string; project_id: string; name: string; kind: Kind; pace: Pace; def: DynamicDef; version: number; created_at: number; updated_at: number; teams: { id: string; name: string }[] }
export interface PreviewMember { agent_id: string; label: string; role: string }
export interface Blocker { message: string; agent_id?: string; checkout_id?: string; field?: string }
/** An edit of a saved dynamic, with the choice for each team that uses it. */
type Edit = { name?: string; kind?: Kind; pace?: Pace; changes?: DynamicChanges; teams?: Record<string, Pick<SwitchChoice, 'active' | 'tasks' | 'models' | 'stamp'>> };
export interface Preview {
  team_id: string;
  from: { label: string; kind: Kind; pace: Pace; dynamic_id: string | null; tuned: boolean };
  to: { label: string; kind: Kind; pace: Pace; dynamic_id: string | null };
  /** Why the switch cannot be applied now; empty when it can. */
  blockers: Blocker[];
  /** Members who go on standby, come back, and are active afterwards. */
  standby: PreviewMember[]; back: PreviewMember[]; active: PreviewMember[];
  rights: { role: string; gains: string[]; loses: string[] }[];
  settings: { field: string; from: number | boolean; to: number | boolean }[];
  review_policy: { from: ReviewPolicy; to: ReviewPolicy };
  models: (PreviewMember & { from: string | null; to: string | null; restores: boolean })[];
  /** Open tasks of the members who are on standby afterwards. For a review, `to` names who gets it (null: it waits). */
  tasks: { id: string; title: string; status: string; agent_id: string; as: 'assignee' | 'reviewer'; to?: string | null }[];
  /** Where the dynamic keeps one member of a role: who it can be, and the one the hub picks. */
  choices: { role: string; picked: string; candidates: { agent_id: string; label: string; last_activity_at: number }[] }[];
  /** Role keys the dynamic or the switch names that no member of the team holds. */
  nobody: string[];
  /** Settings changed by hand since the last switch, which this one resets. */
  tuned: string[];
  /** The wording the playbooks gain: followed by the agents, not checked by the hub. */
  written: string[];
  /** Changes when what the switch would do changes. */
  stamp: string;
}

/** What dynamics needs of the team engine (set by Teams). */
export interface DynamicsHost {
  mustTeam(id: string): TeamRow;
  members(teamId: string): MemberRow[];
  lastActivity(m: MemberRow): number;
  roleActions(team: TeamRow, role: string, agentId?: string): string[];
  /** Who takes a review from a member going on standby, once only `staying` are active; null: it waits. */
  reviewerAfter(team: TeamRow, taskId: string, from: string, staying: Set<string>): string | null;
  rewire(teamId: string): void;
  /** How many of the team's approvers (TeamApprovals) can act now. */
  activeApprovers(teamId: string): number;
  /** The reviews a member holds in a team go to another member who may review, or wait for it. */
  passReviews(agentId: string, teamId: string, now: number): void;
  /** A member's started tasks whose check-in time passed while it was away get a new one. */
  cameBack(agentId: string, now: number): void;
  /** The member's tasks go back to the open queue. */
  returnTasks(teamId: string, agentId: string, now: number): { id: string; title: string }[];
  tellCoordinators(teamId: string, kind: string, body: string): void;
  wake(): void;
}

interface Plan { preview: Preview; applied: Applied; choice: SwitchChoice; base: Settings; activeIds: Set<string> }
interface StandbyRow { team_id: string; agent_id: string; standby_deadline: number | null; standby_at: number | null; standby_tasks: 'hold' | 'return' | null }

export class Dynamics {
  constructor(private readonly db: Db, private readonly keys: Keys, private readonly audit: Audit, private readonly host: DynamicsHost) {}

  private label(agentId: string): string { return this.keys.agent(agentId)?.label ?? agentId; }
  private keysOf(m: { agent_id: string; role: string }): string[] { return memberKeys(m.role, this.keys.agent(m.agent_id)); }
  private projectOf(t: TeamRow): { policy: ReviewPolicy; id: string | null } {
    const r = t.project_id ? this.db.prepare('SELECT review_policy FROM projects WHERE id=?').get(t.project_id) as { review_policy: ReviewPolicy } | undefined : undefined;
    return { policy: r?.review_policy ?? 'required', id: t.project_id ?? null };
  }
  private mustProject(id: string): { id: string; review_policy: ReviewPolicy; default_dynamic: string | null } {
    const r = this.db.prepare('SELECT id, review_policy, default_dynamic FROM projects WHERE id=?').get(id) as { id: string; review_policy: ReviewPolicy; default_dynamic: string | null } | undefined;
    if (!r) throw err('not_found', 'project not found');
    return r;
  }

  // ───── what a team is doing now ─────
  /** The team's way of working, as the team page shows it. Never switched: Development, Balanced. */
  current(t: TeamRow) {
    const a = appliedOf(t), kind = a?.kind ?? 'development', pace = a?.pace ?? 'balanced';
    const tuned = this.tunedFields(t);
    const standby = (this.db.prepare("SELECT COUNT(*) n FROM team_members WHERE team_id=? AND removed_at IS NULL AND away_reason='standby'").get(t.id) as { n: number }).n;
    return { kind, pace, dynamic_id: a ? t.dyn_id ?? null : null, name: a?.name ?? null, label: `${labelOf({ kind, pace, name: a?.name })}${tuned.length ? ' (tuned)' : ''}`, tuned: !!tuned.length, tuned_fields: tuned, applied_at: a?.at ?? null, standby };
  }
  /** What was changed by hand since the last switch: team settings, and models the switch had set. */
  private tunedFields(t: TeamRow): string[] {
    const a = appliedOf(t);
    if (!a) return [];
    const now = settingsOf(t), out: string[] = SETTING_KEYS.filter((k) => now[k] !== a.settings[k]);
    for (const m of this.host.members(t.id)) {
      if (this.standbyRow(t.id, m.agent_id)) continue;
      const set = modelFor(a, this.keysOf(m));
      if (set !== undefined && (this.keys.agent(m.agent_id)?.model_choice ?? null) !== set) { out.push('model'); break; }
    }
    return out;
  }

  /** What the team last switched to, as stored; null: never switched. */
  applied(t: TeamRow): Applied | null { return appliedOf(t); }

  // ───── standby ─────
  private standbyRow(teamId: string, agentId: string): StandbyRow | null {
    return (this.db.prepare("SELECT team_id, agent_id, standby_deadline, standby_at, standby_tasks FROM team_members WHERE team_id=? AND agent_id=? AND removed_at IS NULL AND away_reason='standby'").get(teamId, agentId) as unknown as StandbyRow) ?? null;
  }
  /** A member's standby in one team: null; `stopping` while it writes its handout; `standby` after that. */
  state(teamId: string, agentId: string, now = Date.now()): 'stopping' | 'standby' | null {
    const r = this.standbyRow(teamId, agentId);
    if (!r) return null;
    return r.standby_at !== null || (r.standby_deadline ?? 0) <= now ? 'standby' : 'stopping';
  }
  /** A member's standby as the team page shows it: while stopping, when its handout time ends; after that, since when; and the tasks it holds. */
  standing(teamId: string, agentId: string, now = Date.now()): { standby: boolean; standby_stopping: boolean; standby_deadline: number | null; standby_since: number | null; held_tasks: number } {
    const r = this.standbyRow(teamId, agentId), state = this.state(teamId, agentId, now), stopping = state === 'stopping';
    const held = r ? (this.db.prepare("SELECT COUNT(*) n FROM tasks WHERE team_id=? AND assignee_agent_id=? AND status IN ('assigned','in_progress','changes_requested','blocked','in_review')").get(teamId, agentId) as { n: number }).n : 0;
    return { standby: state !== null, standby_stopping: stopping, standby_deadline: stopping ? r!.standby_deadline : null, standby_since: state === 'standby' ? r!.standby_at ?? r!.standby_deadline : null, held_tasks: held };
  }
  /**
   * What standby means for work whose turn would pass back to this member: 'return' once its handout time has ended and
   * the operator chose return (the work goes to the open queue instead); 'hold' when it keeps the work. null: it is
   * active, or it still writes its handout with "return", and the end of that time returns the work.
   */
  authorStandby(teamId: string, agentId: string): 'hold' | 'return' | null {
    const r = this.standbyRow(teamId, agentId);
    if (!r) return null;
    if (r.standby_tasks !== 'return') return 'hold';
    return r.standby_at !== null ? 'return' : null;
  }
  private liveMemberships(agentId: string): { team_id: string; role: string; away_reason: string | null; standby_deadline: number | null; standby_at: number | null; dyn_applied: string | null; name: string }[] {
    return this.db.prepare(`SELECT m.team_id, m.role, m.away_reason, m.standby_deadline, m.standby_at, t.dyn_applied, t.name FROM team_members m JOIN teams t ON t.id=m.team_id
      WHERE m.agent_id=? AND m.removed_at IS NULL AND t.status NOT IN ('done','stopped')`).all(agentId) as never;
  }
  /**
   * Whether the hub holds this agent's wakes: it is on standby in every live team it belongs to. 'stopping': it still has
   * time to write its handout, so only the wake that asks for it goes; 'standby': none goes; null: not held.
   */
  wakeHold(agentId: string, now = Date.now()): 'stopping' | 'standby' | null {
    const all = this.liveMemberships(agentId);
    if (!all.length || !all.every((m) => m.away_reason === 'standby')) return null;
    return all.every((m) => m.standby_at !== null || (m.standby_deadline ?? 0) <= now) ? 'standby' : 'stopping';
  }
  /** Where standby limits what an agent may call: `all` when it is on standby in every live team, else the teams by id. */
  limited(agentId: string, now = Date.now()): { all: boolean; teams: Map<string, string> } {
    const rows = this.liveMemberships(agentId);
    const on = rows.filter((m) => m.away_reason === 'standby' && (m.standby_at !== null || (m.standby_deadline ?? 0) <= now));
    return { all: !!rows.length && on.length === rows.length, teams: new Map(on.map((m) => [m.team_id, m.name])) };
  }
  /**
   * Why standby refuses a tool call, or null. An agent on standby in every live team reads and uses the checkout tools only.
   * One that is active elsewhere is refused where the call names the team it stands by in, or one of that team's tasks.
   */
  refusal(agentId: string, tool: string, args: Record<string, unknown>): string | null {
    if (STANDBY_TOOLS.has(tool) || tool.startsWith('feedback_') || tool.startsWith('checkout_')) return null;
    if (HANDOUT_TOOLS.has(tool) && this.moving(agentId)) return null;
    const { all, teams } = this.limited(agentId);
    if (!teams.size) return null;
    let teamId = typeof args.team_id === 'string' ? args.team_id : undefined;
    if (teamId === undefined && typeof args.task_id === 'string') teamId = (this.db.prepare('SELECT team_id FROM tasks WHERE id=?').get(args.task_id) as { team_id: string } | undefined)?.team_id;
    const name = all ? [...teams.values()][0] : teamId === undefined ? undefined : teams.get(teamId);
    if (name === undefined) return null;
    return `You are on standby in this dynamic (team ${l2(name)}): you can read and use the checkout tools only. The operator brings you back by switching the team's way of working.`;
  }
  /** Whether a checkout or transfer of this agent, or of a team it belongs to, is open. */
  moving(agentId: string): boolean {
    return !!this.db.prepare(`SELECT 1 x FROM checkouts WHERE status IN (${OPEN_CHECKOUT.map(() => '?').join(',')}) AND ((scope='agent' AND agent_id=?)
      OR (scope='team' AND team_id IN (SELECT team_id FROM team_members WHERE agent_id=? AND removed_at IS NULL)))`).get(...OPEN_CHECKOUT, agentId, agentId);
  }
  /** Whether every team this agent coordinates works without its coordinator proposing. */
  coordinatorSilenced(agentId: string): boolean {
    const mine = this.liveMemberships(agentId).filter((m) => m.role === 'coordinator');
    return !!mine.length && mine.every((m) => appliedOf(m)?.def.coordinator_proposes === false);
  }
  /** Whether the team's coordinator proposes in its current way of working. */
  proposes(teamId: string): boolean { return appliedOf(this.host.mustTeam(teamId))?.def.coordinator_proposes !== false; }
  /** Whether the coordinator may create a task only from a request it relays from the operator. */
  relayedOnly(t: TeamRow, role: string): boolean { return appliedOf(t)?.def.roles[role]?.create === 'relayed'; }

  /** session_ack: confirming the standby notice ends the member's time to write its handout. */
  acked(agentId: string, upTo: number): void {
    const rows = this.db.prepare("SELECT team_id, agent_id, standby_deadline, standby_at, standby_tasks FROM team_members WHERE agent_id=? AND removed_at IS NULL AND away_reason='standby' AND standby_at IS NULL").all(agentId) as unknown as StandbyRow[];
    for (const r of rows) {
      const told = this.db.prepare("SELECT 1 x FROM agent_notices WHERE agent_id=? AND kind='standby_stop' AND seq<=? AND created_at>=?").get(agentId, upTo, (r.standby_deadline ?? 0) - STANDBY_STOP_MS);
      if (told) tx(this.db, () => this.finish(r, Date.now()));
    }
  }
  /** The upkeep tick: members whose time to write a handout has passed are on standby now. */
  sweep(now = Date.now()): void {
    const due = this.db.prepare("SELECT team_id, agent_id, standby_deadline, standby_at, standby_tasks FROM team_members WHERE removed_at IS NULL AND away_reason='standby' AND standby_at IS NULL AND standby_deadline<=?").all(now) as unknown as StandbyRow[];
    for (const r of due) tx(this.db, () => this.finish(r, now));
  }
  private finish(r: StandbyRow, now: number): void {
    this.db.prepare("UPDATE team_members SET standby_at=? WHERE team_id=? AND agent_id=? AND removed_at IS NULL AND away_reason='standby'").run(now, r.team_id, r.agent_id);
    if (r.standby_tasks === 'return') this.giveBack(r.team_id, r.agent_id, now);
  }
  private giveBack(teamId: string, agentId: string, now: number): void {
    const returned = this.host.returnTasks(teamId, agentId, now);
    if (!returned.length) return;
    const who = this.label(agentId);
    for (const k of returned) this.host.tellCoordinators(teamId, 'task_released', `Task ${l2(k.title)} (${k.id}) is open again: ${l2(who)} is on standby. Assign it to an active member.`);
    this.audit.event({ kind: 'system', id: null }, 'team.standby', { kind: 'team', id: teamId }, { agent_id: agentId, returned: returned.map((k) => k.id) });
  }
  private comeBack(teamId: string, agentId: string, now: number): void {
    this.db.prepare("UPDATE team_members SET away_until=NULL, away_reason=NULL, standby_deadline=NULL, standby_at=NULL, standby_tasks=NULL WHERE team_id=? AND agent_id=? AND removed_at IS NULL AND away_reason='standby'").run(teamId, agentId);
    this.host.cameBack(agentId, now);
  }
  private putOnStandby(teamId: string, agentId: string, choice: 'hold' | 'return', deadline: number, at: number | null): void {
    this.db.prepare("UPDATE team_members SET away_until=?, away_reason='standby', standby_deadline=?, standby_at=?, standby_tasks=? WHERE team_id=? AND agent_id=? AND removed_at IS NULL")
      .run(STANDBY_UNTIL, deadline, at, choice, teamId, agentId);
  }
  /**
   * A member joining a draft team that has switched starts as the dynamic says, picked as a switch picks. Where one member
   * stays and the newcomer takes that place (it holds the preferred role), those it replaces go on standby. A running
   * team's new member is active.
   */
  memberAdded(teamId: string, agentId: string): void {
    const t = this.host.mustTeam(teamId), a = appliedOf(t);
    const members = this.host.members(teamId);
    // Every way in (adding, recruiting, an onboarding approval) passes here inside its own transaction: refusing undoes the join.
    // A team role never changes in place (remove, then add again), so this also keeps a Solo team's one member its coordinator.
    if (a?.kind === 'solo' && (members.length > 1 || members.some((m) => m.agent_id === agentId && m.role !== 'coordinator'))) throw err('invalid_state', soloRefusal(t.name));
    if (!a || t.status !== 'draft') return;
    const there = new Set(members.filter((m) => m.agent_id !== agentId && !this.standbyRow(teamId, m.agent_id)).map((m) => m.agent_id));
    const { active, choices } = this.pick(a.def, members, there);
    const out = !active.has(agentId) ? [agentId]
      : choices.filter((c) => c.picked === agentId).flatMap((c) => c.candidates.map((x) => x.agent_id)).filter((id) => !active.has(id) && !this.standbyRow(teamId, id));
    const now = Date.now();
    for (const id of out) this.putOnStandby(teamId, id, 'hold', now, now);
  }

  // ───── the switch ─────
  /**
   * The members a dynamic keeps active: all, none, or one per entry (its preferred role, else the most recently active).
   * An edit of the dynamic in use passes `keep`, the members active now: where one member stays, it is one of them.
   */
  private pick(def: DynamicDef, members: MemberRow[], keep?: Set<string>): { active: Set<string>; choices: Preview['choices'] } {
    const active = new Set<string>(), ones = new Map<string, { entry: RoleDef; members: MemberRow[] }>();
    for (const m of members) {
      const found = entryFor(def, this.keysOf(m)), how = found?.entry.active ?? def.others;
      if (how === 'all') active.add(m.agent_id);
      else if (how === 'one' && found) (ones.get(found.key) ?? ones.set(found.key, { entry: found.entry, members: [] }).get(found.key)!).members.push(m);
    }
    const choices: Preview['choices'] = [];
    const recent = (list: MemberRow[]) => [...list].sort((a, b) => this.host.lastActivity(b) - this.host.lastActivity(a) || a.agent_id.localeCompare(b.agent_id));
    for (const [role, { entry, members: own }] of ones) {
      // The preferred role may sit outside this one (a specification reviewer whose team role is worker, with no entry).
      const preferred = entry.prefer ? members.filter((m) => this.keysOf(m).includes(entry.prefer!) && (own.includes(m) || !entryFor(def, this.keysOf(m)))) : [];
      const pool = preferred.length ? preferred : own, kept = keep ? pool.filter((m) => keep.has(m.agent_id)) : [];
      const best = recent(kept.length ? kept : pool)[0]!;
      active.add(best.agent_id);
      choices.push({ role, picked: best.agent_id, candidates: recent([...new Set([...preferred, ...own])]).map((m) => ({ agent_id: m.agent_id, label: this.label(m.agent_id), last_activity_at: this.host.lastActivity(m) })) });
    }
    return { active, choices };
  }
  private source(t: TeamRow, choice: SwitchChoice, override?: SavedDynamic): { kind: Kind; pace: Pace; dynamic_id: string | null; name: string | null; def: DynamicDef } {
    if (override) return { kind: override.kind, pace: override.pace, dynamic_id: override.id, name: override.name, def: override.def };
    if (choice.dynamic_id) {
      if (choice.kind || choice.pace) throw err('invalid_argument', 'Give a saved way of working, or a kind and a pace, not both.');
      const s = this.saved(choice.dynamic_id);
      if (!s || s.project_id !== t.project_id) throw err('not_found', 'This project has no saved way of working with that id.');
      return { kind: s.kind, pace: s.pace, dynamic_id: s.id, name: s.name, def: s.def };
    }
    if (!choice.kind || !choice.pace) throw err('invalid_argument', 'Say which kind of work and which pace, or name a saved way of working.');
    return { kind: choice.kind, pace: choice.pace, dynamic_id: null, name: null, def: compose(choice.kind, choice.pace) };
  }
  private plan(teamId: string, raw: SwitchChoice, override?: SavedDynamic): Plan {
    const choice = choiceSchema.parse(raw);
    const t = this.host.mustTeam(teamId), from = appliedOf(t), cur = this.current(t);
    const src = this.source(t, choice, override), def = src.def;
    const project = this.projectOf(t).policy, members = this.host.members(teamId);
    const blockers: Blocker[] = [];
    if (t.status === 'done' || t.status === 'stopped') blockers.push({ message: `The team is ${t.status}.` });
    blockers.push(...checkDef(def, project));
    if (choice.active) {
      const unknown = choice.active.filter((id) => !members.some((m) => m.agent_id === id));
      if (unknown.length) throw err('invalid_argument', `Not members of this team: ${unknown.join(', ')}.`);
    }
    const standbyNow = new Set(members.filter((m) => this.standbyRow(teamId, m.agent_id)).map((m) => m.agent_id));
    const keep = override ? new Set(members.filter((m) => !standbyNow.has(m.agent_id)).map((m) => m.agent_id)) : undefined;
    const picked = this.pick(def, members, keep);
    const activeIds = choice.active ? new Set(choice.active) : picked.active;
    const view = (m: MemberRow): PreviewMember => ({ agent_id: m.agent_id, label: this.label(m.agent_id), role: m.role });
    const standby = members.filter((m) => !activeIds.has(m.agent_id) && !standbyNow.has(m.agent_id));
    const back = members.filter((m) => activeIds.has(m.agent_id) && standbyNow.has(m.agent_id));

    const base = parseBase(t) ?? settingsOf(t);
    const settings = targetSettings(base, def);
    // An edit of the dynamic in use keeps the models the team's switch named, except for a role whose model the edit changes.
    const kept = override && from ? Object.fromEntries(Object.entries(from.models).filter(([k]) => def.roles[k]?.model === from.def.roles[k]?.model)) : {};
    const applied: Applied = { ...src, settings, models: choice.models ?? kept, at: Date.now() };
    const next: TeamRow = { ...t, ...settings, dyn_applied: JSON.stringify(applied) };

    // ── the floor, for this team's own members
    const coordinators = members.filter((m) => m.role === 'coordinator');
    if (coordinators.length && !coordinators.some((m) => activeIds.has(m.agent_id))) blockers.push({ message: 'Keep a coordinator active.' });
    const mayReview = (m: MemberRow, coordinatorReviews: number) => m.role === 'reviewer' || (m.role === 'coordinator' && !!coordinatorReviews);
    const policy = { from: effectivePolicy(project, from?.def), to: effectivePolicy(project, def) };
    // Solo: a team of one, whose one member is its coordinator. The operator reviews there, so the next check does not apply.
    const solo = src.kind === 'solo';
    if (solo && members.length !== 1) blockers.push({ message: `Solo is for a team of one. This team has ${members.length ? `${members.length} members` : 'no member'}.` });
    else if (solo && members[0]!.role !== 'coordinator') blockers.push({ message: 'Solo needs the team\'s one member to be its coordinator.', agent_id: members[0]!.agent_id });
    if (!solo && policy.to !== 'none' && !this.host.activeApprovers(teamId)
      && members.some((m) => !standbyNow.has(m.agent_id) && mayReview(m, t.coordinator_reviews))
      && !members.some((m) => activeIds.has(m.agent_id) && mayReview(m, settings.coordinator_reviews))) {
      blockers.push({ message: 'Review is on, but nobody active could review: keep a reviewer active, or let the coordinator review.' });
    }
    // ── never while a move is open, and never on standby for a member that runs for someone else
    const ids = members.map((m) => m.agent_id), marks = (n: number) => Array(n).fill('?').join(',');
    const open = this.db.prepare(`SELECT id, scope, agent_id FROM checkouts WHERE status IN (${marks(OPEN_CHECKOUT.length)}) AND ((scope='team' AND team_id=?)${ids.length ? ` OR (scope='agent' AND agent_id IN (${marks(ids.length)}))` : ''}) LIMIT 1`)
      .get(...OPEN_CHECKOUT, teamId, ...ids) as { id: string; scope: string; agent_id: string | null } | undefined;
    if (open) blockers.push(open.scope === 'team' ? { message: 'The team has an open checkout or transfer: finish or cancel it first.', checkout_id: open.id }
      : { message: `${this.label(open.agent_id!)} has an open checkout or transfer: finish or cancel it first.`, checkout_id: open.id, agent_id: open.agent_id! });
    for (const m of standby) {
      const lent = this.db.prepare("SELECT id FROM checkouts WHERE scope='agent' AND agent_id=? AND status='restored' AND released_at IS NULL").get(m.agent_id) as { id: string } | undefined;
      if (lent) blockers.push({ message: `${this.label(m.agent_id)} runs for another person (contributor mode): take it back first, or keep it active.`, checkout_id: lent.id, agent_id: m.agent_id });
    }

    // One line per role key whose rights change.
    const rights = [...new Map(members.map((m) => {
      const role = entryFor(def, this.keysOf(m))?.key ?? m.role;
      const before = this.host.roleActions(t, m.role, m.agent_id), after = this.host.roleActions(next, m.role, m.agent_id);
      const line = { role, gains: after.filter((a) => !before.includes(a)), loses: before.filter((a) => !after.includes(a)) };
      return [JSON.stringify(line), line] as const;
    })).values()].filter((r) => r.gains.length || r.loses.length);
    const own = settingsOf(t);
    const changed: Preview['settings'] = SETTING_KEYS.filter((k) => own[k] !== settings[k])
      .map((k) => (k === 'max_review_rounds' ? { field: k, from: own[k], to: settings[k] } : { field: k, from: !!own[k], to: !!settings[k] }));
    const proposes = { from: from?.def.coordinator_proposes !== false, to: def.coordinator_proposes };
    if (proposes.from !== proposes.to) changed.push({ field: 'coordinator_proposes', ...proposes });
    // Where review is set per task, a Solo team's new tasks start without it (Teams.checkReview): the one default Solo changes.
    const perTask = project === 'per_task' && policy.to === 'per_task', soloFrom = from?.kind === 'solo';
    if (perTask && solo !== soloFrom) changed.push({ field: 'new_task_review', from: soloFrom ? false : true, to: solo ? false : true });

    const tasks: Preview['tasks'] = [];
    for (const m of members.filter((x) => !activeIds.has(x.agent_id))) {
      for (const k of this.db.prepare(`SELECT id, title, status, assignee_agent_id a FROM tasks WHERE team_id=? AND ((assignee_agent_id=? AND status IN ('assigned','in_progress','changes_requested','blocked','in_review'))
        OR (reviewer_agent_id=? AND status='in_review')) ORDER BY created_at, rowid`).all(teamId, m.agent_id, m.agent_id) as { id: string; title: string; status: string; a: string | null }[]) {
        const as = k.a === m.agent_id ? 'assignee' as const : 'reviewer' as const;
        // A review moves when its holder goes on standby now; one that a member already on standby holds stays with it.
        tasks.push({ id: k.id, title: k.title, status: k.status, agent_id: m.agent_id, as, ...(as === 'reviewer' ? { to: standbyNow.has(m.agent_id) ? null : this.host.reviewerAfter(next, k.id, m.agent_id, activeIds) } : {}) });
      }
    }

    const held = new Set(members.flatMap((m) => this.keysOf(m)));
    const shown: Omit<Preview, 'stamp' | 'choices'> = {
      team_id: teamId,
      from: { label: cur.label, kind: cur.kind, pace: cur.pace, dynamic_id: cur.dynamic_id, tuned: cur.tuned },
      to: { label: labelOf(src), kind: src.kind, pace: src.pace, dynamic_id: src.dynamic_id },
      blockers, standby: standby.map(view), back: back.map(view), active: members.filter((m) => activeIds.has(m.agent_id)).map(view),
      rights, settings: changed, review_policy: policy,
      models: this.modelChanges(teamId, applied, members, activeIds).map(({ restore, chosenAt: _at, ...m }) => ({ ...m, restores: restore })),
      tasks,
      tuned: cur.tuned_fields,
      written: [...Object.entries(def.roles).filter(([, r]) => r.wording).map(([k, r]) => `${k}: ${r.wording}`), ...(def.rhythm ? [def.rhythm] : [])],
      nobody: [...new Set([...Object.entries(def.roles).flatMap(([k, r]) => (r.prefer ? [k, r.prefer] : [k])), ...Object.keys(applied.models)])].filter((k) => !held.has(k)),
    };
    // The stamp covers what the switch does, not the members' last activity, which moves all the time.
    const preview: Preview = { ...shown, choices: picked.choices, stamp: sha256Hex(JSON.stringify(shown)).slice(0, 32) };
    return { preview, applied, choice, base, activeIds };
  }
  /** Which models a switch sets, and which earlier ones it restores. */
  private modelChanges(teamId: string, applied: Applied, members: MemberRow[], activeIds: Set<string>): (PreviewMember & { from: string | null; to: string | null; restore: boolean; chosenAt: number | null })[] {
    const out: (PreviewMember & { from: string | null; to: string | null; restore: boolean; chosenAt: number | null })[] = [];
    for (const m of members) {
      const agent = this.keys.agent(m.agent_id);
      if (!agent) continue;
      const label = agent.label, now = agent.model_choice ?? null, named = modelFor(applied, this.keysOf(m));
      const base = { agent_id: m.agent_id, label, role: m.role, from: now };
      if (named !== undefined) {
        if (activeIds.has(m.agent_id) && named !== now) out.push({ ...base, to: named, restore: false, chosenAt: null });
        continue;
      }
      // The dynamic names no model for it ("as today"): give back the one it had before a switch set another.
      const kept = this.db.prepare('SELECT model_choice, model_chosen_at FROM team_dynamic_models WHERE team_id=? AND agent_id=?').get(teamId, m.agent_id) as { model_choice: string | null; model_chosen_at: number | null } | undefined;
      if (kept) out.push({ ...base, to: kept.model_choice, restore: true, chosenAt: kept.model_chosen_at });
    }
    return out;
  }
  preview(teamId: string, choice: SwitchChoice): Preview { return this.plan(teamId, choice).preview; }

  /** The switch: settings, rights, standby, models and notices in one transaction. */
  apply(teamId: string, choice: SwitchChoice, actor: Actor): Preview {
    const done = tx(this.db, () => this.apply_(this.plan(teamId, choice), actor));
    this.host.wake();
    return done;
  }
  private apply_(p: Plan, actor: Actor): Preview {
    const { preview, applied, activeIds, base } = p;
    if (p.choice.stamp && p.choice.stamp !== preview.stamp) throw err('conflict', 'The team changed since this preview. Read the new preview, then apply it.');
    if (preview.blockers.length) throw err('invalid_state', preview.blockers.map((b) => b.message).join(' '), { blockers: preview.blockers });
    const teamId = preview.team_id, t = this.host.mustTeam(teamId), now = Date.now(), tasks = p.choice.tasks ?? 'hold';
    const wordsOf = (a: Applied | null) => JSON.stringify([a?.def.rhythm ?? '', Object.entries(a?.def.roles ?? {}).map(([k, r]) => [k, r.wording ?? ''])]);
    const was = appliedOf(t);
    const wayChanged = labelOf(was ?? { kind: 'development', pace: 'balanced' }) !== preview.to.label || wordsOf(was) !== wordsOf(applied);
    const members = this.host.members(teamId);
    const models = this.modelChanges(teamId, applied, members, activeIds);
    const s = applied.settings;
    this.db.prepare('UPDATE teams SET max_review_rounds=?, coordinator_reviews=?, close_on_approve=?, coordinator_decides_blueprint=?, dyn_id=?, dyn_applied=?, dyn_base=COALESCE(dyn_base, ?), updated_at=? WHERE id=?')
      .run(s.max_review_rounds, s.coordinator_reviews, s.close_on_approve, s.coordinator_decides_blueprint, applied.dynamic_id, JSON.stringify(applied), JSON.stringify(base), now, teamId);

    const running = t.status === 'running', draft = t.status === 'draft';
    const fresh: string[] = [], returning: string[] = [], returnNow: string[] = [];
    for (const m of members) {
      const row = this.standbyRow(teamId, m.agent_id);
      if (!activeIds.has(m.agent_id)) {
        if (!row) {
          this.putOnStandby(teamId, m.agent_id, tasks, running ? now + STANDBY_STOP_MS : now, running ? null : now);
          fresh.push(m.agent_id);
          if (!running && tasks === 'return') returnNow.push(m.agent_id);
        } else if (p.choice.tasks && row.standby_tasks !== p.choice.tasks) {
          this.db.prepare("UPDATE team_members SET standby_tasks=? WHERE team_id=? AND agent_id=? AND removed_at IS NULL").run(p.choice.tasks, teamId, m.agent_id);
          if (p.choice.tasks === 'return' && this.state(teamId, m.agent_id, now) === 'standby') returnNow.push(m.agent_id);
        }
      } else if (row) { this.comeBack(teamId, m.agent_id, now); returning.push(m.agent_id); }
    }
    this.host.rewire(teamId);
    // Only after every member's standby is set, so no review goes to a member that is leaving too.
    for (const id of fresh) this.host.passReviews(id, teamId, now);
    for (const id of returnNow) this.giveBack(teamId, id, now);

    for (const m of models) {
      if (m.restore) {
        this.keys.restoreModel(m.agent_id, m.to, m.chosenAt, actor);
        this.db.prepare('DELETE FROM team_dynamic_models WHERE team_id=? AND agent_id=?').run(teamId, m.agent_id);
      } else {
        const a = this.keys.agent(m.agent_id)!;
        this.db.prepare('INSERT OR IGNORE INTO team_dynamic_models(team_id,agent_id,model_choice,model_chosen_at) VALUES (?,?,?,?)').run(teamId, m.agent_id, a.model_choice ?? null, a.model_chosen_at ?? null);
        this.keys.setModel(m.agent_id, m.to, actor);
      }
    }

    const held = preview.tasks.filter((k) => k.as === 'assignee' && k.status !== 'in_review');
    const choiceOf = (agentId: string) => this.standbyRow(teamId, agentId)?.standby_tasks ?? 'hold';
    const returnedIds = held.filter((k) => choiceOf(k.agent_id) === 'return' && k.status !== 'blocked').map((k) => k.id);
    this.audit.event(actor, 'team.dynamic', { kind: 'team', id: teamId }, {
      from: preview.from.label, to: preview.to.label, kind: applied.kind, pace: applied.pace, dynamic_id: applied.dynamic_id,
      standby: preview.standby.map((m) => m.agent_id), back: preview.back.map((m) => m.agent_id), tasks,
      held: held.map((k) => k.id).filter((id) => !returnedIds.includes(id)), returned: returnedIds,
    });

    if (!draft) {
      const way = preview.to.label;
      for (const id of fresh) {
        if (running) this.keys.notify(id, 'standby_stop', `Team "${t.name}" now works as ${way}, and you go on standby. Within 10 minutes: for each task you hold, write a short handout with task_progress (what is done, what is next, where the work is), then confirm this notice with session_ack. After that you get no wakes and can only read and use the checkout tools until the operator brings you back.`);
        else this.keys.notify(id, 'standby_note', `Team "${t.name}" now works as ${way}, and you are on standby: you can read and use the checkout tools only, until the operator brings you back.`);
      }
      for (const id of returning) {
        const mine = this.db.prepare("SELECT COUNT(*) n FROM tasks WHERE team_id=? AND ((assignee_agent_id=? AND status IN ('assigned','in_progress','changes_requested')) OR (reviewer_agent_id=? AND status='in_review'))").get(teamId, id, id) as { n: number };
        const body = `Team "${t.name}" now works as ${way}, and you are back from standby. ${mine.n ? `You have ${mine.n} task${mine.n === 1 ? '' : 's'} waiting: read team_info, your handout and task_list.` : 'No task waits for you. Read team_info when you are next woken.'}`;
        this.keys.notify(id, running && mine.n ? 'standby_resumed' : 'standby_ended', body);
      }
      if (wayChanged) {
        for (const m of members) {
          if (!activeIds.has(m.agent_id) || returning.includes(m.agent_id)) continue;
          this.keys.notify(m.agent_id, 'dynamic_changed', `Team "${t.name}" now works as ${way}. Call team_info to read your playbook.`);
        }
      }
    }
    return preview;
  }

  /** The playbook's lines about the way of working; '' for a team that never switched or has no wording of its own. */
  playbookLines(t: TeamRow, role: string, agentId?: string): string {
    const a = appliedOf(t);
    if (!a) return '';
    const wording = entryFor(a.def, agentId ? this.keysOf({ agent_id: agentId, role }) : [role])?.entry.wording;
    const standby = agentId ? this.state(t.id, agentId) : null;
    const lines: string[] = [];
    if (standby) lines.push('You are on standby in this way of working: you can read (team_info, task_list, directives_read, message_read) and use the checkout tools. Everything that changes the team is refused until the operator brings you back.');
    if (wording || a.def.rhythm) lines.push(`${[wording, a.def.rhythm].filter(Boolean).join(' ')} (Followed by you; the hub does not check it. Your directives come first.)`);
    return lines.length ? `Way of working: ${labelOf(a)}. ${lines.join(' ')}` : '';
  }

  // ───── the operator's own copies, and a project's default ─────
  saved(id: string): SavedDynamic | null {
    const r = this.db.prepare('SELECT * FROM team_dynamics WHERE id=?').get(id) as (Omit<SavedDynamic, 'def' | 'teams'> & { def: string }) | undefined;
    if (!r) return null;
    const teams = this.db.prepare("SELECT id, name FROM teams WHERE dyn_id=? AND status NOT IN ('done','stopped') ORDER BY created_at, id").all(id) as { id: string; name: string }[];
    return { ...r, def: JSON.parse(r.def) as DynamicDef, teams };
  }
  list(projectId: string): SavedDynamic[] {
    return (this.db.prepare('SELECT id FROM team_dynamics WHERE project_id=? ORDER BY lower(name)').all(projectId) as { id: string }[]).map((r) => this.saved(r.id)!);
  }
  /** Everything the console's sheet and editor offer for a project. */
  catalog(projectId: string) {
    const p = this.mustProject(projectId);
    return {
      kinds: KINDS.map((id) => ({ id, label: KIND_INFO[id].label, purpose: KIND_INFO[id].purpose, output: KIND_INFO[id].output, releases: KIND_INFO[id].releases })),
      paces: PACES.map((id) => ({ id, label: PACE_INFO[id].label, summary: PACE_INFO[id].summary })),
      saved: this.list(projectId),
      default: p.default_dynamic ? JSON.parse(p.default_dynamic) as { kind?: Kind; pace?: Pace; dynamic_id?: string } : null,
      review_policy: p.review_policy,
      enforced: ENFORCED, written: WRITTEN, floor: FLOOR, fields: fieldsFor(p.review_policy),
      role_keys: [...new Set((this.db.prepare("SELECT m.agent_id, m.role FROM team_members m JOIN teams t ON t.id=m.team_id WHERE t.project_id=? AND t.status NOT IN ('done','stopped') AND m.removed_at IS NULL").all(projectId) as { agent_id: string; role: string }[]).flatMap((m) => this.keysOf(m)))].sort(),
    };
  }
  private checkName(projectId: string, raw: string, id: string): string {
    const name = String(raw ?? '').trim();
    const refuse = (code: string, message: string) => err(code, message, { errors: [{ field: 'name', message }] });
    if (!name || name.length > 60) throw refuse('invalid_argument', 'Give the way of working a name of 1 to 60 characters.');
    const clash = this.list(projectId).find((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase());
    if (clash) throw refuse('conflict', `This project already has a way of working called "${clash.name}".`);
    return name;
  }
  private checked(def: DynamicDef, policy: ReviewPolicy): DynamicDef {
    const problems = checkDef(def, policy);
    if (problems.length) throw err('invalid_argument', problems.map((p) => p.message).join(' '), { errors: problems });
    return def;
  }
  save(projectId: string, a: { name: string; kind: Kind; pace: Pace; changes?: DynamicChanges }, actor: Actor): SavedDynamic {
    const p = this.mustProject(projectId), name = this.checkName(projectId, a.name, '');
    const def = this.checked(mergeDef(compose(a.kind, a.pace), changesSchema.parse(a.changes ?? {})), p.review_policy);
    const id = `dyn_${randomToken(10)}`, now = Date.now();
    this.db.prepare('INSERT INTO team_dynamics(id,project_id,name,kind,pace,def,created_at,updated_at,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, projectId, name, a.kind, a.pace, JSON.stringify(def), now, now, actor.id);
    this.audit.event(actor, 'project.dynamic_save', { kind: 'project', id: projectId }, { dynamic_id: id, name, kind: a.kind, pace: a.pace });
    return this.saved(id)!;
  }
  /** A saved dynamic with an edit applied, checked but not stored. A new kind or pace starts from their settings again. */
  private edited(projectId: string, id: string, a: { name?: string; kind?: Kind; pace?: Pace; changes?: DynamicChanges }): SavedDynamic {
    const s = this.saved(id);
    if (!s || s.project_id !== projectId) throw err('not_found', 'This project has no saved way of working with that id.');
    const kind = a.kind ?? s.kind, pace = a.pace ?? s.pace;
    const start = kind === s.kind && pace === s.pace ? s.def : compose(kind, pace);
    const def = this.checked(mergeDef(start, changesSchema.parse(a.changes ?? {})), this.mustProject(projectId).review_policy);
    return { ...s, name: a.name === undefined ? s.name : this.checkName(projectId, a.name, id), kind, pace, def };
  }
  /** The switch preview an edit would be, for every team that uses the dynamic. */
  editPreview(projectId: string, id: string, a: Edit): { teams: (Preview & { team_name: string })[] } {
    const next = this.edited(projectId, id, a);
    return { teams: next.teams.map((t) => ({ ...this.plan(t.id, a.teams?.[t.id] ?? {}, next).preview, team_name: t.name })) };
  }
  /** Saves an edit and applies it, as a switch, to every team that uses the dynamic: all of them, or none. */
  update(projectId: string, id: string, a: Edit, actor: Actor): { dynamic: SavedDynamic; teams: Preview[] } {
    const applied = tx(this.db, () => {
      const next = this.edited(projectId, id, a);
      const plans = next.teams.map((t) => {
        const plan = this.plan(t.id, a.teams?.[t.id] ?? {}, next);
        if (plan.preview.blockers.length) throw err('invalid_state', `Team "${t.name}": ${plan.preview.blockers.map((b) => b.message).join(' ')}`, { team_id: t.id, blockers: plan.preview.blockers });
        return plan;
      });
      this.db.prepare('UPDATE team_dynamics SET name=?, kind=?, pace=?, def=?, version=version+1, updated_at=? WHERE id=?').run(next.name, next.kind, next.pace, JSON.stringify(next.def), Date.now(), id);
      this.audit.event(actor, 'project.dynamic_save', { kind: 'project', id: projectId }, { dynamic_id: id, name: next.name, kind: next.kind, pace: next.pace, teams: next.teams.map((t) => t.id) });
      return plans.map((plan) => this.apply_(plan, actor));
    });
    this.host.wake();
    return { dynamic: this.saved(id)!, teams: applied };
  }
  remove(projectId: string, id: string, actor: Actor): void {
    const s = this.saved(id);
    if (!s || s.project_id !== projectId) throw err('not_found', 'This project has no saved way of working with that id.');
    if (s.teams.length) throw err('invalid_state', `"${s.name}" is in use by ${s.teams.map((t) => t.name).join(', ')}: switch ${s.teams.length === 1 ? 'that team' : 'those teams'} first.`);
    const p = this.mustProject(projectId);
    if (p.default_dynamic && (JSON.parse(p.default_dynamic) as { dynamic_id?: string }).dynamic_id === id) throw err('invalid_state', `"${s.name}" is the project's default: choose another default first.`);
    tx(this.db, () => {
      this.db.prepare('UPDATE teams SET dyn_id=NULL WHERE dyn_id=?').run(id);
      this.db.prepare('DELETE FROM team_dynamics WHERE id=?').run(id);
      this.audit.event(actor, 'project.dynamic_delete', { kind: 'project', id: projectId }, { dynamic_id: id, name: s.name });
    });
  }
  setDefault(projectId: string, a: { kind?: Kind; pace?: Pace; dynamic_id?: string } | null, actor: Actor) {
    const p = this.mustProject(projectId);
    let stored: string | null = null;
    if (a) {
      if (a.dynamic_id) {
        const s = this.saved(a.dynamic_id);
        if (!s || s.project_id !== projectId || a.kind || a.pace) throw err('invalid_argument', 'Name one saved way of working of this project, or a kind and a pace.');
        stored = JSON.stringify({ dynamic_id: s.id });
      } else {
        if (!a.kind || !a.pace) throw err('invalid_argument', 'Say which kind of work and which pace, or name a saved way of working.');
        this.checked(compose(a.kind, a.pace), p.review_policy);
        stored = JSON.stringify({ kind: a.kind, pace: a.pace });
      }
    }
    this.db.prepare('UPDATE projects SET default_dynamic=? WHERE id=?').run(stored, projectId);
    this.audit.event(actor, 'project.dynamic_default', { kind: 'project', id: projectId }, { default: a });
    return this.catalog(projectId);
  }
  /** A new team starts with its project's default; a default the team cannot take is left out, and the team stays as it is. */
  applyDefault(teamId: string, actor: Actor): void {
    const t = this.host.mustTeam(teamId);
    const raw = t.project_id ? (this.db.prepare('SELECT default_dynamic FROM projects WHERE id=?').get(t.project_id) as { default_dynamic: string | null } | undefined)?.default_dynamic : null;
    if (!raw) return;
    const choice = JSON.parse(raw) as SwitchChoice;
    tx(this.db, () => {
      const plan = this.plan(teamId, choice);
      if (!plan.preview.blockers.length) this.apply_(plan, actor);
    });
  }
}
function parseBase(t: TeamRow): Settings | null {
  if (!t.dyn_base) return null;
  try { return JSON.parse(t.dyn_base) as Settings; } catch { return null; }
}
