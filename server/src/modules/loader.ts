/**
 * Modules loaded from a folder (docs/architecture.md, "Loading from a folder"): CONCLAVE_MODULES_DIR, read from the hub's
 * environment or service file only. Loading a module runs its code with the hub's full rights, so nothing is loaded unless
 * only the hub's service user (or root) can write it and everything in it, and never from the data folder, the vault or the
 * backup folder. A module that is refused leaves the rest of the hub running, and so does an error in a loaded module's code.
 */
import { AUDIT_CATEGORIES, SECURITY } from '../audit/categories.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { consoleFiles, CORE_CARD_SURFACES, MODULE_API, type ModuleId, type ModuleManifest, type ModuleSource, type RefusedModule } from './registry.js';
import { auditEventNames, type Contributes, type ModuleNeedsRow } from './contributions.js';
import { BASE_TOOLS, DEFAULT_TOOLS, GRANTED_TOOLS } from '../policy/catalogue.js';
import { ROUTE_SCOPES } from '../admin/scopes.js';
import { COMPONENTS } from './people.js';
import { TIER, type AwareRow } from '../admin/needsYou.js';
import { CHECK_IN_FIELDS, CORE_ORDER_KINDS, CONTRIBUTED_CORE_ORDER_KINDS, CORE_SWITCHES, DELIVER_REASONS, MODULE_SWITCH_RE, RESET_RESULT_CODES, TURN_NOTICES } from '../connector/connector.js';
import { CORE_CHANNEL_KINDS } from '../channels/channels.js';
import { DELIVERY_REASONS } from '../teams/turns.js';

/** What the permission check reads of one file or folder (lstat). */
export interface PathStat { uid: number; mode: number; symlink: boolean; dir: boolean }

/** Every notice kind core sends: a folder module may not declare one of them. */
export const CORE_NOTICES: readonly string[] = [...new Set([...TURN_NOTICES,
  'access_decision', 'author_left', 'bp_proposal', 'bp_proposal_action', 'brief_changed', 'challenge_update', 'checkout_ended', 'checkout_leftovers', 'checkout_requested', 'decision_asked', 'decision_needs_info',
  'decision_update', 'directive', 'directive_changed', 'dynamic_changed', 'feedback_assigned', 'feedback_unassigned', 'feedback_update', 'key_rotated', 'knowledge_flag', 'link_added', 'link_removed',
  'logins_ended', 'message', 'module_changed', 'permissions_changed', 'project_changed', 'project_paused', 'recruit_decision', 'replan_requested', 'replan_update', 'request_completion',
  'review_cancelled', 'reviewer_missing', 'role_changed', 'room_invite', 'setup_source', 'share_revoked', 'standby_ended', 'standby_note', 'status_report', 'status_request',
  'submission_updated', 'submission_withdrawn', 'task_architecture', 'task_auto_reassigned', 'task_awaiting_approval', 'task_cancelled', 'task_demoted', 'task_discarded',
  'task_done', 'task_open', 'task_preparation', 'task_overdue', 'task_refs_dropped', 'task_undelivered', 'team_ended', 'team_joined', 'team_left', 'team_paused', 'team_renamed',
  'team_resumed_note', 'team_started', 'unclear_ask', 'item_answered', 'item_asked'])];
/** The prefixes of core's Needs you row ids and the sources core filters by. */
export const CORE_NEEDS_SOURCES: readonly string[] = ['agent', 'attachments', 'backlog', 'blocking', 'checkout', 'claim', 'conflict', 'connector_old', 'connector_version',
  'delivery', 'design', 'directive', 'feedback', 'folders', 'handover', 'key', 'keys', 'leak', 'missed', 'onboarding', 'paired', 'pause', 'paused', 'proposal', 'question', 'refine',
  'request', 'rules', 'runfail', 'setup', 'stalled', 'suggestion', 'task', 'taskq', 'team', 'unclear'];

/**
 * Why this file or folder may not be loaded from, or kept above the modules folder, or null. `user` is the hub's service
 * user; null skips the owner and mode checks (a loopback dev hub's opt-in, devModules) and keeps the link check.
 */
export function unsafe(path: string, s: PathStat, user: number | null): string | null {
  if (s.symlink) return `${path} is a symbolic link.`;
  if (user === null) return null;
  if (s.uid !== user && s.uid !== 0) return `${path} is owned by another user (user id ${s.uid}); only the hub's service user or root may own it.`;
  if (s.mode & 0o022) return `${path} can be written by its group or by everyone (mode ${(s.mode & 0o7777).toString(8)}).`;
  return null;
}

const statOf = (path: string): PathStat => {
  const s = lstatSync(path);
  return { uid: s.uid, mode: s.mode, symlink: s.isSymbolicLink(), dir: s.isDirectory() };
};

