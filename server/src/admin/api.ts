/** Admin API under /api (JSON). Cookie session + CSRF header; TOTP once enrolled. */
import { exportScope, modernLogQuery, readLog, sendLogExport, summary } from '../audit/list.js';
import type { EventRow } from '../audit/rows.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import type { RateLimit } from '../db/rateLimit.js';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import type { Keys, Credential } from '../keys/keys.js';
import { KeyError } from '../keys/keys.js';
import { registerKnowledgeIdentity } from './knowledgeIdentity.js';
import { registerKnowledgeCitations } from './knowledgeCitations.js';
import { knowledgeSessions } from './taskKnowledgeSessions.js';
import { TaskKnowledge } from '../teams/taskKnowledge.js';
import { registerAttachmentApi } from './attachmentApi.js';
import type { TaskAttachments } from '../shares/taskAttachments.js';
import type { Handovers } from '../keys/handover.js';
import type { Audit, Actor } from '../audit/audit.js';
import type { Vault } from '../vault/vault.js';
import type { Config } from '../config.js';
import { canReach, validateRules, parseResource } from '../policy/engine.js';
import type { Rule, Cap } from '../policy/engine.js';
import type { OwnerScope } from '../policy/ownerScope.js';
import type { PersonScope } from '../modules/people.js';
import { assertKnownActions } from '../policy/catalogue.js';
import { currentRules, inspectPermission } from '../mcp/accessPolicy.js';
import { hashPassword, randomToken, safeEqualHex, sha256Hex, verifyPasswordAsync } from '../util/crypto.js';
import { newId } from '../util/ids.js';
import { PASS_HEADER } from '../assistant/pass.js';
import type { AssistantService } from '../assistant/service.js';
import type { Setup } from '../setup/setup.js';
import type { Links } from '../links/links.js';
import { registerPhase2 } from './phase2.js';
import { registerPhase3 } from './phase3.js';
import { registerVaultAccess } from './vaultAccess.js';
import { registerVaultPathRule } from './vaultPathRule.js';
import type { Messaging } from '../messaging/messaging.js';
import type { Teams } from '../teams/teams.js';
import { registerTeams } from './teams.js';
import { TeamStart } from '../teams/teamStart.js';
import { registerWorkFeed } from './workFeed.js';
import { registerResetApi } from './resetApi.js';
import { LoginGuard } from './loginGuard.js';
import { registerDbHealthApi } from './dbHealthApi.js';
import { registerDemoApi } from './demoApi.js';
import type { DemoController } from '../demo/demo.js';
import { registerTelemetryApi } from './telemetryApi.js';
import { registerDecisionsApi } from './decisionsApi.js';
import { registerRequestsApi } from './requestsApi.js';
import type { Blueprint } from '../blueprint/blueprint.js';
import { registerDirectivesApi } from './directivesApi.js';
import { registerLibraryApi } from './libraryApi.js';
import type { Directives } from '../directives/directives.js';
import type { Decisions } from '../teams/decisions.js';
import type { Requests } from '../teams/requests.js';
import type { Feedback } from '../feedback/feedback.js';
import type { VaultStore } from '../vault/store.js';
import { registerPhase5 } from './phase5.js';
import { featureOff, type ModuleRegistry } from '../modules/registry.js';
import type { ModuleSwitch } from '../modules/switch.js';
import { registerModulesApi } from './modulesApi.js';
import { allModulesOn } from '../modules/builtin.js';
import type { Graph } from '../graph/graph.js';
import type { Phase5Deps } from './phase5.js';
import { registerOnboardingApi } from './onboardingApi.js';
import { PAIRING_MS, caCheck } from '../connector/identity.js';
import type { HubCertificate } from '../connector/hubCertificate.js';
import type { ReleaseCache } from '../connector/releaseCache.js';
import type { HubReleases } from '../connector/hubReleases.js';
import { registerConnectorApi } from './connectorApi.js';
import type { Relays } from '../relay/relays.js';
import { registerRelayApi } from './relayApi.js';
import type { VaultSync } from '../vaultsync/vaultSync.js';
import type { Connector } from '../connector/connector.js';
import { registerCheckoutApi } from './checkoutApi.js';
import { StaleAgents } from '../teams/staleAgents.js';
import type { Delegations } from '../checkout/delegate.js';
import type { Mirror } from '../mirror/mirror.js';
import type { Checkouts } from '../checkout/checkout.js';
import type { CheckoutKeys } from '../checkout/render.js';
import type { TransferPacks } from '../checkout/packs.js';
import type { Onboarding } from '../onboarding/onboarding.js';
import type { ClientFiles } from '../onboarding/http.js';
import { secretPrompt, toolsLine, clientOf } from '../keys/keyPrompt.js';
import { clientViews } from '../clients.js';
import { NeedsYou, NEEDS_PAGE_MAX, sourceReply, type Viewer, type CheckoutNeeds } from './needsYou.js';
import type { People, Person, UserRow } from '../modules/people.js';
import { operatorSeat } from './operatorSeat.js';
import { scopeOf, MEMBER_LIVE, BEFORE_TOTP, ADMIN_ONLY } from './scopes.js';
import type { TeamApprovals } from '../modules/people.js';
import { BpRouting } from './bpRouting.js';
import { HUB_VERSION } from '../version.js';
import { wakeBlocks } from '../connector/deliveryWhy.js';

const COOKIE = 'ah_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;

export interface AdminDeps { projectRepositories?: import('../repository/repositories.js').ProjectRepositories; /** Public or Private certificate mode of the hub. */ hubCertificate?: HubCertificate; /** The module registry (src/modules); default: every module on. */ modules?: ModuleRegistry; /** Switches modules (Hub settings → Modules). */ moduleSwitch?: ModuleSwitch; chiefOfStaff: import('../links/chiefOfStaff.js').ChiefOfStaff; users: People; additionalAccounts?: () => boolean; approvals: TeamApprovals; demo?: DemoController; db: Db; keys: Keys; audit: Audit; vault: Vault; store: VaultStore; config: Config; loginLimit: RateLimit; setup: Setup; links: Links; messaging: Messaging; teams: Teams; phase5: Omit<Phase5Deps, 'db' | 'keys' | 'audit' | 'vault'>; graph: Graph; feedback: Feedback; decisions: Decisions; /** Requests (docs/workflow-reference.md, "Requests"). */ requests?: Requests; directives: Directives; /** The agent library and briefs (docs/agent-library.md). */ library?: import('../library/library.js').Library; onboarding: Onboarding; clientFiles: ClientFiles; blueprint: Blueprint; checkouts?: Checkouts; checkoutKeys?: CheckoutKeys; packs?: TransferPacks; delegations?: Delegations; mirror?: Mirror; ownerScope?: OwnerScope; handovers?: Handovers; taskAttachments?: TaskAttachments; connector?: Connector; vaultSync?: VaultSync; relays?: Relays; /** The hub's own copy of the approved connector release (docs/connector.md). */ releaseCache?: ReleaseCache | null; /** Signed connector releases uploaded to the hub (docs/connector.md, "Releases on the hub"). */ hubReleases?: HubReleases | null; /** The Assistant (docs/assistant.md). */ assistant?: AssistantService }
interface AdminCtx { id: string; username: string; csrf: string; totp: boolean; role: 'admin' | 'member'; user: Person }
declare module 'fastify' { interface FastifyRequest { admin?: AdminCtx; member?: PersonScope } }

const DUMMY_HASH = hashPassword('not-a-real-password');
/** Password checks running at once; more sign-ins wait their turn with a 429 instead of queueing scrypt work. */
const MAX_VERIFYING = 2;
let verifying = 0;

export function bootstrapAdmin(db: Db, audit: Audit, config: Config): void {
  const n = (db.prepare('SELECT COUNT(*) n FROM admin_users').get() as { n: number }).n;
  if (n > 0 || !config.adminUsername || !config.adminPassword) return;
  const id = newId.admin(), now = Date.now();
  db.prepare('INSERT INTO admin_users(id,username,password_hash,created_at,password_changed_at) VALUES (?,?,?,?,?)').run(id, config.adminUsername, hashPassword(config.adminPassword), now, now);
  audit.event({ kind: 'system', id: null }, 'admin.bootstrap', { kind: 'admin', id }, { username: config.adminUsername });
}

const ts = z.union([z.number().int(), z.string()]).nullable().optional().transform((v, ctx) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Date.parse(v);
  if (Number.isNaN(n)) { ctx.addIssue({ code: 'custom', message: 'invalid date' }); return z.NEVER; }
  return n;
});
const ruleSchema = z.object({
  effect: z.enum(['allow', 'deny']), actions: z.array(z.string()).min(1), resource: z.string(),
  from_template: z.string().nullable().optional(), note: z.string().nullable().optional(),
});
const checkRules = (rules: unknown): Omit<Rule, 'id'>[] => {
  try { validateRules(rules); return rules; } catch (e) { throw new KeyError('invalid_argument', (e as Error).message); }
};
const withSlash = (r: string) => (r.startsWith('/') ? `path:${r}` : r);