const fn = z.custom<(...a: never[]) => unknown>((v) => typeof v === 'function', 'must be a function');
const text = z.string().min(1);
const words = z.array(z.string());
const name = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/, 'must be lower-case letters, digits and _');
const AUDIT_NAME = z.string().regex(/^[a-z][a-z0-9_.]{0,59}$/);
const AUDIT_CAT = z.enum(Object.keys(AUDIT_CATEGORIES) as [keyof typeof AUDIT_CATEGORIES, ...(keyof typeof AUDIT_CATEGORIES)[]]);
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const NEEDS_SOURCE = z.looseObject({
  source: name,
  kinds: z.record(name, z.looseObject({ tier: z.union([z.literal(1), z.literal(2), z.literal(3)]), quick: z.union([text, z.looseObject({ open: text })]), oneAgent: text.optional(), noReach: text.optional() })),
  rows: fn.optional(), aware: fn.optional(),
});
const CONTRIBUTES = z.strictObject({
  roleTools: fn.optional(),
  tools: z.strictObject({ default: z.array(name).optional(), granted: z.array(name).optional(), readOnly: z.array(name).optional() }).optional(),
  adminScopes: z.record(z.string().regex(/^[A-Z]+ \/api\/\S+$/), z.enum(['self', 'admin', 'filtered', 'routed', 'project_part'])).optional(),
  memberRoutes: z.record(z.string().regex(/^[A-Z]+ \/api\/projects\/:project\/\S+$/), z.enum(COMPONENTS)).optional(),
  assistantTags: z.record(z.string().regex(/^[A-Z]+ \/api\/\S+$/), z.enum(['never', 'read', 'read_request', 'undo', 'confirm'])).optional(),
  assistantCardStates: z.record(z.string().regex(/^[A-Z]+ \/api\/\S+$/), z.strictObject({ need: z.boolean(), queries: fn })).optional(),
  assistantThings: z.array(z.strictObject({ kind: name, prefix: z.string().regex(/^\/api\/\S+$/), query: text.optional(), referenced: z.boolean().optional() })).optional(),
  needsYou: NEEDS_SOURCE.optional(),
  needsSources: z.array(NEEDS_SOURCE).optional(),
  listsTools: fn.optional(),
  connectorRoutes: z.array(z.looseObject({ method: z.enum(['GET', 'POST', 'PUT', 'DELETE']), url: z.string().regex(/^\/connector\/v1\/[a-z][a-z0-9-]*(\/[A-Za-z0-9:_.-]+)*$/),
    handler: fn, whenOff: fn.optional(), lockdown: text.optional(), receipt: z.boolean().optional() })).optional(),
  checkIn: z.record(name, fn).optional(),
  channelTargets: z.record(name, z.looseObject({ describe: fn, refusal: fn, commit: fn, maxBytes: z.number().int().positive(), fileMax: z.number().int().positive() })).optional(),
  notices: z.record(name, z.looseObject({ wake: z.boolean().optional(), minConnector: version.optional(), anyConnector: z.boolean().optional(), delivered: fn.optional() })).optional(),
  deliveryReasons: z.array(name).optional(),
  onboardingRequests: z.record(name, fn).optional(),
  orderKinds: z.record(name, z.looseObject({ minConnector: version, fetched: z.looseObject({ ms: z.number().int().positive(), why: text }).optional(), result: fn, onResult: fn })).optional(),
  // A list of event names, or a map from each audit action to its category, or [category, 'security'] (audit/categories.ts).
  auditEvents: z.union([z.array(AUDIT_NAME), z.record(AUDIT_NAME, z.union([AUDIT_CAT, z.tuple([AUDIT_CAT, z.literal(SECURITY)])]))]).optional(),
  taskOrigin: z.looseObject({ event: name, note: fn, link: fn.optional(), view: fn.optional(), notATask: z.looseObject({ prefix: z.string().regex(/^[a-z][a-z0-9]*_$/), message: fn }).optional() }).optional(),
  checkInSwitches: z.strictObject({ fields: z.array(z.string().regex(MODULE_SWITCH_RE, 'must be a switch named <word>_opt_in')).min(1).max(10), report: fn }).optional(),
});
const MANIFEST = z.looseObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be lower-case letters, digits and -'),
  name: text, summary: z.string(), version: text, tables: words, dependsOn: words,
  settings: z.record(z.string(), z.looseObject({ type: z.enum(['bool', 'number', 'string']), label: text })),
  tools: z.array(z.looseObject({ stage: z.enum(['files', 'work', 'extras']), register: fn })),
  routes: z.looseObject({ admin: fn.optional(), hub: fn.optional() }),
  placements: z.strictObject({ sidebar: z.boolean().optional(), projectMenu: z.boolean().optional(), projectOverview: z.boolean().optional(), memberRunLocation: z.boolean().optional(), settings: z.boolean().optional(), memberProject: z.enum(COMPONENTS).optional() }).optional(),
  cardSurfaces: z.strictObject({
    offers: z.array(z.string().regex(/^[a-z][a-z0-9.-]{0,59}$/)).optional(),
    uses: z.array(z.string().regex(/^[a-z][a-z0-9.-]{0,59}$/)).optional(),
  }).optional(),
  console: z.looseObject({ nav: z.array(z.looseObject({ id: text, label: text })), screens: words }),
  instructions: z.array(z.union([z.string(), z.looseObject({ text, roles: words })])),
  migrations: words,
  resetPart: text.optional(),
  resetNames: z.record(name, z.tuple([text, text])).optional(),
  afterReset:fn.optional(),
  taskPanel:fn.optional(),
  machineWork: z.strictObject({ resolve: fn.optional(), rows: fn.optional() }).optional(),
  pcStorage: z.strictObject({ followsRemoval: words.optional(), restrictsConnector: fn.optional(), removalWarning: fn.optional(), clearSoftReferences: fn.optional() }).optional(),
  projectStorage: z.strictObject({ names: z.record(name, z.tuple([text, text])).optional(), beforeDelete: fn.optional() }).optional(),
  legacyMigrations: z.strictObject({ first: text, last: text }).optional(),
  setup: fn.optional(),
  accounts: fn.optional(),
  proposeTools: z.array(name).optional(),
  jobs: z.array(z.looseObject({ id: text, title: text, stage: z.enum(['start', 'upkeep']), run: fn, stop: fn.optional() })),
  inFlight: fn.optional(),
  contributes: CONTRIBUTES.optional(),
});

/** The names already in use, by list: core's own, then each accepted module's. */
class Taken {
  private readonly lists = new Map<string, Set<string>>();
  constructor(builtins: readonly ModuleManifest[]) {
    this.add('tool', [...BASE_TOOLS, ...DEFAULT_TOOLS, ...GRANTED_TOOLS]);
    this.add('route', Object.keys(ROUTE_SCOPES));
    this.add('Needs you source', CORE_NEEDS_SOURCES);
    this.add('Needs you kind', Object.keys(TIER));
    this.add('notice', CORE_NOTICES);
    this.add('delivery reason', [...DELIVERY_REASONS, ...DELIVER_REASONS, ...RESET_RESULT_CODES, 'team_paused']);
    this.add('order kind', CORE_ORDER_KINDS.filter((kind) => !CONTRIBUTED_CORE_ORDER_KINDS.has(kind)));
    this.add('task prefix', ['task_']);
    this.add('card surface', CORE_CARD_SURFACES);
    this.add('check-in field', CHECK_IN_FIELDS);
    this.add('channel target', CORE_CHANNEL_KINDS);
    this.add('check-in switch', CORE_SWITCHES);
    for (const m of builtins) this.take(m);
  }
  private add(list: string, names: Iterable<string>): void {
    const set = this.lists.get(list) ?? new Set<string>();
    for (const n of names) set.add(n);
    this.lists.set(list, set);
  }
  private static entries(m: ModuleManifest): [string, string[]][] {
    const c = m.contributes ?? {};
    const sources = [...(c.needsYou ? [c.needsYou] : []), ...(c.needsSources ?? [])];
    return [['id', [m.id]], ['tool', [...(c.tools?.default ?? []), ...(c.tools?.granted ?? [])]], ['route', Object.keys(c.adminScopes ?? {})],
      ['Needs you source', sources.map((entry) => entry.source)], ['Needs you kind', sources.flatMap((entry) => Object.keys(entry.kinds))], ['notice', Object.keys(c.notices ?? {})],
      ['delivery reason', [...(c.deliveryReasons ?? [])]], ['order kind', Object.keys(c.orderKinds ?? {})], ['onboarding request', Object.keys(c.onboardingRequests ?? {})], ['audit event', auditEventNames(c)],
      ['task prefix', c.taskOrigin?.notATask ? [c.taskOrigin.notATask.prefix] : []], ['card surface', [...(m.cardSurfaces?.offers ?? [])]],
      ['connector route', (c.connectorRoutes ?? []).map((r) => `${r.method} ${r.url}`)], ['check-in field', Object.keys(c.checkIn ?? {})], ['channel target', Object.keys(c.channelTargets ?? {})],
      ['check-in switch', [...(c.checkInSwitches?.fields ?? [])]]];
  }
  /** The first of the module's names that is in use, in words, or null. */
  clash(m: ModuleManifest): string | null {
    for (const [list, names] of Taken.entries(m)) {
      const used = names.find((n) => this.lists.get(list)?.has(n));
      if (used !== undefined) return list === 'id' ? `Another module has the id ${used}.` : `The ${list} ${used} is already in use by the hub or another module.`;
    }
    return null;
  }
  take(m: ModuleManifest): void { for (const [list, names] of Taken.entries(m)) this.add(list, names); }
}

/** Why the hub does not take this export as a module, or null. */
function refusal(m: unknown, files: Set<string>): string | null {
  if (!m || typeof m !== 'object') return 'Its index file has no manifest as its default export.';
  const api = (m as { moduleApi?: unknown }).moduleApi;
  if (api !== MODULE_API) return `It is built for module interface ${typeof api === 'number' || typeof api === 'string' ? api : '(none given)'}; this hub takes ${MODULE_API} (moduleApi).`;
  const r = MANIFEST.safeParse(m);
  if (!r.success) { const i = r.error.issues[0]!; return `Its manifest is incomplete: ${i.path.join('.') || 'the manifest'}: ${i.message}.`; }
  const x = m as ModuleManifest;
  for (const [route, scope] of Object.entries(x.contributes?.adminScopes ?? {})) {
    if (scope === 'self' && /^[A-Z]+ \/api\/projects\//.test(route)) return 'Project routes must declare a project part.';
    if (scope === 'project_part' && !Object.hasOwn(x.contributes?.memberRoutes ?? {}, route)) return 'A member route must declare its project part.';
  }
  const migrations = new Set<number>();
  for (const file of x.migrations) {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(file) || !files.has('migrations/' + file)) return `It declares migrations but ${file} is not an eligible file in migrations/.`;
    const version = Number(file.slice(0, 4));
    if (migrations.has(version)) return `It declares more than one migration with version ${version}.`;
    migrations.add(version);
  }
  // A notice deployed connectors already take (anyConnector: it was core's before it moved into a module) needs no minimum.
  const wakes = Object.entries(x.contributes?.notices ?? {}).find(([, n]) => n.wake && !n.minConnector && !n.anyConnector);
  if (wakes) return `Its notice ${wakes[0]} asks to start a turn (wake), which requires a minimum connector version.`;
  // A module's connector routes live under its own /connector/v1/<id>, so no two modules, and no core route, share one.
  const outside = (x.contributes?.connectorRoutes ?? []).find((r) => r.url !== `/connector/v1/${x.id}` && !r.url.startsWith(`/connector/v1/${x.id}/`));
  if (outside) return `Its connector route ${outside.url} is outside /connector/v1/${x.id}.`;
  // The pc_actions table takes core's order kinds and `reach`; an order of any other kind could not be queued.
  const order = Object.keys(x.contributes?.orderKinds ?? {}).find((k) => k !== 'reach' && !CORE_ORDER_KINDS.includes(k));
  if (order) return `It declares the order kind ${order}, which this hub cannot queue yet.`;
  return null;
}