/** Routes whose refusals are audited, with the action written and the kind of the :id target. */
const REFUSED_AUDIT: Record<string, { name: string; target: string }> = {
  'PATCH /api/teams/:id': { name: 'team.update_refused', target: 'team' },
  'POST /api/teams/:id/checkout': { name: 'checkout.start_refused', target: 'team' },
  'POST /api/teams/:id/transfer': { name: 'checkout.start_refused', target: 'team' },
  'POST /api/agents/:id/delegate': { name: 'checkout.start_refused', target: 'agent' },
};

/** Registers the admin API; returns the /api routes it registered ("METHOD /pattern"), which the scope registry must cover. */
export function registerAdminApi(f: FastifyInstance, d: AdminDeps): string[] {
  const { db, keys, audit, vault, config, loginLimit, users } = d;
  const loginGuard = new LoginGuard(loginLimit, audit, db);
  const modules = d.modules ?? allModulesOn();
  // The tool lists and admin scopes with the loaded modules' entries (modules/contributions.ts).
  const { defaultTools, grantedTools, adminScope } = modules.contributions;
  const routes: string[] = [];
  const operator = operatorSeat(db, config.adminUsername);
  const allowsIdentity = (account: Pick<Person, 'id' | 'role' | 'external'>) =>
    d.additionalAccounts?.() === true || (account.id === operator && account.role === 'admin' && !account.external);

  // The account's role, external flag and expiry come from People (the account module), never from admin_users.
  const sessionFor = (sid: string | undefined): (Person & { admin_id: string; csrf_token: string; session_expires_at: number }) | undefined => {
    const r = sid ? db.prepare(`SELECT s.admin_id, s.csrf_token, s.expires_at session_expires_at, u.* FROM admin_sessions s JOIN admin_users u ON u.id=s.admin_id WHERE s.id_hash=?`)
      .get(Buffer.from(sha256Hex(sid), 'hex')) as (UserRow & { admin_id: string; csrf_token: string; session_expires_at: number }) | undefined : undefined;
    return r ? { ...r, ...users.facts(r.admin_id) } : undefined;
  };
  const visibleModule = (account: Person, id: string) => {
    const module = modules.all.find((entry) => entry.id === id);
    if (!module || !modules.isOn(module.id)) return undefined;
    if (account.role === 'admin' || module.accounts) return module;
    const part = module.placements?.memberProject;
    return part && users.grants(account.id).some((grant) => grant.components.includes(part)) ? module : undefined;
  };
  f.get<{ Params: { id: string; file: string } }>('/modules/:id/:file', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-cache').header('Vary', 'Cookie');
    const account = sessionFor(req.cookies[COOKIE]);
    const module = account && allowsIdentity(account) && account.status === 'active' &&
      account.session_expires_at >= Date.now() && !users.isExpired(account) && users.ready(account)
      ? visibleModule(account, req.params.id) : undefined;
    const js = req.params.file === 'console.js';
    const path = js ? module?.consoleAsset : req.params.file === 'console.css' ? module?.consoleStyle : undefined;
    if (!path) return reply.code(404).send({ error: 'not_found' });
    return reply.type(js ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8').send(readFileSync(path));
  });

  f.register(async (api) => {
    api.addHook('onRoute', (r) => { for (const m of [r.method].flat()) if (m !== 'HEAD' && r.url.startsWith('/api')) routes.push(`${m} ${r.url}`); });
    // ───── auth hook: session, expiry, 2FA requirement, then the route's scope (see the optional module documentation) ─────
    api.addHook('preHandler', async (req, reply) => {
      const pattern = req.routeOptions.url ?? '';
      const key = `${req.method === 'HEAD' ? 'GET' : req.method} ${pattern}`;
      // Core's declared scope wins; a module declares the scopes of its own routes only (those tagged with it).
      const owner = (req.routeOptions.config as { module?: string } | undefined)?.module;
      const scope = scopeOf(req.method, pattern) ?? (owner ? adminScope(owner, key) : undefined);
      if (!scope && !owner) return reply.code(403).send(ADMIN_ONLY);
      // The Assistant's own call (docs/assistant.md): a one-time pass the hub made for this method and address stands in for a
      // console session of the administrator who gave the role. Anything else in that header is refused, cookie or not.
      const passed = req.headers[PASS_HEADER];
      if (passed !== undefined) {
        const p = typeof passed === 'string' ? d.assistant?.core.passes.take(passed, req.method, req.url) : null;
        const who = p && p.pattern === pattern ? users.row(p.adminId) ?? undefined : undefined;
        if (!who || !allowsIdentity(who) || who.status !== 'active' || who.role !== 'admin' || users.isExpired(who) || !users.ready(who)) return reply.code(401).send({ error: 'unauthenticated', message: 'Sign in first.' });
        // The tag is checked here too: a pass never opens a route that waits on the operator or is theirs alone.
        if (!['read', 'read_request', 'undo'].includes(d.assistant!.core.tagOf(key))) return reply.code(403).send({ error: 'denied', message: `${key} is not open to the Assistant.` });
        req.admin = { id: who.id, username: who.username, csrf: '', totp: who.totp_secret !== null, role: who.role, user: who };
        return;
      }
      if (scope === 'public') return;
      const sid = req.cookies[COOKIE];
      const row = sessionFor(sid);
      if (!row || !allowsIdentity(row) || row.session_expires_at < Date.now() || row.status !== 'active') return reply.code(401).send({ error: 'unauthenticated', message: 'Sign in first.' });
      if (users.isExpired(row)) { users.enforceExpiry(row); return reply.code(401).send({ error: 'expired', message: 'This account has expired.' }); }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const h = req.headers['x-csrf-token'];
        if (typeof h !== 'string' || !safeEqualHex(sha256Hex(h), sha256Hex(row.csrf_token))) return reply.code(403).send({ error: 'csrf', message: 'Missing or wrong x-csrf-token header.' });
      }
      db.prepare('UPDATE admin_sessions SET last_seen_at=? WHERE id_hash=?').run(Date.now(), Buffer.from(sha256Hex(sid!), 'hex'));
      req.admin = { id: row.admin_id, username: row.username, csrf: row.csrf_token, totp: row.totp_secret !== null, role: row.role, user: row };
      // 2FA required but not enrolled (§1.4): only /api/me, /api/totp/* and /api/logout until it is.
      if (!users.ready(row) && !BEFORE_TOTP.has(key)) return reply.code(403).send({ error: 'totp_required', message: 'Set up two-factor authentication first.' });
      if (row.role !== 'admin' && scope === 'project_part') {
        const part = owner ? modules.module(owner)?.contributes?.memberRoutes?.[key] : undefined;
        const project = (req.params as {project?:string}|undefined)?.project;
        const access = users.memberScope(row.id, !!row.external);
        if (!part || !access?.has(project, part)) return reply.code(403).send(ADMIN_ONLY);
        req.member = access;
        return;
      }
      // Undeclared routes are admin-only (fail closed); members reach only the scopes that are filtered for them.
      if (row.role !== 'admin' && (!scope || !(MEMBER_LIVE.has(scope) || ((scope === 'filtered' || scope === 'routed') && users.readyRoutes.has(key))))) return reply.code(403).send(ADMIN_ONLY);
      // A member's view of the hub, rebuilt on every call so a revoked grant applies at once (§2).
      if (row.role !== 'admin') req.member = users.memberScope(row.id, !!row.external);
    });
    // A route of a module that is off (src/modules: tagged with its module) answers 404 module_disabled, after sign-in and scope.
    api.addHook('preHandler', async (req, reply) => {
      const off = modules.offFor(req);
      if (off) return reply.code(404).send({ error: 'module_disabled', message: `The ${modules.name(off)} module is off on this hub. An administrator can switch it on under Hub settings → Modules.` });
      const f = modules.featureOffFor(req);
      if (f) return reply.code(404).send({ error: 'module_disabled', message: featureOff(modules.name(f.module), f.label).message });
    });
    // No console user id reaches a member (§1.4): views drop the ones they know of (who answered, who decided, task
    // event actors), and this pass replaces any other one (a Blueprint label, a proposal's decided_by, a grant's
    // granted_by) with plain `operator`.
    api.addHook('onSend', async (req, _reply, payload) => {
      if (!req.member || typeof payload !== 'string') return payload;
      let out = payload;
      // A person's writer label (`member:<id>|<name>`): their own name on their own items, a nameless one on everyone else's.
      if (out.includes('member:')) out = out.replace(/member:([A-Za-z0-9_-]+)\|((?:\\.|[^"\\])*)/g, (_m, id: string, name: string) => (id === req.member!.userId ? `member:${name}` : 'member:'));
      for (const { id } of db.prepare('SELECT id FROM admin_users').all() as { id: string }[]) if (out.includes(id)) out = out.split(`operator:${id}`).join('operator').split(id).join('operator');
      return out;
    });
    // A refused team change or checkout start leaves a record (who, what, why), so "it never happened" can be read from
    // the audit trail (docs/checkout.md, "Refused starts"). Only a refusal by the route itself counts: one by the auth hook
    // (no session, CSRF, a member outside the route's scope) writes nothing, so no caller can fill the trail.
    const reached = new WeakSet<FastifyRequest>();
    api.addHook('preHandler', async (req) => { if (req.admin) reached.add(req); });
    api.addHook('onSend', async (req, reply, payload) => {
      const action = REFUSED_AUDIT[`${req.method} ${req.routeOptions.url ?? ''}`];
      if (!action || reply.statusCode < 400 || !req.admin || !reached.has(req)) return payload;
      let e: { error?: unknown; message?: unknown } = {};
      try { e = typeof payload === 'string' ? JSON.parse(payload) : {}; } catch { /* not JSON */ }
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? Object.keys(req.body as object).slice(0, 30) : [];
      try {
        audit.event({ kind: 'admin', id: req.admin.id, role: req.admin.role }, action.name, { kind: action.target, id: String((req.params as { id?: string }).id ?? '') },
          { status: reply.statusCode, error: typeof e.error === 'string' ? e.error : null, message: typeof e.message === 'string' ? e.message.slice(0, 500) : null, ...(b.length ? { fields: b } : {}) });
      } catch (err) { console.error('refused-action audit failed', err); }
      return payload;
    });
    const actor = (req: FastifyRequest): Actor => ({ kind: 'admin', id: req.admin!.id, role: req.admin!.role });
    const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
    const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
    const cred = (id: string): Credential => { const c = keys.credential(id); if (!c) throw new KeyError('not_found', 'key not found'); return c; };

    /** On a demo hub the .env operator's password is fixed (Replay signs in with it). */
    const passwordLocked = (u: Person) => !!(config.demoMode && config.adminUsername && u.role === 'admin' && u.username.toLowerCase() === config.adminUsername.toLowerCase());

    // ───── login / session ─────
    api.post('/api/login', async (req, reply) => {
      // Bounded, so a junk sign-in cannot make the hub hash megabytes or store a huge rate-limit key.
      const b = body(z.object({ username: z.string().max(200), password: z.string().max(1024), totp: z.string().max(20).optional() }), req);
      const now = Date.now();
      // Per client address and per username-and-address pair, never per username alone: failures from other addresses must not lock the real owner out. A name under attack gives each address a stricter budget (admin/loginGuard.ts).
      const gate = loginGuard.check(b.username, req.ip, now);
      if (gate.blocked) {
        audit.auth({ subject: 'admin', outcome: 'rate_limited', source: req.ip });
        return reply.code(429).send({ error: 'rate_limited', message: 'Too many failed sign-ins. Try again later.' });
      }
      const found = db.prepare('SELECT id FROM admin_users WHERE username=?').get(b.username) as { id: string } | undefined;
      const u = found ? users.row(found.id) ?? undefined : undefined;
      if (verifying >= MAX_VERIFYING) return reply.code(429).send({ error: 'rate_limited', message: 'Sign-in is busy. Try again in a moment.' });
      verifying++;
      let okPw = false;
      try { okPw = (await verifyPasswordAsync(b.password, u?.password_hash ?? DUMMY_HASH)) && !!u && allowsIdentity(u) && u.status === 'active' && !!u.password_set; } finally { verifying--; }
      if (!okPw) { loginGuard.fail(b.username, req.ip, now); audit.auth({ subject: 'admin', adminId: u?.id ?? null, outcome: 'invalid', source: req.ip }); return reply.code(401).send({ error: 'invalid_credentials', message: 'Wrong username or password.' }); }
      if (users.isExpired(u!, now)) {
        users.enforceExpiry(u!, now);
        audit.auth({ subject: 'admin', adminId: u!.id, outcome: 'expired', source: req.ip });
        return reply.code(401).send({ error: 'expired', message: 'This account has expired. Ask the admin.' });
      }
      if (u!.totp_secret) {
        if (!b.totp) return reply.code(401).send({ error: 'mfa_required', message: 'Enter the 6-digit code from your authenticator.' });
        // A code works once: a code already used (at sign-in, enrolment or setup) is refused like a wrong one.
        if (!users.useTotp(u!.id, u!.totp_secret, b.totp, now)) { loginGuard.fail(b.username, req.ip, now, false); audit.auth({ subject: 'admin', adminId: u!.id, outcome: 'mfa_failed', source: req.ip }); return reply.code(401).send({ error: 'mfa_failed', message: 'Wrong code.' }); }
      }
      loginGuard.succeed(b.username, req.ip);
      const sid = randomToken(24), csrf = randomToken(16);
      db.prepare('INSERT INTO admin_sessions(id_hash,admin_id,csrf_token,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?)').run(Buffer.from(sha256Hex(sid), 'hex'), u!.id, csrf, now, now, now + SESSION_MS);
      db.prepare('UPDATE admin_users SET last_login_at=? WHERE id=?').run(now, u!.id);
      audit.auth({ subject: 'admin', adminId: u!.id, outcome: 'success', source: req.ip });
      reply.setCookie(COOKIE, sid, { httpOnly: true, sameSite: 'strict', secure: config.production, path: '/', maxAge: SESSION_MS / 1000 });
      // A user who must enrol 2FA signs in to a session that reaches only /api/me, /api/totp/* and /api/logout;
      // setup_needed says so (the console's two-factor gate). The password is always set: the hub generates it.
      return { username: b.username, csrf, totp_enrolled: u!.totp_secret !== null, role: u!.role, totp_required: users.totpRequired(u!), setup_needed: !users.ready(u!) };
    });
    // Public: whether this browser holds a live session, and nothing else. The console asks it first, so a signed-out start
    // shows the login page without a refused /api/me in the browser's log.
    api.get('/api/session', async (req) => {
      const sid = req.cookies[COOKIE];
      const row = sid ? db.prepare('SELECT s.expires_at, u.status, u.id FROM admin_sessions s JOIN admin_users u ON u.id=s.admin_id WHERE s.id_hash=?').get(Buffer.from(sha256Hex(sid), 'hex')) as (Pick<UserRow, 'id' | 'status'> & { expires_at: number }) | undefined : undefined;
      return { signed_in: !!row && allowsIdentity({ id: row.id, ...users.facts(row.id) }) && row.expires_at >= Date.now() && row.status === 'active' };
    });
    // The hub's liveness and release version: the same number /health, the MCP handshake and the Account page show.
    api.get('/api/health', async () => ({ ok: true, version: HUB_VERSION }));
    api.get('/api/me', async (req) => {
      const u = req.admin!.user;
      const me = { hub_version: HUB_VERSION, id: u.id, username: req.admin!.username, csrf: req.admin!.csrf, totp_enrolled: req.admin!.totp, vault_alias: vault.alias, role: u.role, display_name: u.display_name,
        external: !!u.external, org: u.org, expires_at: u.expires_at, totp_required: users.totpRequired(u), setup_needed: !users.ready(u),
        // POST /api/me/password refuses this user: on a demo hub the operator's password is ADMIN_PASSWORD in .env.
        password_locked: passwordLocked(u), password_changed_at: u.password_changed_at ?? null,
        // The hub's modules (src/modules): the console hides the nav of a module that is off.
        modules: modules.views().filter((entry) => users.ready(u) && (visibleModule(u, entry.id) ||
          (u.role === 'admin' && !entry.on && !entry.console_script && !entry.console_style && !modules.sources.has(entry.id)))),
        // The agent clients the hub knows (src/clients.ts): the console's labels and provider lists come from here.
        clients: clientViews() };
      // Other people get their grants and what the team approvals add (TeamApprovals.personView), and no hub URL or demo state (§2).
      // agents: the ones this person owns, with their effective scope, for Account (accountView.ts); no key, machine or secret.
      // Each team adds what the delegation permits there (docs/authorization.md#owner-enforcement), and owner_enforcement
      // says whether the hub enforces it yet.
      if (u.role !== 'admin') {
        const ops = d.ownerScope ? d.ownerScope.scopes(u.id) : new Map<string, Map<string, unknown[]>>();
        const agents = users.accountAgents(u.id, !!u.external).map((a) => ({ ...a, teams: a.teams.map((t) => ({ ...t, operations: ops.get(a.id)?.get(t.id) ?? [] })) }));
        return { ...me, grants: users.grants(u.id), folder_grants: users.folderGrants(u.id), ...d.approvals.personView(u.id),
          agents, owner_enforcement: d.ownerScope ? d.ownerScope.enforced() : false };
      }
      return { ...me, public_url: config.publicUrl, demo: !!(config.demoMode && d.demo) };
    });
    /**
     * Any signed-in user replaces their own password: the current one is checked (failures count like sign-ins), the new
     * one follows the password rules, and the user's other sessions end while this one stays.
     */
    api.post('/api/me/password', async (req) => {
      const b = body(z.object({ current: z.string().max(200), new: z.string().max(200) }).strict(), req);
      const me = req.admin!, now = Date.now();
      // On a demo hub the operator's password is ADMIN_PASSWORD in .env, which Replay signs in with.
      if (passwordLocked(me.user))
        throw new KeyError('invalid_state', "On a demo hub the operator's password comes from .env; Replay signs in with it.");
      // Audited like a sign-in (an authentication event) and, since it comes from a signed-in session, as user.password_change_failed too:
      // a wrong current password there points to a stolen session rather than guessing at the sign-in page.
      const failed = (reason: 'invalid' | 'rate_limited') => {
        audit.auth({ subject: 'admin', adminId: me.id, outcome: reason, source: req.ip });
        audit.event({ kind: 'admin', id: me.id, role: me.role }, 'user.password_change_failed', { kind: 'user', id: me.id }, { reason });
      };
      if (loginGuard.blockedForSession(me.username, req.ip, now)) {
        failed('rate_limited');
        throw new KeyError('rate_limited', 'Too many failed attempts. Try again later.');
      }
      const u = users.row(me.id)!;
      if (!(await verifyPasswordAsync(b.current, u.password_hash))) {
        loginGuard.failForSession(me.username, req.ip, now);
        failed('invalid');
        throw new KeyError('invalid_credentials', 'The current password is wrong.');
      }
      users.setOwnPassword(u, b.new, Buffer.from(sha256Hex(req.cookies[COOKIE]!), 'hex'));
      // The current password was proven: earlier wrong guesses against this username no longer count, including guesses
      // others made at /api/login. They start a fresh count against a new password; the old one no longer works.
      loginGuard.clearName(me.username, req.ip);
      return { ok: true };
    });
    api.post('/api/logout', async (req, reply) => {
      db.prepare('DELETE FROM admin_sessions WHERE id_hash=?').run(Buffer.from(sha256Hex(req.cookies[COOKIE]!), 'hex'));
      reply.clearCookie(COOKIE, { path: '/' });
      return { ok: true };
    });
    api.post('/api/totp/enroll', async (req) => {
      if (req.admin!.totp) throw new KeyError('conflict', 'TOTP is already enrolled');
      const secret = randomToken(20).slice(0, 32);
      db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
        .run(`totp_pending:${req.admin!.id}`, JSON.stringify(secret), Date.now());
      const s = secret.toUpperCase();
      return { secret: s, otpauth_uri: `otpauth://totp/Conclave:${encodeURIComponent(req.admin!.username)}?secret=${s}&issuer=Conclave` };
    });
    /** Confirm enrolment with a code. Wrong codes count against the sign-in limit, per user; the confirming code is used up. */
    api.post('/api/totp/confirm', async (req, reply) => {
      const { code } = body(z.object({ code: z.string().max(10) }), req);
      const now = Date.now(), scope = `totp:${req.admin!.id}`;
      if (loginLimit.blocked(scope, 'totp_confirm_fail', now).blocked) return reply.code(429).send({ error: 'rate_limited', message: 'Too many wrong codes. Try again later.' });
      const row = db.prepare('SELECT value FROM system_settings WHERE key=?').get(`totp_pending:${req.admin!.id}`) as { value: string } | undefined;
      if (!row) throw new KeyError('invalid_state', 'start enrolment first');
      const secret = JSON.parse(row.value) as string;
      const step = users.totpStep(secret, code, now);
      if (step === null) { loginLimit.fail(scope, 'totp_confirm_fail', now); throw new KeyError('invalid_argument', 'wrong code'); }
      db.prepare('UPDATE admin_users SET totp_secret=?, totp_last_step=? WHERE id=?').run(secret, step, req.admin!.id);
      db.prepare('DELETE FROM system_settings WHERE key=?').run(`totp_pending:${req.admin!.id}`);
      audit.event(actor(req), 'admin.totp_enrolled', { kind: 'admin', id: req.admin!.id });
      return { ok: true };
    });

    // ───── Needs you ─────
    // Needs you and For awareness (docs/dashboard-ux.md "Attention words"): one list per viewer; Home reads it whole, a
    // team, a project and Blueprint Review read it filtered, and every entrance counts the same rows.
    const bpRouting = new BpRouting(db, d.blueprint, d.approvals);
    // Checkout steps come from the checkout API itself (its needs_operator), read as the signed-in admin.
    const checkoutNeeds = (req: FastifyRequest) => async () => {
      // The Assistant's read has no cookie: the nested call takes a pass of its own.
      const headers: Record<string, string> = req.headers[PASS_HEADER] === undefined ? { cookie: req.headers.cookie ?? '' }
        : { [PASS_HEADER]: d.assistant!.core.passes.issue({ method: 'GET', url: '/api/checkouts?open=1', pattern: '/api/checkouts', adminId: req.admin!.id }) };
      const r = await f.inject({ method: 'GET', url: '/api/checkouts?open=1', headers });
      return r.statusCode === 200 ? (r.json() as { checkouts: Awaited<ReturnType<CheckoutNeeds>> }).checkouts : [];
    };
    const needs = (req: FastifyRequest) => new NeedsYou(db, { contrib: modules.contributions, designsOn: () => modules.isOn('designs'), approvals: d.approvals, bpRouting, blueprint: d.blueprint, teams: d.teams, onboarding: d.onboarding, attachments: d.taskAttachments, ...(d.connector ? { connector: d.connector } : {}), ...(d.hubCertificate ? { hubCertificate: () => d.hubCertificate!.status() } : {}), ...(d.checkouts ? { checkouts: checkoutNeeds(req) } : {}) });
    const viewer = (req: FastifyRequest): Viewer => ({ id: req.admin!.id, isAdmin: req.admin!.role === 'admin', can: (pid, c) => !!req.member?.has(pid, c as never) });
    const needsQuery = z.object({ team: z.string().max(100).optional(), project: z.string().max(100).optional(), review: z.enum(['1', 'true']).optional(), shared: z.enum(['1', 'true']).optional(), cursor: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(NEEDS_PAGE_MAX).optional() }).strict();
    api.get('/api/needs-you', async (req) => {
      const q = needsQuery.parse(req.query ?? {}), f = { team: q.team, project: q.project, review: !!q.review, shared: !!q.shared }, v = viewer(req), n = needs(req);
      // For awareness rows set aside are listed with the rest under `later`, so the one Later list and its count hold them.
      const { later: aside, ...awareness } = n.awareness(v, f);
      const list = await n.list(v, f, { cursor: q.cursor, limit: q.limit }, Date.now(), aside);
      return { ...list, awareness };
    });
    // A resolving action from any entrance: the row must still wait for this viewer at the version they saw (checked by
    // reading that row's own queue only); then the source workflow's own route runs as this viewer and checks its rights
    // again. The fresh count comes back with it, built once and counted for the entrance the action came from (`filter`).
    const actFilter = z.object({ team: z.string().max(100).optional(), project: z.string().max(100).optional(), review: z.boolean().optional(), shared: z.boolean().optional() }).strict();

    api.post('/api/needs-you/act', async (req, reply) => {
      const b = body(z.object({ id: z.string().min(1).max(300), version: z.string().max(100), action: z.string().min(1).max(40), note: z.string().max(2000).optional(), filter: actFilter.optional() }).strict(), req);
      const v = viewer(req), n = needs(req);
      const { act } = await n.check(v, b.id, b.version, b.action);
      const r = await f.inject({ method: 'POST', url: act.path, headers: { cookie: req.headers.cookie ?? '', 'x-csrf-token': req.admin!.csrf, 'content-type': 'application/json' },
        payload: JSON.stringify({ ...(act.body ?? {}), ...(b.note ? { [act.noteAs ?? 'note']: b.note } : {}) }) });
      const total = await n.total(v, b.filter ?? {}), out = sourceReply(r);
      if (r.statusCode >= 400) return reply.code(r.statusCode).send({ ...out, total });
      return { ok: true, result: out, total };
    });
    // One endpoint hides a row for this viewer, by kind: a For awareness row is dismissed for its episode; any row of these
    // lists (a Needs you row by id and version, a For awareness row by record and episode, a team page's plan requirement or
    // task by its record) is set aside with Later until `until`, or until it changes when `until` is null or left out, and
    // at most 7 days. A Needs you row cannot be dismissed. Bring back ends a Later. Later is a view setting of this
    // operator's own: the item does not change, and each choice is audited.
    api.post('/api/needs-you/dismiss', async (req) => {
      const b = body(z.object({ record: z.string().min(1).max(300), episode: z.string().max(2000), kind: z.enum(['dismiss', 'later']).optional(), until: z.number().int().positive().nullable().optional() }).strict(), req);
      if (b.kind !== 'later') {
        if (b.until !== undefined) throw new KeyError('invalid_argument', 'A dismissal has no end time; only Later does.');
        await needs(req).dismiss(viewer(req), b.record, b.episode);
        return { ok: true };
      }
      const later = await needs(req).later(viewer(req), b.record, b.episode, b.until ?? null);
      audit.event(actor(req), 'attention.later', { kind: 'attention', id: b.record }, { until: later.until, until_it_changes: later.changes });
      return { ok: true, later };
    });
    // Pin to top: this viewer's own order only. Unpin takes it off; a changed version ends it by itself.
    api.post('/api/needs-you/pin', async (req) => {
      const b = body(z.object({ record: z.string().min(1).max(300), episode: z.string().max(2000) }).strict(), req);
      await needs(req).pin(viewer(req), b.record, b.episode);
      return { ok: true };
    });
    api.post('/api/needs-you/unpin', async (req) => {
      const b = body(z.object({ record: z.string().min(1).max(300) }).strict(), req);
      needs(req).unpin(viewer(req), b.record);
      return { ok: true };
    });
    api.post('/api/needs-you/bring-back', async (req) => {
      const b = body(z.object({ record: z.string().min(1).max(300) }).strict(), req);
      needs(req).bringBack(viewer(req), b.record);
      audit.event(actor(req), 'attention.bring_back', { kind: 'attention', id: b.record });
      return { ok: true };
    });
    // The attention settings (off by default): stall warnings per team, missed milestones per project. Audited.
    api.put('/api/teams/:id/attention', async (req) => {
      const b = body(z.object({ stall_warnings: z.boolean() }).strict(), req);
      if (!db.prepare('UPDATE teams SET stall_warnings=? WHERE id=?').run(b.stall_warnings ? 1 : 0, idOf(req)).changes) throw new KeyError('not_found', 'team not found');
      audit.event(actor(req), 'team.attention', { kind: 'team', id: idOf(req) }, { stall_warnings: b.stall_warnings });
      // Switched off: its open stalled-member alerts have nothing left to say (Auditing → Alerts no longer lists them).
      if (!b.stall_warnings) { audit.settle('stalled_member'); d.teams.forgetStalls(idOf(req)); }
      return { stall_warnings: b.stall_warnings };
    });
    api.put('/api/projects/:id/attention', async (req) => {
      const b = body(z.object({ missed_warnings: z.boolean() }).strict(), req);
      if (!db.prepare('UPDATE projects SET missed_warnings=? WHERE id=?').run(b.missed_warnings ? 1 : 0, idOf(req)).changes) throw new KeyError('not_found', 'project not found');
      audit.event(actor(req), 'project.attention', { kind: 'project', id: idOf(req) }, { missed_warnings: b.missed_warnings });
      return { missed_warnings: b.missed_warnings };
    });
    // ───── PCs and agents ─────
    api.post('/api/pcs', async (req) => {
      const b = body(z.object({ name: z.string(), description: z.string().nullable().optional() }), req);
      return { pc: keys.createMachine(b.name, b.description ?? null, actor(req)) };
    });
    // A PC is known by its id, so a new name touches nothing else (docs/dashboard-ux.md, the PC page).
    api.patch('/api/pcs/:id', async (req) => {
      const b = body(z.object({ name: z.string().max(200) }), req);
      return { pc: keys.renameMachine(idOf(req), b.name, actor(req)) };
    });
    api.post('/api/pcs/:id/suspend', async (req) => { keys.setMachineStatus(idOf(req), 'suspended', actor(req)); return { pc: keys.machine(idOf(req)) }; });
    api.post('/api/pcs/:id/reactivate', async (req) => {
      // After Disconnect only Re-enrol PC brings the PC back (docs/connector.md).
      if (d.connector?.disconnected(idOf(req))) throw new KeyError('invalid_state', 'This PC was disconnected from this hub; use Re-enrol PC to bring it back.');
      keys.setMachineStatus(idOf(req), 'active', actor(req)); return { pc: keys.machine(idOf(req)) };
    });

    api.get('/api/agents', async (req) => {
      // wake_block: the agent's wakes fail because Claude Code is signed out on its PC (docs/connector.md), so Logged in never stands alone.
      if (!req.member) { const wb = wakeBlocks(db); return { agents: keys.agents().map((a) => ({ ...a, wake_block: wb.get(a.id) ?? null })) }; }
      // Members (§2): agents of granted teams with tasks; label, role and status, no credential, PC or key fields.
      const ids = req.member.agents('tasks');
      return { agents: keys.agents().filter((a) => ids.has(a.id)).map((a) => ({ id: a.id, label: a.label, role: a.role, status: a.status })) };
    });
    // owner_id: the console user who owns the agent (docs/authorization.md#agent-owners); the admin names it, never the hub.
    const ownerId = z.string().min(1).max(100).nullable().optional();
    api.post('/api/agents', async (req) => {
      const b = body(z.object({ label: z.string().min(1).max(80), project: z.string().nullable().optional(), owner_id: ownerId }), req);
      return { agent: keys.createAgent(b.label, b.project ?? null, actor(req), b.owner_id ?? null) };
    });
    api.patch('/api/agents/:id', async (req) => {
      const b = body(z.object({ label: z.string().min(1).max(80).optional(), project: z.string().nullable().optional(), role: z.string().max(80).nullable().optional(), role_detail: z.string().max(500).nullable().optional(), owner_id: ownerId }), req);
      const { owner_id, ...rest } = b;
      // A rename and an owner change in one request land together or not at all.
      return tx(db, () => {
        if (owner_id !== undefined) keys.setOwner(idOf(req), owner_id, actor(req));
        const agent = Object.keys(rest).length || owner_id === undefined ? keys.updateAgent(idOf(req), rest, actor(req)) : keys.agent(idOf(req));
        if (rest.role !== undefined) d.teams.roleKeyChanged(idOf(req));
        return { agent };
      });
    });
    // The coding client an agent runs on (claude, codex, hermes). The PC's connector rebuilds the folder on `conclave setup retry`.
    api.put('/api/agents/:id/client', async (req) => ({ agent: keys.setClient(idOf(req), body(z.object({ client: z.enum(['claude', 'codex', 'hermes']) }).strict(), req).client, actor(req)) }));
    // The model an agent runs with (the Model row on its page): a name, or null for the PC default. The connector applies it at the agent's next wake.
    api.put('/api/agents/:id/model', async (req) => ({ agent: keys.setModel(idOf(req), body(z.object({ model: z.string().max(80).nullable() }).strict(), req).model, actor(req)) }));
    // A person's agents: listed on their page, and handed to another person in one audited step (before or after they are disabled).
    api.get('/api/agent-owners/:id/agents', async (req) => ({ agents: keys.ownedBy(idOf(req)) }));
    api.post('/api/agent-owners/:id/reassign', async (req) => {
      const b = body(z.object({ to: z.string().min(1).max(100) }).strict(), req);
      return { ...keys.reassignOwner(idOf(req), b.to, actor(req)), ...ownersView() };
    });
    // Agent owners: the claim step for the agents that existed before owners, and the owner enforcement setting.
    const ownersView = () => {
      const claim = keys.ownerClaim(), by = claim ? db.prepare('SELECT username, display_name FROM admin_users WHERE id=?').get(claim.by) as { username: string; display_name: string | null } | undefined : undefined;
      return { claim: claim ? { ...claim, by_label: by ? by.display_name || by.username : null } : null, enforcement: keys.ownerEnforcement(), unowned: keys.unownedCount() };
    };
    api.get('/api/agent-owners', async () => ownersView());
    api.post('/api/agent-owners/claim', async (req) => { const c = keys.claimUnowned(actor(req)); return { claimed: c.agents, ...ownersView() }; });
    api.put('/api/agent-owners/enforcement', async (req) => {
      keys.setOwnerEnforcement(body(z.object({ on: z.boolean() }).strict(), req).on, actor(req));
      return ownersView();
    });

    // ───── keys ─────
    const view = (c: Credential) => {
      const agent = c.agent_id ? keys.agent(c.agent_id) : null, pc = c.machine_id ? keys.machine(c.machine_id) : null;
      const bound = c.bound_machine_id ? keys.machine(c.bound_machine_id) : null;
      return {
        bound_pc: bound ? { id: bound.id, name: bound.name, status: bound.status } : null,
        ...c, effective_status: keys.effectiveStatus(c), masked_key: `ah_${c.kind === 'app_key' ? 'app' : 'ses'}_${c.key_id}_…`,
        agent: agent ? { id: agent.id, label: agent.label, role: agent.role } : null, pc: pc ? { id: pc.id, name: pc.name, status: pc.status } : null,
        live_logins: keys.liveLogins({ credentialId: c.id }).length,
      };
    };
    api.get('/api/keys', async (req) => {
      const q = req.query as { kind?: string; status?: string; pc?: string; agent?: string };
      let list = keys.credentials({ kind: q.kind === 'app_key' || q.kind === 'session_key' ? q.kind : undefined, agentId: q.agent, machineId: q.pc }).map(view);
      if (q.status) list = list.filter((c) => c.effective_status === q.status);
      return { keys: list };
    });
    api.post('/api/keys', async (req) => {
      const b = body(z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('session_key'), agent_id: z.string().optional(), new_agent: z.object({ label: z.string().min(1), project: z.string().nullable().optional(), owner_id: ownerId }).optional(),
          label: z.string().min(1).max(120), template_id: z.string().nullable().optional(), expires_at: ts,
          // Bind the new key to this PC at once (the PC page's "New session key"); omitted or null: a free key.
          machine_id: z.string().min(1).nullable().optional() }),
        z.object({ kind: z.literal('app_key'), machine_id: z.string(), app_name: z.string().min(1).max(60), label: z.string().optional() }),
      ]), req);
      if (b.kind === 'app_key') {
        const r = keys.createAppKey({ machineId: b.machine_id, appName: b.app_name, label: b.label }, actor(req));
        const url = `${config.publicUrl}/mcp`;
        return {
          key: view(r.credential), secret: r.secret,
          setup: {
            claude_code: `claude mcp add --transport http agent-hub ${url} --header "Authorization: Bearer ${r.secret}"`,
            codex_env: `AGENT_HUB_APP_KEY=${r.secret}`,
            hermes_config_yaml: `mcp_servers:\n  agent_hub:\n    url: "${url}"\n    headers:\n      Authorization: "Bearer ${r.secret}"`,
            codex_config_toml: `[mcp_servers.agent_hub]\nurl = "${url}"\nbearer_token_env_var = "AGENT_HUB_APP_KEY"\nstartup_timeout_sec = 20\ntool_timeout_sec = 300`,
          },
        };
      }
      if (!b.agent_id && !b.new_agent) throw new KeyError('invalid_argument', 'agent_id or new_agent is required');
      // Checked before a new agent is made, so a bad PC leaves no agent behind.
      const pc = b.machine_id ? keys.machine(b.machine_id) : null;
      if (b.machine_id && !pc) throw new KeyError('not_found', 'PC not found');
      if (pc?.status === 'retired') throw new KeyError('invalid_state', 'a key cannot be bound to a retired PC');
      const agentId = b.agent_id ?? keys.createAgent(b.new_agent!.label, b.new_agent!.project ?? null, actor(req), b.new_agent!.owner_id ?? null).id;
      return tx(db, () => {
        const r = keys.createSessionKey({ agentId, label: b.label, expiresAt: b.expires_at, templateId: b.template_id, machineId: b.machine_id ?? null }, actor(req));
        // A key for a PC that runs the connector reaches it by key handover: its secret is never shown, and it works from confirm on.
        const h = d.handovers?.rotate(r.credential.id, actor(req), null) ?? null;
        if (h) { keys.blankSecret(r.credential.id, 'handover'); return { key: view(keys.credential(r.credential.id)!), handover: h }; }
        return keyPrompt(r, 'new', actor(req));
      });
    });
    api.get('/api/keys/:id', async (req) => {
      const c = cred(idOf(req));
      return { key: view(c), policy_version: keys.policyVersion(c.policy_id), logins: keys.liveLogins({ credentialId: c.id }), handover: d.handovers?.open(c.id) ?? null };
    });
    for (const [path, fn] of [
      ['suspend', (id: string, a: Actor) => keys.setStatus(id, 'suspended', 'admin', a)],
      ['reactivate', (id: string, a: Actor) => keys.setStatus(id, 'active', null, a)],
      ['revoke', (id: string, a: Actor) => keys.setStatus(id, 'revoked', 'admin', a)],
    ] as const) {
      api.post(`/api/keys/:id/${path}`, async (req) => ({ key: view(fn(idOf(req), actor(req))) }));
    }
    api.post('/api/keys/:id/rotate', async (req) => {
      // Rotate secret, and Make a new prompt for a key that never logged in: the same act. A session key whose PC runs the
      // connector is rotated by key handover (docs/onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc):
      // nothing changes until the PC confirms, and the answer is the open handover. Any other key is rotated now and its raw
      // key shown once. reason: could the key have leaked.
      const b = body(z.object({ reason: z.enum(['routine', 'suspected_leak']).optional(), relay_id: z.string().nullable().optional() }), req);
      const old = cred(idOf(req));
      return tx(db, () => {
        const h = old.kind === 'session_key' ? d.handovers?.rotate(old.id, actor(req), b.reason ?? null) ?? null : null;
        if (h) {
          // After a possible leak the PC's connector app key was replaced: its new pairing code is answered here once.
          const { pairing: p, ...ho } = h;
          const ca = d.clientFiles?.ca(), hub = d.onboarding.hubInfo();
          return { key: view(keys.credential(old.id)!), handover: ho, ...(p ? { pairing: { code: p.code, code_expires_at: Date.now() + PAIRING_MS, ca_check: ca ? caCheck(ca.sha256) : null, hub_origin: hub.origin ?? null, pc: ho.pc } } : {}) };
        }
        const r = keys.rotate(old.id, actor(req), { reason: b.reason ?? null, delivery: old.kind === 'session_key' ? 'shown' : 'prompt' });
        return r.credential.kind === 'session_key' ? keyPrompt(r, old.first_used_at ? 'rotated' : 'reissued', actor(req)) : { key: view(r.credential), secret: r.secret };
      });
    });
    // The key's handover for its page: the open one (Waiting for the PC user), the PC a rotation would go to (target: null
    // means the raw key is shown once), and a rotation confirmed in the last 24 hours.
    api.get('/api/keys/:id/handover', async (req) => {
      const c = cred(idOf(req));
      return { handover: d.handovers?.open(c.id) ?? null, target: d.handovers?.target(c.id) ?? null, confirmed: d.handovers?.confirmed(c.id) ?? null, not_on_pc: d.handovers?.notOnPc(c.id) ?? null, leak_unfinished: d.handovers?.leakUnfinished(c.id) ?? false };
    });
    // Cancel: nothing changes on the key; the old key goes on working.
    api.post('/api/keys/:id/handover/cancel', async (req) => {
      const c = cred(idOf(req));
      const h = d.handovers?.open(c.id) ?? null;
      if (!h) throw new KeyError('invalid_state', 'This key has no open handover.');
      d.handovers!.cancel(h.id, 'operator', actor(req));
      return { key: view(keys.credential(c.id)!), handover: null };
    });
    api.post('/api/keys/:id/end-logins', async (req) => ({ ended: keys.endLogins(idOf(req), actor(req)) }));
    // PC binding: {machine_id} binds a session key to that PC, {machine_id: null} makes it free.
    api.put('/api/keys/:id/binding', async (req) => {
      const b = body(z.object({ machine_id: z.string().min(1).nullable() }), req);
      return { key: view(keys.setBinding(idOf(req), b.machine_id, actor(req))) };
    });
    api.patch('/api/keys/:id', async (req) => {
      const b = body(z.object({ expires_at: ts }), req);
      return { key: view(keys.setExpiry(idOf(req), b.expires_at, actor(req))) };
    });
    api.put('/api/keys/:id/live-limit', async (req) => {
      const b = body(z.object({ max_live_sessions: z.number().int().min(1).max(500) }), req);
      return { key: view(keys.setLiveLimit(idOf(req), b.max_live_sessions, actor(req))) };
    });
    api.get('/api/keys/:id/rules', async (req) => { const c = cred(idOf(req)); return { rules: keys.rules(c.policy_id), version: keys.policyVersion(c.policy_id) }; });
    api.put('/api/keys/:id/rules', async (req) => {
      // base_version: the version the editor loaded (a save from an older one is refused); source: the console action that saved.
      const b = body(z.object({ rules: z.array(ruleSchema), note: z.string().nullable().optional(), base_version: z.number().int().optional(), source: z.string().max(60).regex(/^[a-z0-9_.:-]+$/).optional() }), req);
      const c = cred(idOf(req));
      const version = keys.setRules(c.policy_id, checkRules(b.rules), b.note ?? null, actor(req), { source: 'PUT /api/keys/:id/rules', client: b.source ?? null, baseVersion: b.base_version });
      return { rules: keys.rules(c.policy_id), version };
    });
    api.get('/api/keys/:id/versions', async (req) => ({ versions: keys.versions(cred(idOf(req)).policy_id) }));
    api.post('/api/keys/:id/rollback', async (req) => {
      const b = body(z.object({ version: z.number().int() }), req);
      const c = cred(idOf(req));
      return { version: keys.rollback(c.policy_id, b.version, actor(req)), rules: keys.rules(c.policy_id) };
    });
    api.post('/api/keys/:id/apply-template', async (req) => {
      const b = body(z.object({ template_id: z.string() }), req);
      const c = cred(idOf(req));
      return { version: keys.applyTemplate(c.id, b.template_id, actor(req)), rules: keys.rules(c.policy_id) };
    });
    // The access inspector shows the owner ceilings (docs/authorization.md#owner-enforcement): whose grant caps the agent,
    // why (its own owner, or work handed over by another owner's agent), and the operations each one allows.
    const withCeilings = (c: { agent_id: string | null }, cap: Rule[]): Cap => (d.ownerScope && c.agent_id ? d.ownerScope.cap(c.agent_id, cap) : cap);
    /** What the agent's links add to its key's rules, as a real call decides (mcp/tools.ts). */
    const linkRulesOf = (c: { agent_id: string | null }): Rule[] => (c.agent_id ? d.messaging.linkRules(c.agent_id) : []);
    // A task ceiling names the task (title, status, team and its originating owner, for the inspector) and how its owner is involved (via).
    // The team lets the console open the task: its route needs both the team and the task.
    const taskRef = (id: string | undefined) => {
      if (!id) return null;
      const t = db.prepare(`SELECT id, title, status, team_id, ${d.users.sql.taskOrigin('id')} o FROM tasks WHERE id=?`).get(id) as { id: string; title: string; status: string; team_id: string | null; o: string | null } | undefined;
      if (!t) return { id, title: null, status: null, team_id: null, origin_owner: null };
      return { id: t.id, title: t.title, status: t.status, team_id: t.team_id, origin_owner: t.o && d.ownerScope ? d.ownerScope.label(t.o) : null };
    };
    function inspection(c: Credential, appKey: Credential | null) {
      d.moduleSwitch?.ensureTools();
      const rules = keys.rulesFor(c.id);
      let linked: Rule[] | undefined, off: Set<string> | undefined, teamOff: Set<string> | undefined, assistant: boolean | undefined;
      const unavailable = (name: string, tokenless: boolean) => {
        off ??= modules.offTools();
        if (off.has(name)) return true;
        if (tokenless || !c.agent_id) return false;
        teamOff ??= modules.offToolsForAgent(c.agent_id);
        return teamOff.has(name);
      };
      const cap = withCeilings(c, appKey ? keys.rulesFor(appKey.id) : []);
      const check = (action: string, resource: string) => inspectPermission(action, resource, {
        rules, cap, withLinks: () => linked ??= [...rules, ...linkRulesOf(c)], agentId: c.agent_id, machineId: appKey?.machine_id ?? null,
        modules, unavailable, teams: d.teams, lockdown: d.phase5.lockdown, offersAssistant: () => assistant ??= !!c.agent_id && !!d.assistant?.offers(c.agent_id),
      });
      return { rules, cap, check };
    }
    /**
     * A session key's key prompt (docs/onboarding.md#key-prompts-a-new-rotated-or-reissued-session-key). A known PC gets a
     * single-use pickup code and the key's secret is made at pickup, so it never leaves the hub here; a free key with no PC
     * gets its raw key, the one accepted exception. `handoff` is the prompt text, for the screens that only show text.
     */
    function keyPrompt(r: { credential: Credential; secret: string }, reason: 'new' | 'rotated' | 'reissued', _a: Actor) {
      const t = keys.keyTarget(r.credential.id), c = keys.credential(r.credential.id)!;
      const agent = keys.agent(c.agent_id!)?.label ?? c.label;
      // The login and work-loop tools every session has are left out: the line says what the rules decide, for this key on
      // the PC it is sent to, the way a real call decides (mcp/tools.ts): the key's rules with its temporary grants, capped by
      // that PC's app key (the client's, else the newest active one) with the owner ceilings. task_list is decided the same
      // way: team rules give it, so a team member that a deny rule or the app key refuses is not told it has it.
      const capApp = t.pc ? db.prepare(`SELECT id FROM credentials WHERE kind='app_key' AND machine_id=? AND status='active' AND (expires_at IS NULL OR expires_at>?)
        ORDER BY (app_name=?) DESC, created_at DESC LIMIT 1`).get(t.pc.id, Date.now(), t.client_app ?? '') as { id: string } | undefined : undefined;
      const { check } = inspection(c, capApp ? keys.credential(capApp.id) ?? null : null);
      const tools = toolsLine([...defaultTools, ...grantedTools, 'task_list'].map((tool) => ({ tool,
        allowed: check('tool.invoke', `tool:${tool}`).allowed })));
      const text = secretPrompt({ secret: r.secret, agent, tools, reason });
      return { key: view(c), secret: r.secret, prompt: { text, mode: 'secret' as const, pc: null, session_var: t.session_var, client: clientOf(t.client_app) }, handoff: text };
    }
    const ceilingsView = (cap: Cap) => cap.owners ? cap.owners.map((l) => ({ owner_id: l.owner, owner: l.label, basis: l.basis, task_id: l.task ?? null, task: taskRef(l.task), via: l.via ?? null, allows: l.rules.filter((r) => r.effect === 'allow').map((r) => ({ actions: r.actions, resource: r.resource })), denies: l.rules.filter((r) => r.effect === 'deny').map((r) => ({ actions: r.actions, resource: r.resource })) })) : null;
    api.get('/api/keys/:id/effective', async (req) => {
      const c = cred(idOf(req));
      const q = req.query as { app_key_id?: string };
      const capCred = q.app_key_id ? cred(q.app_key_id) : null;
      const { rules, cap, check } = inspection(c, capCred);
      const tools = [...(modules.mcpTools?.names ?? [])].map((tool) => {
        const { allowed, reason, source } = check('tool.invoke', `tool:${tool}`);
        return { tool, allowed, reason, source };
      });
      const folders = (await vault.list([])).filter((e) => e.type === 'folder').map((e) => ({
        path: e.path, list: canReach(rules, cap, 'fs.list', e.path), read: canReach(rules, cap, 'fs.read', e.path),
      }));
      const root = `/${vault.alias}`;
      return { rules: currentRules(rules), app_key_cap: currentRules(cap), owner_ceilings: ceilingsView(cap), tools, folders, root: { path: root, list: canReach(rules, cap, 'fs.list', root), read: canReach(rules, cap, 'fs.read', root) } };
    });

    api.post('/api/simulate', async (req) => {
      const b = body(z.object({ credential_id: z.string(), app_credential_id: z.string().nullable().optional(), action: z.string(), resource: z.string() }), req);
      const c = cred(b.credential_id), app = b.app_credential_id ? cred(b.app_credential_id) : null;
      const resource = withSlash(b.resource);
      try { parseResource(resource); } catch (e) { throw new KeyError('invalid_argument', (e as Error).message); }
      assertKnownActions([b.action], (message) => new KeyError('invalid_argument', message));
      const { cap, check } = inspection(c, app);
      const decision = check(b.action, resource);
      return { decision: 'owner' in decision && decision.owner ? { ...decision, owner: { owner_id: decision.owner.owner, owner: decision.owner.label, basis: decision.owner.basis, task: taskRef(decision.owner.task), via: decision.owner.via ?? null } } : decision, owner_ceilings: ceilingsView(cap) };
    });

    registerPhase2(api, { db, keys, setup: d.setup, links: d.links, chiefOfStaff: d.chiefOfStaff, config, audit, connector: d.connector,
      recruitPlacementReady: id => d.onboarding?.recruitPlacementReady(id) ?? false }, actor);
    d.projectRepositories?.registerAdmin(api);
    if (d.connector) registerConnectorApi(api, { keys, connector: d.connector, messaging: d.messaging, hubReleases: d.hubReleases ?? null, machineWork: d.teams.machineWork ?? null }, actor);
    registerPhase3(api, { db, keys, messaging: d.messaging }, actor);
    registerVaultAccess(api, { db, keys, vault, ...(d.ownerScope ? { ownerScope: d.ownerScope } : {}), ...(d.vaultSync ? { vaultSync: d.vaultSync } : {}), teams: d.teams });
    registerVaultPathRule(api, { keys, vault, ...(d.vaultSync ? { vaultSync: d.vaultSync } : {}) }, actor);
    registerKnowledgeIdentity(api, db, d.store, modules, audit);
    registerKnowledgeCitations(api, db, vault, d.store, modules, config.publicUrl);
    const knowledge = new TaskKnowledge(db, vault, d.store, d.decisions, d.teams, () => modules.isOn('vault'),
      route => users.readyRoutes.has(route), agentId => {
        d.moduleSwitch?.ensureTools();
        return modules.mcpTools ? knowledgeSessions(db, keys, agentId, inspection) : null;
      });
    registerTeams(api, { db, keys, knowledge, teams: d.teams, decisions:d.decisions, requests: d.requests, connector: d.connector, approvals: d.approvals, openPart: (id, a, o) => { d.blueprint.openTeamPart(id, { kind: 'operator', id: a.id }, o); }, waitingOf: d.connector ? (ids) => d.connector!.waitingFor(ids) : undefined, setupOf: (id) => d.onboarding.setupOfTeam(id), attachments: d.taskAttachments, teamStart: d.connector ? new TeamStart(d.teams, keys, d.connector, audit) : undefined }, actor);
    if (d.taskAttachments) registerAttachmentApi(api, { knowledge, attachments: d.taskAttachments, store: d.store, teams: d.teams, approvals: d.approvals, audit }, actor);
    registerWorkFeed(api, { db });
    registerPhase5(api, { db, keys, audit, vault, approvals: d.approvals, ...d.phase5 }, actor);
    registerResetApi(api, { db, audit, config, loginLimit, users, maintenance: d.phase5.maintenance, modules: d.modules?.all }, actor);
    if (d.phase5.maintenance.health) registerDbHealthApi(api, { db, audit, loginLimit, users, health: d.phase5.maintenance.health }, actor);
    if (d.moduleSwitch) registerModulesApi(api, { db, audit, loginLimit, users, moduleSwitch: d.moduleSwitch, ...(d.modules?.teamModules ? { teamModules: d.modules.teamModules } : {}) }, actor);
    if (config.demoMode && d.demo) registerDemoApi(api, { demo: d.demo, audit, moduleSwitch: d.moduleSwitch }, actor);
    registerTelemetryApi(api, { db, audit, ...(d.connector ? { connector: d.connector } : {}) }, actor);
    registerDirectivesApi(api, { directives: d.directives }, actor);
    if (d.library) registerLibraryApi(api, { library: d.library }, actor);
    registerOnboardingApi(api, { keys, onboarding: d.onboarding, files: d.clientFiles, config, connector: d.connector, relays: d.relays, hubCertificate: d.hubCertificate, hubReleases: d.hubReleases ?? null, releases: d.releaseCache ?? null }, actor);
    if (d.relays) registerRelayApi(api, { relays: d.relays }, actor);
    if (d.checkouts && d.checkoutKeys) registerCheckoutApi(api, { checkouts: d.checkouts, checkoutKeys: d.checkoutKeys, packs: d.packs, delegations: d.delegations, teams: d.teams, label: (a) => keys.agent(a)?.label ?? a,
      restoreNow: d.connector ? (id, who) => d.connector!.restoreIfOneDestination(id, who) : undefined,
      pcOnline: d.connector ? (m) => { const s = d.connector!.status(m); return s.last_check_in_at === null ? null : s.online; } : undefined,
      pcName: (m) => keys.machine(m)?.name ?? null,
      pcs: () => {
        const enrolled = d.onboarding.pcKeyMachines();
        return keys.machines().filter((m) => m.status === 'active')
          .map((m) => ({ id: m.id, name: m.name, enrolled: enrolled.has(m.id) }));
      },
      pcProfiles: d.connector ? (m) => d.connector!.profilesOf(m) : undefined,
      agentProfile: d.connector ? (a) => { const p = d.connector!.agentProfile(a); return p && 'name' in p ? p.name : null; } : undefined,
      agentProvider: (a) => { const c = keys.agent(a)?.client; return c === 'codex' ? 'codex' : c === 'hermes' ? 'hermes' : 'claude_code'; },
      stale: new StaleAgents(db, keys, audit), releasesOf: d.connector ? (id) => d.connector!.releasesOf(id) : undefined, restoreNotesOf: d.connector ? (id) => d.connector!.restoreNotesOf(id) : undefined }, actor);
    registerDecisionsApi(api, { db, decisions: d.decisions, teams: d.teams, vault, approvals: d.approvals, blueprint: d.blueprint, keys, attachments: d.taskAttachments, store: d.store }, actor);
    if (d.requests) registerRequestsApi(api, { requests: d.requests, connector: d.connector }, actor);
    // Every module's routes (src/modules), inside this scoped plugin, after every hook above; the gate answers for those off.
    const moduleKit = { api, d: { ...d, bpRouting }, actor };
    modules.adminRoutes(moduleKit, 'builtin');

    // ───── templates ─────
    api.get('/api/templates', async () => ({ templates: keys.templates() }));
    api.post('/api/templates', async (req) => {
      const b = body(z.object({ name: z.string().min(1).max(60), description: z.string().nullable().optional(), rules: z.array(ruleSchema) }), req);
      return { id: keys.createTemplate(b.name, b.description ?? null, checkRules(b.rules), actor(req)) };
    });

    // ───── audit ─────
    const limit = (req: FastifyRequest, max = 200) => Math.min(max, Math.max(1, Number((req.query as { limit?: string }).limit ?? 200) || 200));
    // The old list forms (no window, cursor or filters) answer at most OLD_LOG_LIMIT rows until they are removed
    // (docs/operations.md, "Audit browsing").
    const OLD_LOG_LIMIT = 100;
    api.get('/api/audit', async (req) => {
      // target: one object's rows. actor: what one console user did; the account module may narrow it further (People.auditFilter).
      const q = req.query as { target?: string; actor?: string } & Record<string, unknown>;
      const where: string[] = [], args: string[] = [];
      if (q.target) { where.push('target_id=?'); args.push(q.target); }
      // actor=assistant: what the Assistant did for the operator (docs/assistant.md, "Audit").
      if (q.actor === 'assistant') where.push("json_extract(details,'$.on_behalf_of')='operator'");
      const person = q.actor === 'assistant' ? undefined : q.actor;
      const filter = d.additionalAccounts?.() ? users.auditFilter(person, q) : null;
      if (person && !filter) throw new KeyError('denied', 'Per-account audit filters are unavailable.');
      if (filter) { where.push(...filter.where); args.push(...filter.args); }
      if (modernLogQuery(q)) {
        const page = await readLog(db, 'audit', q, { audit: where.map((sql) => ({ sql, args: args.splice(0, (sql.match(/\?/g) ?? []).length) })) });
        return { events: page.rows.map((row) => row.value), ...page };
      }
      return { events: db.prepare(`SELECT * FROM audit_events${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, limit(req, OLD_LOG_LIMIT)) };
    });
    api.get('/api/audit/summary', async (req) => {
      const q = req.query as Record<string, unknown>;
      const counted = summary(db, 'audit', q);
      const own = d.additionalAccounts?.() ? users.auditFilter(undefined, q) : null;
      return own?.where.length ? { ...counted, unavailable: 'Counts are not kept for this filter. The list below is complete.' } : counted;
    });
    /**
     * A denied call stays denied in the record, but the console should not present it as an open problem once the
     * access was granted. For denied calls on a vault path (the hub logged the refused action and path), re-check
     * that action against the key's current rules and app key cap: now_allowed says it would pass today, and
     * access_changed_at is when the key's rules last changed (or a temporary grant was made).
     */
    const nowAllowed = (rows: Record<string, unknown>[]) => {
      const ev = db.prepare("SELECT action, path FROM resource_access_events WHERE credential_id=? AND decision='deny' AND created_at BETWEEN ? AND ? ORDER BY ABS(created_at-?) LIMIT 1");
      const checks = new Map<string, ReturnType<typeof inspection>>(), changedOf = new Map<string, number | null>();
      const changed = (credId: string) => {
        if (!changedOf.has(credId)) {
          const c = keys.credential(credId);
          const pv = c ? (db.prepare('SELECT MAX(created_at) t FROM policy_versions WHERE policy_id=?').get(c.policy_id) as { t: number | null }).t : null;
          const tg = (db.prepare('SELECT MAX(created_at) t FROM temporary_grants WHERE credential_id=? AND revoked_at IS NULL').get(credId) as { t: number | null }).t;
          changedOf.set(credId, Math.max(pv ?? 0, tg ?? 0) || null);
        }
        return changedOf.get(credId)!;
      };
      return rows.map((r) => {
        if (r.result !== 'denied' || r.error_code === 'paused' || r.error_code === 'lockdown' || typeof r.credential_id !== 'string') return r;

        const at = Number(r.created_at), e = ev.get(r.credential_id, at - 5000, at + 5000, at) as { action: string; path: string } | undefined;
        if (!e || !e.path.startsWith('/')) return r;
        const c = keys.credential(r.credential_id);
        const appKey = typeof r.app_credential_id === 'string' ? keys.credential(r.app_credential_id) : null;
        if (!c || keys.effectiveStatus(c) !== 'active' || (r.app_credential_id && (!appKey || keys.effectiveStatus(appKey) !== 'active'))) return { ...r, now_allowed: false };
        const pair = `${c.id}/${appKey?.id ?? ''}`;
        if (!checks.has(pair)) checks.set(pair, inspection(c, appKey));
        const ok = checks.get(pair)!.check(e.action, `path:${e.path}`).allowed;
        return { ...r, now_allowed: ok, denied_action: e.action, denied_path: e.path, ...(ok ? { access_changed_at: changed(r.credential_id) } : {}) };
      });
    };
    api.get('/api/invocations', async (req) => {
      const q = req.query as { credential?: string; since?: string };
      if (modernLogQuery(q)) {

        const page = await readLog(db, 'calls', q, { enrich: (rows) => nowAllowed(rows) as EventRow[] });
        return { invocations: page.rows.map((row) => row.value), ...page };
      }
      const since = Number(q.since ?? 0) || 0, n = limit(req, OLD_LOG_LIMIT);
      const rows = q.credential
        ? db.prepare('SELECT * FROM tool_invocations WHERE credential_id=? AND created_at>=? UNION SELECT * FROM tool_invocations WHERE app_credential_id=? AND created_at>=? ORDER BY created_at DESC LIMIT ?').all(q.credential, since, q.credential, since, n)
        : db.prepare('SELECT * FROM tool_invocations WHERE created_at>=? ORDER BY created_at DESC LIMIT ?').all(since, n);
      return { invocations: nowAllowed(rows as Record<string, unknown>[]) };
    });
    // Failures leave out denied calls that would pass today, as the list does (nowAllowed above).
    api.get('/api/invocations/summary', async (req) => summary(db, 'calls', req.query, { enrich: (rows) => nowAllowed(rows) as EventRow[] }));
    api.get('/api/invocations/export', async (req, reply) => {
      const query = req.query as Record<string, string | undefined>;
      const includeContent = z.enum(['metadata', 'content']).default('metadata').parse(query.include) === 'content';
      return sendLogExport(reply,'calls',query.format,(cursor,limit) => readLog(db, 'calls', { ...query, fold:'0', cursor, limit }, { enrich: (rows) => nowAllowed(rows) as EventRow[] }),query.cursor,
        (sent) => audit.event(actor(req),'audit.export',null,{ log:'calls',format:query.format ?? 'json',content_included:includeContent,...exportScope(query),...sent }),
        includeContent);
    });
    api.get('/api/alerts', async (req) => {
      const { credential: c, status } = req.query as { credential?: string; status?: string };
      const rows = db.prepare(`SELECT a.*, t.team_id AS task_team_id FROM security_alerts a
        LEFT JOIN tasks t ON t.id=a.subject AND a.type IN ('task_blocked','task_overdue','task_withdrawn','checkpoint')
        WHERE (? IS NULL OR a.subject=?) AND (? IS NULL OR a.status=?) ORDER BY a.created_at DESC LIMIT ?`)
        .all(c ?? null, c ?? null, status ?? null, status ?? null, limit(req));
      return { alerts: rows };
    });
    // Last: a folder module's routes, after every route of core's.
    modules.adminRoutes(moduleKit, 'folder');
  });
  return routes;
}