type Report = (doing: string, error: unknown) => void;
const thenable = (v: unknown): v is PromiseLike<unknown> => !!v && typeof (v as { then?: unknown }).then === 'function';
/** Reports the failure of a promise a module returned: left unhandled, it would end the hub's process. */
const watch = (report: Report, doing: string, p: PromiseLike<unknown>): Promise<void> => Promise.resolve(p).then(() => undefined, (e: unknown) => report(doing, e));

/** Runs a piece of a folder module's code that the hub reads nothing from: an error, thrown or rejected, is reported. */
function safely(report: Report, doing: string, run: () => unknown): any {
  try {
    const out = run();
    return thenable(out) ? watch(report, doing, out) : out;
  } catch (e) { report(doing, e); return undefined; }
}
/** Runs a piece the hub needs an answer from at once: on an error, or a promise instead of the answer, the hub goes on with `fallback`. */
function answer<T>(report: Report, doing: string, fallback: T, run: () => unknown, read: (out: unknown) => T): T {
  try {
    const out = run();
    if (!thenable(out)) return read(out);
    void watch(report, doing, out);
    report(doing, new Error('It returned a promise; the hub needs the answer at once.'));
  } catch (e) { report(doing, e); }
  return fallback;
}
/** Runs a piece of the module's own operation: an error fails that operation, and so does a promise instead of the answer. */
function must<T>(report: Report, doing: string, run: () => T): T {
  const out = run();
  if (!thenable(out)) return out;
  void watch(report, doing, out);
  throw new Error(`${doing} returned a promise; the hub needs the answer at once.`);
}
/** The entries of a list a module returns that have the shape the hub reads; each other entry is left out and reported. */
function entries<S extends z.ZodType>(report: Report, doing: string, shape: S, run: () => unknown): z.output<S>[] {
  return answer<z.output<S>[]>(report, doing, [], run, (out) => {
    if (!Array.isArray(out)) throw new Error('It did not return a list.');
    return out.flatMap((x: unknown) => {
      const r = shape.safeParse(x);
      if (r.success) return [r.data];
      const i = r.error.issues[0]!;
      report(doing, new Error(`An entry was left out: ${i.path.join('.') || 'the entry'}: ${i.message}.`));
      return [];
    });
  });
}
const maybe = z.string().nullable();
const SCOPE = z.object({ project_id: maybe, team_id: maybe });
const OPEN = z.object({ kind: z.string(), id: z.string(), team_id: maybe.optional(), project_id: maybe.optional() });
const ACTION = z.object({ id: z.string(), label: z.string(), path: z.string(), body: z.record(z.string(), z.unknown()).optional(), input: z.boolean().optional(),
  tone: z.enum(['ok', 'bad']).optional(), noteAs: z.string().optional(), confirm: z.string().optional(), done: z.string().optional() });
/** What a folder module's Needs you row, For awareness row and in-flight count may hold; other fields are dropped. */
const NEEDS_ROW = z.object({ id: z.string(), kind: z.string(), source: z.object({ kind: z.string(), id: z.string(), version: z.string() }), scope: SCOPE, scopes: z.array(SCOPE).optional(),
  title: z.string(), reason: z.string(), open: OPEN, actions: z.array(ACTION), at: z.number(), holds: z.boolean().optional(), until: z.number().nullable().optional(),
  offline_since: z.number().nullable().optional(), step: z.string().optional(), next: maybe.optional(), by: maybe.optional(), summary: maybe.optional() });
const AWARE_ROW = z.object({ id: z.string(), kind: z.string(), record: z.string(), episode: z.string(), scope: SCOPE, title: z.string(), reason: z.string(), open: OPEN, at: z.number(),
  until: z.number().nullable().optional() });
const IN_FLIGHT = z.object({ label: z.string(), count: z.number() });
const MACHINE_WORK_ROW = z.object({ source: z.enum(['hold', 'lease']), agent_id: z.string().nullable(), team_id: z.string().nullable(), task_id: z.string().nullable(),
  what: z.string().max(500), started_at: z.number(), reported_at: z.number().nullable(), ends_at: z.number().nullable(), ends: z.enum(['about', 'fixed']), ended_at: z.number().nullable() });

// Fastify sets a route's hook lists only in the step that attaches its hooks, which a failed plugin never runs, and its
// context starts without these two: a request to such a route then throws inside Fastify and stops the hub. With an empty
// default the request reaches the route's handler, which the guard below closes (test/module-loader.test.ts holds this).
const routeContext = createRequire(import.meta.url)('fastify/lib/context.js') as { prototype: { preParsing: null; preValidation: null } };
routeContext.prototype.preParsing = null;
routeContext.prototype.preValidation = null;

/**
 * Mounts a folder module's routes in a plugin of their own: a path that is already taken, or any other error while they
 * mount (also in a plugin the module registers), is reported, the module's routes are refused and the hub starts.
 *
 * Fastify puts a route in its router at once but attaches the hooks (sign-in, CSRF, role rule, module switch) only when
 * the route's plugin has loaded: a plugin that fails leaves the routes it had added with none of them. So each route is
 * closed by default and answers only a request that went through those hooks.
 */
function mounted(report: Report, doing: string, id: ModuleId, module: { failed: boolean }, parent: FastifyInstance, mount: (own: FastifyInstance) => unknown, onHub = false): void {
  const hooked = new WeakSet<object>();
  parent.register(async (own) => {
    // Attached with the hub's own hooks and after them: a request has this mark only when they all are.
    own.addHook('onRequest', async (req) => { hooked.add(req); });
    own.addHook('onRoute', (r) => {
      // /api is the console's: a route there outside its plugin would answer without sign-in or the member check.
      if (onHub && (r.url === '/api' || r.url.startsWith('/api/'))) throw new Error(`${r.url} is under /api: declare it in routes.admin`);
      r.config = { ...r.config, module: id };
      const handler = r.handler;
      r.handler = function (this: FastifyInstance, req, reply) {
        if (module.failed || !hooked.has(req)) return reply.code(404).send({ error: 'not_found', message: `The ${id} module's routes are refused: they could not be set up. The hub's log says why.` });
        return handler.call(this, req, reply);
      };
    });
    await mount(own);
  });
  // A callback that takes the error settles it, so the hub's start goes on.
  (parent.after as unknown as (done: (e: Error | null, next: () => void) => void) => void)((e, next) => { if (e) { module.failed = true; report(doing, e); } next(); });
}
/** A role rule a folder module may give: a tool or a prefix of tool names, never every tool. */
const ROLE_RULE = /^tool:[a-z][a-z0-9]*_[a-z0-9_]*\*?$/;

/** The manifest with every piece of its code guarded. */
function guarded(m: ModuleManifest, report: Report): ModuleManifest {
  const run = (doing: string, f: () => unknown) => safely(report, doing, f);
  const c = m.contributes, origin = c?.taskOrigin;
  const routes = { failed: false };
  const guardedNeeds = (source: import('./contributions.js').NeedsSource): import('./contributions.js').NeedsSource => ({
    source: source.source, kinds: source.kinds,
    ...(source.rows ? { rows: (k) => entries(report, 'building its Needs you rows', NEEDS_ROW, () => source.rows!(k)) as ModuleNeedsRow[] } : {}),
    ...(source.aware ? { aware: (k) => entries(report, 'building its For awareness rows', AWARE_ROW, () => source.aware!(k)) as AwareRow[] } : {}),
  });
  const contributes: Contributes | undefined = c && {
    ...c,
    ...(c.assistantCardStates ? { assistantCardStates: Object.fromEntries(Object.entries(c.assistantCardStates).map(([key, state]) => [key, {
      ...state, queries: (...a: Parameters<typeof state.queries>) => must(report, 'reading confirmation state', () => state.queries(...a)),
    }])) } : {}),
    ...(c.roleTools ? { roleTools: (role: string) => answer<string[]>(report, 'naming a role\'s tools', [], () => c.roleTools!(role),
      (out) => (Array.isArray(out) ? out.filter((r): r is string => typeof r === 'string' && ROLE_RULE.test(r)) : [])) } : {}),
    ...(c.listsTools ? { listsTools: (hub: unknown, agentId: string) => answer(report, 'deciding which agents list its tools', true, () => c.listsTools!(hub, agentId), (out) => out !== false) } : {}),
    // A failing check-in field is left out of the answer; the rest of the check-in goes on.
    ...(c.checkIn ? { checkIn: Object.fromEntries(Object.entries(c.checkIn).map(([field, f]) => [field,
      (...a: Parameters<typeof f>) => answer<unknown>(report, `adding ${field} to a check-in`, undefined, () => f(...a), (out) => out)])) } : {}),
    ...(c.channelTargets ? { channelTargets: Object.fromEntries(Object.entries(c.channelTargets).map(([kind, t]) => [kind, { ...t,
      describe: (target: string) => answer(report, `naming a ${kind} channel`, `${kind}:${target}`, () => t.describe(target), String),
      refusal: (...a: Parameters<typeof t.refusal>) => answer<{ reason: string; message: string } | null>(report, `checking a ${kind} upload`, { reason: 'denied', message: 'This upload could not be checked.' },
        () => t.refusal(...a), (out) => (out == null ? null : z.object({ reason: z.string(), message: z.string() }).parse(out))),
    }])) } : {}),
    ...(c.needsYou ? { needsYou: guardedNeeds(c.needsYou) } : {}),
    ...(c.needsSources ? { needsSources: c.needsSources.map(guardedNeeds) } : {}),
    ...(c.notices ? { notices: Object.fromEntries(Object.entries(c.notices).map(([kind, n]) => [kind, { ...n,
      ...(n.delivered ? { delivered: (...a: Parameters<NonNullable<typeof n.delivered>>) => run(`taking the delivery of ${kind}`, () => n.delivered!(...a)) } : {}) }])) } : {}),
    ...(c.orderKinds ? { orderKinds: Object.fromEntries(Object.entries(c.orderKinds).map(([kind, o]) => [kind, { ...o,
      onResult: (...a: Parameters<typeof o.onResult>) => run(`taking the result of a ${kind} order`, () => o.onResult(...a)) }])) } : {}),
    // A module's error never fails the check-in: core's report is kept and the hub's log says why.
    ...(c.checkInSwitches ? { checkInSwitches: { fields: [...c.checkInSwitches.fields], report: (...a: Parameters<typeof c.checkInSwitches.report>) => run('taking the check-in', () => c.checkInSwitches!.report(...a)) } } : {}),
    ...(origin ? { taskOrigin: { ...origin,
      note: (...a: Parameters<typeof origin.note>) => must(report, 'writing a task\'s history line', () => origin.note(...a)),
      ...(origin.link ? { link: (...a: Parameters<NonNullable<typeof origin.link>>) => must(report, 'linking a task to its record', () => origin.link!(...a)) } : {}),
      ...(origin.view ? { view: (t: Record<string, unknown>) => answer<Record<string, unknown> | null>(report, 'adding to a task\'s view', null, () => origin.view!(t),
        (out) => (out && typeof out === 'object' && !Array.isArray(out) ? out as Record<string, unknown> : null)) } : {}),
      ...(origin.notATask ? { notATask: { prefix: origin.notATask.prefix, message: (id: string) => answer<string>(report, 'refusing an id', `${id} is not a task.`, () => origin.notATask!.message(id), String) } } : {}) } } : {}),
  };
  return {
    ...m,
    ...(m.setup ? { setup: (kit) => {
      const value = must(report, 'Service setup', () => m.setup!(kit));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Service setup did not return an object.');
      return value;
    } } : {}),
    tools: m.tools.map((t) => ({ stage: t.stage, register: (k) => run('registering its tools', () => t.register({ ...k, reg: (...a) => run(`registering the tool ${a[0]}`, () => k.reg(...a)) })) })),
    routes: {
      ...(m.routes.admin ? { admin: (k) => mounted(report, 'mounting its admin routes', m.id, routes, k.api, (api) => m.routes.admin!({ ...k, api })) } : {}),
      ...(m.routes.hub ? { hub: (k) => mounted(report, 'mounting its routes', m.id, routes, k.fastify, (fastify) => m.routes.hub!({ ...k, fastify }), true) } : {}),
    },
    jobs: m.jobs.map((j) => ({ ...j, run: (hub) => run(`running the job ${j.id}`, () => j.run(hub)),
      ...(j.stop ? { stop: (hub: unknown) => run(`stopping the job ${j.id}`, () => j.stop!(hub)) } : {}) })),
    ...(m.afterReset ? { afterReset: (...a: Parameters<NonNullable<ModuleManifest['afterReset']>>) =>
      must(report, 'cleaning its files after reset', () => m.afterReset!(...a)) } : {}),
    ...(m.taskPanel ? { taskPanel: (...a: Parameters<NonNullable<ModuleManifest['taskPanel']>>) =>
      entries(report, 'building its task panel', z.object({label:text, detail:text}), () => m.taskPanel!(...a)) } : {}),
    ...(m.machineWork ? { machineWork: {
      ...(m.machineWork.resolve ? { resolve: (db, name, team) => answer(report, 'resolving a machine name', null as string | null,
        () => m.machineWork!.resolve!(db, name, team), (out) => typeof out === 'string' && out ? out : null) } : {}),
      ...(m.machineWork.rows ? { rows: (db, machine, since) => entries(report, 'listing its work on a machine', MACHINE_WORK_ROW, () => m.machineWork!.rows!(db, machine, since)) } : {}),
    } } : {}),
    ...(m.pcStorage ? { pcStorage: { ...m.pcStorage,
      ...(m.pcStorage.restrictsConnector ? { restrictsConnector: (db, pc) => answer(report, 'checking a PC restriction', true,
        () => m.pcStorage!.restrictsConnector!(db, pc), (out) => out !== false) } : {}),
      ...(m.pcStorage.removalWarning ? { removalWarning: (db, pc) => answer(report, 'checking a PC removal warning', null as string | null,
        () => m.pcStorage!.removalWarning!(db, pc), (out) => typeof out === 'string' ? out : null) } : {}),
      ...(m.pcStorage.clearSoftReferences ? { clearSoftReferences: (db, pc) => must(report, 'clearing PC references',
        () => m.pcStorage!.clearSoftReferences!(db, pc)) } : {}),
    } } : {}),
    ...(m.projectStorage?.beforeDelete ? { projectStorage: {...m.projectStorage, beforeDelete: (db, project) =>
      must(report, 'checking project removal', () => m.projectStorage!.beforeDelete!(db, project))} } : {}),
    ...(m.inFlight ? { inFlight: (db: unknown) => entries(report, 'counting its work in flight', IN_FLIGHT, () => m.inFlight!(db)) } : {}),
    ...(contributes ? { contributes } : {}),
  };
}

/** Every file under a folder (relative paths), after checking each entry; the first unsafe one is thrown. */
function walk(root: string, user: number | null, stat: (p: string) => PathStat): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry), s = stat(path), why = unsafe(path, s, user);
      if (why) throw new Error(why);
      if (s.dir) visit(path); else files.push(relative(root, path));
    }
  };
  visit(root);
  return files;
}
/** SHA-256 over the module's file names and contents. */
function hashOf(root: string, files: string[]): string {
  const h = createHash('sha256');
  for (const f of files.map((x) => x.split(sep).join('/')).sort()) {
    const bytes = readFileSync(join(root, f));
    h.update(`${f}\0${bytes.length}\0`).update(bytes);
  }
  return h.digest('hex');
}

const within = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
const lstatIfSymlink = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);

/** Why the modules folder as a whole is not loaded from, or null. */
function folderRefusal(dir: string, user: number | null, stat: (p: string) => PathStat, never: readonly string[]): string | null {
  if (!isAbsolute(dir)) return 'CONCLAVE_MODULES_DIR must be an absolute path.';
  const path = resolve(dir);
  let s: PathStat;
  try { s = stat(path); } catch { return `${path} cannot be read.`; }
  if (s.symlink) return `${path} is a symbolic link.`;
  if (!s.dir) return `${path} is not a folder.`;
  if (real(path) !== path) return `${path} is reached through a symbolic link; give its real path.`;
  for (const p of never.map(real)) if (within(p, path) || within(path, p)) return `${path} may not be inside, or contain, the data folder, the vault or the backup folder.`;
  const own = unsafe(path, s, user);
  if (own) return own;
  for (let up = dirname(path), last = path; up !== last; last = up, up = dirname(up)) {
    const why = unsafe(up, stat(up), user);
    if (why) return why;
    // Node also looks for a module's packages in every node_modules above it, outside what the hub checks.
    const packages = join(up, 'node_modules');
    if (existsSync(packages)) return `${packages} is above the modules folder, and a module could load code from it; put the modules folder where no folder above holds node_modules.`;
  }
  return null;
}

export interface LoadOptions {
  /** The built-in manifests: their ids and entries are taken. */
  builtins: readonly ModuleManifest[];
  /** Folders nothing is ever loaded from: the data folder, the vault, the backup folder. */
  never: readonly string[];
  /** Where an error in a loaded module's code goes; each different one is reported once. */
  onError(message: string): void;
  /** The hub's service user; null where files have no owner and write bits (Windows). Tests give their own, with `stat`. */
  user?: number | null;
  stat?: (path: string) => PathStat;
  /** The loopback dev hub's opt-in (devModules): load without the owner and mode checks. Links and the never-folders are still refused. */
  unsafeDev?: boolean;
}

/** Whether the hub listens on this machine only: 127.x, ::1 or localhost. 0.0.0.0, :: and any other address are not. */
export function loopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) || h === '::ffff:127.0.0.1';
}
/**
 * CONCLAVE_MODULES_UNSAFE_DEV=1 (docs/modules.md, "A dev hub on Windows"): honoured only when the hub listens on loopback, so a
 * developer's Windows hub can load folder modules, which it cannot check for owner and write bits. Every other hub ignores it.
 * Returns whether it applies and the one line the hub logs at start, or null when it is not set.
 */
export function devModules(set: boolean | undefined, host: string): { on: boolean; line: string } | null {
  if (!set) return null;
  return loopbackHost(host)
    ? { on: true, line: `CONCLAVE_MODULES_UNSAFE_DEV is set and this hub listens on ${host} only: folder modules load WITHOUT the owner and write checks. Use this on a developer's own machine only.` }
    : { on: false, line: `CONCLAVE_MODULES_UNSAFE_DEV is ignored: this hub listens on ${host}, not on loopback, so folder modules keep their owner and write checks.` };
}
export interface Loaded {
  modules: ModuleManifest[];
  sources: Map<ModuleId, ModuleSource>;
  refused: RefusedModule[];
}

/** The core files a built module may ask for: the module API (api.ts), which MODULE_API versions. */
const CORE_IMPORTS: ReadonlySet<string> = new Set(['modules/api.js']);
/** A built module uses the same core instance as the hub for classes, helpers and Zod. */
async function importCore(name: string): Promise<unknown> {
  if (name === 'zod') return import('zod');
  if (!CORE_IMPORTS.has(name)) throw new Error(`Invalid core import: ${name}. A module imports core through modules/api.js alone.`);
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return import(/* @vite-ignore */ new URL('../' + name.replace(/\.js$/, ext), import.meta.url).href);
}

interface ModuleCandidate {
  folder: string;
  path: string;
  manifest: ModuleManifest;
  hash: string;
}

export function moduleFolders(value: string): string[] {
  return value.split(delimiter).map((part) => part.trim()).filter(Boolean);
}

async function discover(dir: string, o: LoadOptions, out: Loaded): Promise<ModuleCandidate[]> {
  const refuseAll = (reason: string): ModuleCandidate[] => {
    out.refused.push({ name: dir, reason });
    return [];
  };
  const own = o.user !== undefined ? o.user : process.getuid?.() ?? null;
  if (own === null && !o.unsafeDev) return refuseAll('A hub on Windows cannot check who may write the folder, so it loads no modules from it. On a developer\'s hub that listens on loopback only, CONCLAVE_MODULES_UNSAFE_DEV=1 loads them without that check.');
  // The dev opt-in skips the owner and write checks (unsafe() with no user); links and the never-folders are still refused.
  const user = o.unsafeDev ? null : own;
  const stat = o.stat ?? statOf;
  const whole = folderRefusal(dir, user, stat, o.never);
  if (whole) return refuseAll(whole);
  const root = resolve(dir);
  // Everything is checked before any code runs, and one unsafe entry stops every module: a module can import its
  // neighbour's files, and Node looks for its packages in the folders above it.
  let files: string[], folders: string[];
  try {
    files = walk(root, user, stat);
    // A node_modules at the top holds packages the modules share; it is not a module.
    folders = readdirSync(root).sort().filter((entry) => !entry.startsWith('.') && entry !== 'node_modules' && stat(join(root, entry)).dir);
  } catch (e) { return refuseAll(`${message(e)} No module is loaded until everything in the folder can be read and only the hub's user can write it.`); }
  const found: ModuleCandidate[] = [];
  for (const folder of folders) {
    const path = join(root, folder), refuse = (reason: string) => out.refused.push({ name: folder, reason });
    try {
      const own = files.filter((f) => f.startsWith(folder + sep)).map((f) => f.slice(folder.length + 1));
      const present = new Set(own.map((f) => f.split(sep).join('/')));
      const index = ['index.mjs', 'index.js'].find((f) => present.has(f));
      if (!index) {
        if (own.some((f) => !f.startsWith('docs' + sep))) refuse('It has no index.mjs or index.js.');
        continue;
      }
      const hash = hashOf(path, own);
      let manifest: unknown;
      try {
        const entry = await import(/* @vite-ignore */ pathToFileURL(join(path, index)).href) as { default?: unknown; moduleApi?: unknown };
        manifest = entry.default;
        if (typeof manifest === 'function') {
          if (entry.moduleApi !== MODULE_API) { refuse(`It is built for module interface ${String(entry.moduleApi ?? '(none given)')}; this hub takes ${MODULE_API} (moduleApi).`); continue; }
          manifest = await manifest({ importCore });
        }
      }
      catch (e) { refuse(`It could not be imported: ${message(e)}`); continue; }
      const no = refusal(manifest, present);
      if (no) { refuse(no); continue; }
      const module = manifest as ModuleManifest;
      const dir = pathToFileURL(path + sep);
      found.push({ folder, path, hash, manifest: {
        ...module,
        migrationDirectory: module.migrations.length ? new URL('migrations/', dir) : undefined,
        ...consoleFiles(dir, (name) => present.has(name)),
      } });
    } catch (e) { refuse(message(e)); }
  }
  return found;
}

/** Each root is checked separately. IDs, routes and dependencies are resolved across the complete list. */
export async function loadModules(value: string | readonly string[], o: LoadOptions): Promise<Loaded> {
  const roots = typeof value === 'string' ? moduleFolders(value) : value;
  const out: Loaded = { modules: [], sources: new Map(), refused: [] };
  const found: ModuleCandidate[] = [];
  const reported = new Set<string>();
  const unique = new Map<string, string>();
  for (const root of roots) {
    // The protected-folder loader still validates the original input, including its treatment of symbolic links.
    const key = isAbsolute(root) && !lstatIfSymlink(root) ? real(root) : root;
    if (!unique.has(key)) unique.set(key, root);
  }
  for (const root of unique.values()) {
    try {
      found.push(...await discover(root, o, out));
    } catch (error) {
      out.refused.push({ name: root, reason: message(error) });
    }
  }
  // Ids and names first come, first served, in list and folder order; then every module needs what it depends on.
  const taken = new Taken(o.builtins);
  let accepted = found.filter((f) => {
    const clash = taken.clash(f.manifest);
    if (clash) out.refused.push({ name: f.folder, reason: clash }); else taken.take(f.manifest);
    return !clash;
  });
  for (let changed = true; changed;) {
    changed = false;
    const manifests = [...o.builtins, ...accepted.map((f) => f.manifest)];
    const ids = new Set<string>(manifests.map((m) => m.id));
    const surfaces = new Set<string>([...CORE_CARD_SURFACES, ...manifests.flatMap((m) => m.cardSurfaces?.offers ?? [])]);
    accepted = accepted.filter((f) => {
      const missing = f.manifest.dependsOn.filter((d) => !ids.has(d));
      const unknown = f.manifest.cardSurfaces?.uses?.find((surface) => !surfaces.has(surface));
      const reason = missing.length ? `It needs the module ${missing.join(', ')}, which is not loaded.` :
        unknown ? `It uses the card surface ${unknown}, which is not offered by a loaded module or the hub.` : null;
      if (reason) { out.refused.push({ name: f.folder, reason }); changed = true; }
      return !reason;
    });
  }
  for (const { path, manifest, hash } of accepted) {
    const report: Report = (doing, e) => {
      const line = `Module ${manifest.id}: ${doing} failed: ${message(e)}`;
      if (!reported.has(line)) { reported.add(line); o.onError(line); }
    };
    out.modules.push(guarded(manifest, report));
    out.sources.set(manifest.id, { dir: path, hash });
  }
  return out;
}
