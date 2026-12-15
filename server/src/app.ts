import { readFileSync, readdirSync } from 'node:fs';
import { NOT_FOUND_PAGE, wantsPage } from './notFound.js';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import Fastify, { type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import { PublicLimiter, publicBucket, limitAddress } from './util/publicLimit.js';
import { ZodError } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Config } from './config.js';
import { migrateModule, openDb, type Db } from './db/db.js';
import { RateLimit } from './db/rateLimit.js';
import { AuditRollup } from './audit/rollup.js';
import { Audit } from './audit/audit.js';
import { Keys, KeyError, StatusError } from './keys/keys.js';
import { requestSource } from './keys/requestSource.js';
import { Handovers } from './keys/handover.js';
import { LeakGuard, type KeyKind } from './guard/leakGuard.js';
import { issuedAmongFor } from './guard/issuedAmong.js';
import { Vault, VaultError } from './vault/vault.js';
import { VaultStore, MAX_CONTENT } from './vault/store.js';
import { builtinTemplates } from './policy/catalogue.js';
import { buildMcpServer, removedToolAnswer, compactHeader, clientHint, toolsDigest } from './mcp/tools.js';
import { Setup } from './setup/setup.js';
import { Links } from './links/links.js';
import { ChiefOfStaff } from './links/chiefOfStaff.js';
import { OwnerScope } from './policy/ownerScope.js';
import { Delegations } from './checkout/delegate.js';
import { Messaging } from './messaging/messaging.js';
import { Teams } from './teams/teams.js';
import { DELIVERY_REASONS, type DeliveryReason } from './teams/turns.js';
import { Blueprint } from './blueprint/blueprint.js';
import { BlueprintViews } from './blueprint/views.js';
import { registerBridge } from './bridge/http.js';
import { Connector } from './connector/connector.js';
import { deliveryWhy, pcOnline } from './connector/deliveryWhy.js';
import { registerConnector } from './connector/http.js';
import { VaultSync } from './vaultsync/vaultSync.js';
import { Relays, RELAY_SECRET_HEADER, RELAY_CLIENT_HEADER, clientAddress } from './relay/relays.js';
import { Shares } from './shares/shares.js';
import { TaskAttachments, ATTACH_LIMITS } from './shares/taskAttachments.js';
import { Channels } from './channels/channels.js';
import { Access } from './access/access.js';
import { Lockdown } from './safety/lockdown.js';
import { Alerts, DEFAULT_ALERT_OPTS } from './safety/alerts.js';
import { Maintenance, DEFAULT_RETENTION } from './safety/retention.js';
import { DbHealth } from './safety/dbHealth.js';
import { CuratorWakes } from './graph/curatorWake.js';
import { Graph } from './graph/graph.js';
import { Feedback } from './feedback/feedback.js';
import { TaskQuestions, QUESTION_NOTICE } from './teams/taskQuestions.js';
import { Decisions } from './teams/decisions.js';
import { Requests } from './teams/requests.js';
import { BRIEF_EVENTS, Library } from './library/library.js';
import { Directives } from './directives/directives.js';
import { AssistantService } from './assistant/service.js';
import { ProjectRepositories } from './repository/repositories.js';
import { bootstrapAdmin, registerAdminApi } from './admin/api.js';
import { bindApprovals, bindPeople, OperatorPeople } from './modules/people.js';
import { BpRouting } from './admin/bpRouting.js';
import { loadBlueprintLimits } from './admin/blueprintApi.js';
import { Onboarding, CODE_PREFIX } from './onboarding/onboarding.js';
import { hmacHex } from './util/crypto.js';
import { Checkouts } from './checkout/checkout.js';
import { CheckoutKeys } from './checkout/render.js';
import { TransferPacks } from './checkout/packs.js';
import { Mirror } from './mirror/mirror.js';
import { MIRROR_FOLDER } from './mirror/folder.js';
import { setReserved } from './policy/engine.js';
import { BUILTIN_MODULES } from './modules/builtin.js';
import { devModules, loadModules } from './modules/loader.js';
import { checkModuleData, checkParkedData, ModuleDataError, recordModuleTables, retainedModules } from './modules/moduleData.js';
import { ModuleRegistry, moduleOff, type ModuleId, type ModuleManifest, type RefusedModule } from './modules/registry.js';
import { hasOtherAccounts } from './admin/operatorSeat.js';
import { ModuleSwitch, storedModules } from './modules/switch.js';
import { TeamModules } from './modules/teamModules.js';
import { NO_BLUEPRINT_FOR_TEAMS, NO_BLUEPRINT_FOR_DECISIONS, optionalModulePorts, retainedPcReference, switched } from './modules/fallbacks.js';
import { ClientFiles, clientDirNote, clientDirProblem, findClientDir, hasReleaseFiles, registerOnboarding } from './onboarding/http.js';
import { HubCertificate } from './connector/hubCertificate.js';
import { ReleaseWatch } from './connector/releaseWatch.js';
import { ReleaseCache } from './connector/releaseCache.js';
import { HubReleases } from './connector/hubReleases.js';
import { MachineWork } from './teams/machineWork.js';
import { HUB_VERSION } from './version.js';

/** The body limit of the /mcp route: the vault's 2 MiB text limit plus 64 KiB for the JSON around it (the figure docs/relay.md gives for the largest body a hub route takes). */
const MCP_BODY_LIMIT = MAX_CONTENT + 64 * 1024;

const STATUS: Record<string, number> = { not_found: 404, module_disabled: 404, conflict: 409, already_clear: 409, lockdown: 423, too_large: 413, binary: 400, patch_failed: 409, invalid_state: 409, paused: 409, invalid_argument: 400, invalid_path: 400, denied: 404, walled_part: 403, gone: 410, admin_only: 403, totp_required: 403, export_denied: 403, read_only: 403, board_denied: 403, budget_denied: 403, operator_only: 403,
  checkout_open: 409, checkpoint_incomplete: 409, handout_consumed: 409, handout_changed: 409, repo_no_remote: 409, unmerged_work: 409, restore_unavailable: 409, scan_pending: 409, rate_limited: 429, backup_failed: 500,
  // Delegate one agent (docs/checkout.md §9 F1).
  checkout_conflict: 409, not_stale: 409, same_place: 409, mixed_sources: 409, source_offline: 409, pc_unknown: 409, repo_needed: 409, data_to_codex: 409, connector_too_old: 409, pack_pending: 409, only_coordinator: 409, no_project: 409, not_ready: 409, prompt_in_use: 409, pc_not_confirmed: 409, agent_away: 409,
  // A connector release the hub checked and refused (docs/connector.md, "Releases on the hub").
  release_refused: 409 };

/**
 * Where KaTeX lives: the copy Mermaid depends on, resolved through Mermaid (not through npm's hoisting), and the font
 * file names it ships, the only ones /vendor/katex/fonts/ serves. null when Mermaid or its KaTeX is missing.
 */
export function katexFiles(): { dist: string; version: string; fonts: Set<string> } | null {
  try {
    const viaMermaid = createRequire(createRequire(import.meta.url).resolve('mermaid/package.json'));
    const pkg = viaMermaid.resolve('katex/package.json'), dist = join(dirname(pkg), 'dist');
    const fonts = new Set(readdirSync(join(dist, 'fonts')).filter((n) => /^KaTeX_[A-Za-z0-9]+-[A-Za-z]+\.(woff2|woff|ttf)$/.test(n)));
    return { dist, version: (JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version, fonts };
  } catch { return null; }
}

/**
 * The files of PDF.js the hub serves under /vendor/pdfjs/ (the Vault's PDF viewer, docs/vault.md): the library, its worker,
 * and the data files it fetches (standard fonts, character maps, colour profiles, image decoders), by exact name. The
 * scripting sandbox (quickjs) is left out: the viewer never runs a PDF's scripts. null when pdfjs-dist is missing.
 */
export function pdfjsFiles(): Map<string, string> | null {
  try {
    const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    const files = new Map<string, string>([['pdf.min.mjs', join(root, 'build', 'pdf.min.mjs')], ['pdf.worker.min.mjs', join(root, 'build', 'pdf.worker.min.mjs')]]);
    const dirs: [string, RegExp][] = [['standard_fonts', /^[A-Za-z0-9_-]+\.(pfb|ttf)$/], ['cmaps', /^[A-Za-z0-9_.-]+\.bcmap$/], ['iccs', /^[A-Za-z0-9_-]+\.icc$/], ['wasm', /^(openjpeg|jbig2|qcms)[a-z0-9_]*\.(wasm|js)$/]];
    for (const [dir, re] of dirs) for (const n of readdirSync(join(root, dir))) if (re.test(n)) files.set(`${dir}/${n}`, join(root, dir, n));
    return files;
  } catch { return null; }
}

export async function buildApp(config: Config, extras: { demo?: import('./demo/demo.js').DemoController; /** Tests only: override the registered modules and their on/off states. */ modules?: import('./modules/registry.js').ModuleRegistry; /** Tests only: the fetch the hub gets its connector release copy with (default: GitHub). */ releaseFetch?: import('./connector/releaseCache.js').BinFetch } = {}) {
  // Modules from the protected folder, when one is configured (docs/architecture.md, "Loading from a folder"). What goes
  // wrong in one of them is logged: to the server's log once there is one.
  let moduleError = (message: string) => console.error(message);
  // A developer's opt-in to load folder modules without the owner and write checks: only on a hub that listens on loopback.
  const dev = config.modulesDir && !extras.modules ? devModules(config.modulesUnsafeDev, config.host) : null;
  if (dev) console.warn(dev.line);
  const folder = config.modulesDir && !extras.modules ? await loadModules(config.modulesDir, { builtins: BUILTIN_MODULES, unsafeDev: dev?.on ?? false,
    never: [config.dataDir, config.vaultDir, config.backupDir ?? join(config.dataDir, 'backups')], onError: (message) => moduleError(message) }) : null;
  const allModules = extras.modules?.all ?? [...BUILTIN_MODULES, ...(folder?.modules ?? [])];
  // The modules the hub goes on without although the database holds their data (--without <module>).
  const without = new Set<string>();
  const moduleData = (db: Db, loaded: readonly ModuleManifest[], refused: readonly RefusedModule[] | undefined, log?: (line: string) => void) => {
    for (const module of checkModuleData(db, loaded, { modulesDir: config.modulesDir, without: config.withoutModules, refused })) without.add(module.id);
    for (const module of checkParkedData(db, loaded, { modulesDir: config.modulesDir, without: config.withoutModules, refused, log })) without.add(module.id);
  };
  const db = openDb(config.dbFile, (db) => {
    moduleData(db, allModules, extras.modules?.refused ?? folder?.refused); // before any migration: a refused start changes nothing
  });
  // Again after core migrated: a core migration may have parked values for a module that is not loaded (module_parking).
  // Parked module switches never hold the start; they are logged once, here.
  try { moduleData(db, allModules, extras.modules?.refused ?? folder?.refused, (line) => console.log(line)); }
  catch (error) { db.close(); throw error; }
  // The module registry (src/modules): each module is on unless an administrator switched it off (hub_modules).
  // It drives the agent tools, the admin and hub routes, the console nav and the background jobs; core reaches a module
  // through a null fallback while it is off.
  const modules = extras.modules ?? new ModuleRegistry(allModules, storedModules(db, allModules), folder ?? {});
  try {
    for (const module of modules.all) {
      if (module.migrationDirectory) migrateModule(db, module.id, module.migrationDirectory, module.migrations);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const audit = new Audit(db);
  // Accounts besides the operator's are held by core's own table, so they are checked apart from the module's tables.
  // A loaded account module is enough, on or off: switched off, only the operator can sign in until it is on again.
  if (hasOtherAccounts(db) && !modules.all.some((entry) => entry.accounts)) {
    if (!config.withoutModules?.includes('users')) {
      db.close();
      throw new ModuleDataError([{ id: 'users', name: 'Users' }], [], { modulesDir: config.modulesDir, refused: modules.refused });
    }
    without.add('users');
  }
  const auditRollup = new AuditRollup(db);
  const keys = new Keys(db, config.pepper, audit);
  // Key handovers (docs/onboarding.md#key-handover-a-rotated-key-or-a-recruit-reaches-a-connector-pc): sets keys.handoverCancel.
  const handovers = new Handovers(db, keys, audit);
  const vault = new Vault(config.vaultDir, config.vaultAlias);
  const store = new VaultStore(db, vault, audit, config.dataDir);
  // The vault folder "99 Conclave/" (docs/vault.md): only the hub writes it; agent walks (search, backlinks) skip it.
  setReserved([`/${vault.alias}/${MIRROR_FOLDER}`]);
  vault.agentSkip = [[MIRROR_FOLDER]];
  store.start({ scanSeconds: config.vaultScanSeconds ?? 60, watch: config.vaultWatch !== false });
  const relays = new Relays(db, config.pepper, audit);
  // A pairing code counts as issued when it is one of the hub's own codes, used or not (docs/onboarding.md#the-code).
  const isIssued = (k: KeyKind, id: string, s: string) => (k === 'rly' ? relays.isIssued(id, s) : k === 'pair' ? !!db.prepare('SELECT 1 x FROM enrolment_codes WHERE verifier=?').get(hmacHex(config.pepper, `${CODE_PREFIX}${s}`)) : keys.isIssued(k, id, s));
  const guard = new LeakGuard({ isIssued, issuedAmong: issuedAmongFor(db, config.pepper, CODE_PREFIX) });
  const loginLimit = new RateLimit(db, 10, 10 * 60 * 1000);
  const setup = new Setup(db, config.pepper, audit, keys, config.publicUrl, config.bridgeFile);
  const links = new Links(db, keys, audit);
  const connector = new Connector(db, keys, audit, config.pepper, config.connectorPrices ?? {});
  const pcStorage = () => modules.all.flatMap((module) => module.pcStorage ? [module.pcStorage] : []);
  const retainedPc = retainedPcReference(db, 'check_from_pc_id');
  connector.restrictsConnector = (id) => pcStorage().some((entry) => entry.restrictsConnector?.(db, id)) || retainedPc(id);
  connector.guard = guard;
  connector.contrib = modules.contributions;
  connector.handovers = handovers;
  handovers.hint = (pc) => connector.streams.handovers(pc);
  // Delivery (docs/connector.md, "Delivery orders"): a notice that needs a turn makes one order for its agent's PC; a closed access closes the stream.
  // The connector's result for a delivery order reaches the items: a task's open turn, and the agent's answered decisions (docs/connector.md, "Delivery orders").
  connector.onDelivery = (agentId, items, o) => {
    const now = Date.now();
    for (const i of items) {
      if (i.task && (!i.turn || teams.turns.current(i.task)?.id === i.turn)) {
        if (o.delivered) teams.turns.delivered(i.task, agentId, now);
        else if (o.reason && (DELIVERY_REASONS as readonly string[]).includes(o.reason)) teams.turns.undelivered(i.task, agentId, o.reason as DeliveryReason);
      }
      // What the notice's module does with the result (an operator's message in an idea: its status line).
      connector.contrib.notices.get(i.notice)?.delivered?.({ db, now }, agentId, o);
      if (i.notice === QUESTION_NOTICE) taskQuestions.delivered(agentId, !!o.delivered, o.delivered ? null : (o.reason ?? null), now);
      if (i.notice === 'decision' && o.delivered) db.prepare("UPDATE decisions SET delivered_at=? WHERE agent_id=? AND status='answered' AND delivered_at IS NULL").run(now, agentId);
    }
  };
  keys.onNotice = (agentId, kind, ref, team) => {
    // Completion asks for a request reply, not another turn on the finished task.
    const completion = kind === 'request_completion';
    const task = !completion && ref?.kind === 'task' ? ref.id : undefined;
    const request = ref?.kind === 'request' ? { id: ref.id, attempt: Number(ref.state ?? 0) } : completion && ref?.kind === 'task'
      ? db.prepare('SELECT r.id, COALESCE(r.reopened_at,0) attempt FROM requests r JOIN tasks t ON t.request_id=r.id WHERE t.id=?')
        .get(ref.id) as { id: string; attempt: number } | undefined
      : undefined;
    // Walkthrough wakes use the planning order, which authorizes reading a done task without a live turn.
    const planning = kind === 'task_architecture' || kind === 'challenge_update';
    connector.deliver(agentId, { notice: completion ? 'request' : planning ? 'plan_request' : kind, task, team, request });
  };
  keys.onAccessEnded = (e) => { if (e.machine) connector.accessEnded(e.machine); if (e.credential) connector.streams.closeCredential(e.credential); };
  const messaging = new Messaging(db, keys, links);
  // Owner enforcement (docs/authorization.md#owner-enforcement): no ceiling while the setting is off.
  const accountProviders = modules.all.filter((module) => module.accounts);
  const accountModule = accountProviders.length === 1 ? accountProviders[0] : undefined;
  if (accountProviders.length > 1) moduleError('Only one module that provides accounts (such as Users) can be installed.');
  const providedAccounts = accountModule?.accounts?.({ db, audit });
  const validProvider = providedAccounts instanceof OperatorPeople;
  const users = validProvider ? providedAccounts : new OperatorPeople(db, audit);
  // Core reads account facts, owners and delegates through People (docs/modules.md, People), also where it holds only the database.
  bindPeople(db, users);
  const additionalAccounts = () => validProvider && modules.isOn(accountModule!.id);
  const ownerScope = new OwnerScope(db, vault.alias, additionalAccounts, users);
  keys.additionalAccounts = additionalAccounts;
  keys.ownerGrantSql = () => additionalAccounts() ? { grant: users.ownerGrantSql(), sql: users.sql } : undefined;
  // Vault sync (docs/vault-sync.md): the readers, the vault's change feed and the hint on the push stream.
  const vaultSync = new VaultSync(db, keys, audit, config.pepper, store, vault.alias);
  vaultSync.ownerScope = ownerScope;
  vaultSync.hintPc = (pc, reader) => connector.streams.hint(pc, reader);
  messaging.ownerScope = ownerScope;
  // A message with no sender agent (kind system, written by the hub for the operator) is never held back (docs/connector.md, "Delivery orders"): never held back; an agent's is L2 and capped.
  messaging.onSent = (m, to) => { for (const a of to) connector.deliver(a, { notice: 'message', from: m.sender_agent_id === null ? 'operator' : 'agent' }); };
  const teams = new Teams(db, keys, links, messaging, audit);
  teams.contrib = modules.contributions; // before refreshGrants: a role's tools come from the loaded modules too
  teams.vaultAlias = config.vaultAlias; // the folders every coordinator reads are path rules in this vault
  // The Chief of Staff (docs/authorization.md#chief-of-staff): its links follow every change to a team's members.
  const chiefOfStaff = new ChiefOfStaff(db, keys, links, ownerScope, audit);
  teams.onWired = () => chiefOfStaff.sync();
  // Reset (connector design 3c): a coordinator resets its own team's agents through the connector service, audited there.
  teams.onAgentReset = (agentId, actor) => connector.resetAgent(agentId, actor);
  connector.wakeHold = (agentId) => teams.dynamics.wakeHold(agentId);
  connector.moveOpen = (agentId) => teams.dynamics.moving(agentId);
  connector.pauseHold = (agentId, task, team) => teams.wakePaused(agentId, task, team);
  teams.onResumeWake = (agentId, items, team) => {
    for (const i of items) {
      if (i.notice !== 'request') connector.deliver(agentId, { ...i, team });
      else for (const r of requests.awaitingWake(agentId).filter((r) => r.team_id === team))
        connector.deliver(agentId, { notice: 'request', team, request: { id: r.id, attempt: r.reopened_at ?? 0 } });
    }
  };
  connector.turns = { held: (a) => teams.turns.held(a).map((h) => ({ task_id: h.task_id, phase: h.turn.phase })), open: (t) => teams.turns.current(t) !== null,
    delivered: (t, a) => teams.turns.delivered(t, a), refused: (t, a, turn, tool, cause, path) => teams.wakeAccessRefused(t, a, turn, tool, cause, path) };
  // Notices follow the owner, and an owner whose account ends tells their agents at once (docs/authorization.md#owner-enforcement).
  keys.noticeFilter = (agentId, ref) => ownerScope.maySeeNotice(agentId, ref);
  users.onOwnerAccess = (userId, why) => {
    if (!ownerScope.enforced()) return;
    const who = ownerScope.label(userId);
    const body = why === 'expired' || why === 'disabled'
      ? `Your owner ${who}'s console account ${why === 'expired' ? 'expired' : 'was disabled'}, so the rules you work under changed: until the administrator hands you on to another owner, you keep only the tools every session has.`
      : `Your owner ${who}'s console account ${why === 'enabled' ? 'was enabled again' : 'is active again (its expiry was lifted or moved later)'}, so the rules you work under changed: you work within ${who}'s grant again.`;
    for (const a of keys.ownedBy(userId).filter((x) => !x.archived)) keys.notify(a.id, 'permissions_changed', `${body} Call access_list to see what you may do now.`);
  };
  // Project blueprints (docs/blueprint.md): every team plans in its own part.
  const blueprint = new Blueprint(db);
  blueprint.additionalAccounts = additionalAccounts;
  blueprint.accountData = users;
  teams.additionalAccounts = additionalAccounts;
  teams.accountGrants = users.projectGrantRecords.bind(users);
  loadBlueprintLimits(db, blueprint); // the operator's limits (Settings, docs/blueprint.md §6)
  teams.refreshGrants(); // teams created before an added coordinator action or tool get it on start
  chiefOfStaff.sync(); // and the Chief of Staff's links match the teams as they are now
  // The sweep: alerts whose proposal, request or task was decided while nothing closed them. It includes task_overdue, so
  // after migration 0107 the overdue alerts of tasks that are now queued (no deadline) close on the first start.
  audit.settle();
  const shares = new Shares(db, keys, messaging, teams, store);
  // A new team gets its project at once, so bp_* work from the start (docs/blueprint.md §3); a submitted share is checked (F-19).
  teams.onTeamCreated = (teamId) => { blueprint.ensureTeamProject(teamId, { kind: 'system', id: null }); };
  teams.onTeamInProject = (teamId, projectId) => { blueprint.joinNewTeam(teamId, projectId); };
  teams.blueprint = switched(modules, 'blueprint', blueprint, NO_BLUEPRINT_FOR_TEAMS); // status and plan requests are opened by the blueprint
  blueprint.onProposalClosed = (teamId, proposalId, status) => teams.settlePendingRefs(teamId, proposalId, status);
  blueprint.onKeysAdded = (projectId, keys) => teams.pendingRefsLive(projectId, keys);
  teams.checkShare = (agentId, shareId, version) => shares.checkSubmitted(agentId, shareId, version);
  if (config.shareBytesPerHour) shares.bytesPerHour = config.shareBytesPerHour;
  // Task attachments: hub-made shares bound to a task, read under the task rule (docs/specification.md, Tasks).
  const taskAttachments = new TaskAttachments(db, shares, teams, audit, store);
  // What a task names that its reviewer cannot read under the hub's rules: the submitted share and the brief and
  // submission files. Empty when everything opens, so a request for changes "evidence unreadable" counts as usual.
  teams.unreadableEvidence = (t, agentId) => {
    const out: string[] = [];
    if (t.share_id) { const sh = shares.share(t.share_id); if (!sh || !shares.canAccess(sh, agentId)) out.push(`the submitted share ${sh?.name ?? t.share_id}`); }
    for (const role of ['brief', 'submission'] as const) {
      const set = taskAttachments.setOf(t.id, role);
      if (set && set.status !== 'revoked' && !taskAttachments.canRead(set, agentId)) out.push(`the ${role} files`);
    }
    return out;
  };
  const channels = new Channels(db, keys, teams, setup, store, vault, shares, guard, audit, {
    inlineMax: config.channelInlineMax ?? 1024 * 1024, bridgeMax: config.channelBridgeMax ?? 20 * 1024 ** 3, perKey: config.channelPerKey ?? 4, global: config.channelGlobal ?? 32,
    bytesPerHour: config.channelBytesPerHour ?? 50 * 1024 ** 3, bufferBytes: config.channelBufferBytes ?? 8 * 1024 * 1024, tmpDir: join(config.dataDir, 'tmp'), expireMs: 10 * 60_000, idleMs: config.channelIdleMs ?? 2 * 3600_000,
  });
  channels.ownerScope = ownerScope;
  channels.peerAllows = (agentId, action, resource) => messaging.agentAllows(agentId, action, resource);
  // The connector's service carries an enrolled PC's transfers; task files from the PC land through TaskAttachments (docs/transfers.md).
  channels.connectorPc = (pc) => ['online', 'offline'].includes(connector.status(pc).status);
  channels.taskAttach = { refusal: (c) => taskAttachments.uploadRefusal(c), commit: (c, files) => taskAttachments.commitUpload(c, files), maxBytes: ATTACH_LIMITS.version, fileMax: ATTACH_LIMITS.file };
  const access = new Access(db, keys, audit);
  const lockdown = new Lockdown(db, vault.alias, (tool) => modules.readOnlyTool(tool));
  connector.streams.allowed = (pc) => connector.streamAllowed(pc, lockdown.pc(pc));
  const pausedOnPc = (agentId: string, pc: string, credential?: string, renewing = false) => {
    const active = teams.teamsOf(agentId).filter(team => team.status === 'running' || team.status === 'paused');
    const byKey = credential ? active.filter(team => teams.members(team.id).some(member => member.agent_id === agentId && member.credential_id === credential)) : [];
    const byPc = active.filter(team => keys.teamMemberPc(team.id, agentId) === pc);
    const scoped = byKey.length ? byKey : byPc.length ? byPc : active;
    const held = (team: (typeof scoped)[number]) => teams.wakePaused(agentId, undefined, team.id) &&
      !(renewing && team.paused_reason?.startsWith('checkout:'));
    return scoped.every(held) ? scoped[0] ?? null : null;
  };
  connector.turns.paused = (agentId, pc) => pausedOnPc(agentId, pc) !== null;
  connector.turnHold = (agentId, pc, credential, renewing) => {
    if (lockdown.agent(agentId) || lockdown.pc(pc)) return { code: 'lockdown', message: 'A lockdown holds this agent or its PC: the turn token ends.' };
    const paused = pausedOnPc(agentId, pc, credential, renewing);
    if (!paused || (!renewing && paused.paused_reason?.startsWith('checkout:') && connector.moveOpen?.(agentId))) return null;
    const by = paused.paused_reason === 'admin' ? 'operator' : paused.paused_reason === 'coordinator' ? 'coordinator' : null;
    return { code: 'paused', message: renewing ? 'The team is paused: the turn token ends, and the run with it after its current call.'
      : `The team is paused (${paused.name}): no turn starts until it resumes.`,
      details: { team: paused.name, paused_at: paused.paused_at, paused_by: by } };
  };
  connector.locked = (pc) => lockdown.pc(pc);
  connector.handoversLocked = (pc) => lockdown.writes() || lockdown.pc(pc);
  lockdown.onSet = (kind, id) => { if (kind === 'pc' && id) connector.accessEnded(id); };
  lockdown.onLift = (kind, id, since) => teams.holdLifted(kind, id, since); // the sweep skipped held members: restart their leases
  taskAttachments.lockdown = lockdown;
  const feedback = new Feedback(db, keys, audit, teams);
  teams.taskPanel=(task)=>modules.enabled().flatMap((module)=>module.taskPanel?.(db,task) ?? []);
  // Work on this machine (docs/connector.md): reports from task_progress, plus the rows and names modules know.
  teams.machineWork = new MachineWork(db);
  teams.machineWork.providers = () => modules.enabled().flatMap((module) => module.machineWork ? [module.machineWork] : []);
  optionalModulePorts({ config, db, keys, audit, guard, teams, connector, store, lockdown, taskAttachments, modules });
  // A module whose services did not start is not loaded either.
  if (modules.all.length !== allModules.length) {
    try { moduleData(db, modules.all, modules.refused); }
    catch (error) { await store.stop(); db.close(); throw error; }
  }
  for (const id of without) audit.event({ kind: 'system', id: null }, 'module.start_without', { kind: 'module', id });
  recordModuleTables(db, modules.all);
  // Questions about a task (docs/task-questions.md): the operator asks its assignee, reviewer or creator; the agent is woken like an idea's coordinator.
  const taskQuestions = new TaskQuestions(db, audit, teams, (agentId, kind, body) => { keys.notify(agentId, kind, body); teams.wake(); });
  taskQuestions.live = { pcOnline: (a) => connector.pcOnlineOf(a), wake: (a) => connector.wakeStateOf(a) };
  teams.questions = taskQuestions;
  teams.reach = { why: (agentId, taskId) => deliveryWhy(db, agentId, taskId), online: (agentId) => pcOnline(db, agentId), wakeRefused: (agentId) => connector.wakeRefusedOf(agentId) };
  const decisions = new Decisions(db, keys, teams, audit, store, vault);
  // Requests (docs/workflow-reference.md, "Requests"): one thread per operator ask; a paused team keeps them for its resume.
  const requests = new Requests(db, keys, teams, audit);
  requests.wakeIssue = (team, agent, id, attempt) => connector.requestWakeIssue(team, agent, id, attempt);
  teams.onTaskEnded = (taskId, status, actor) => {
    decisions.closeForTask(taskId, status);
    if (status === 'done') {
      // The recipient already closing this task can send the final reply in the current turn.
      // The completion notice remains durable for reconciliation if that turn ends first.
      const live = actor.kind === 'agent' && actor.id ? connector.wakeStateOf(actor.id, taskId) : null;
      const activeFinisher = live?.state === 'running' && live.task === taskId ? actor.id ?? undefined : undefined;
      requests.notifyTaskCompletion(taskId, activeFinisher);
    }
  };
  connector.pendingRequests = (agentId, firstDelivery) => requests.awaitingWake(agentId, firstDelivery);
  connector.requests = requests;
  teams.requestsWaiting = (teamId, agentId) => requests.awaitingWake(agentId).filter((r) => r.team_id === teamId).length;
  // Team approvals (docs/modules.md, "Team approvals"): who besides the operator approves a team's items. Core alone: nobody.
  const approvals = users.approvals({ audit, alias: vault.alias, enabled: additionalAccounts });
  bindApprovals(db, approvals);
  decisions.onAsked = (id, teamId) => approvals.routed(id, teamId);
  teams.activeApprovers = (teamId) => approvals.activeApprovers(teamId);
  const blueprintRouting = new BpRouting(db, blueprint, approvals);
  blueprint.deps = { keys, audit, lockdown, approvalLabel: (project, team, ops) => blueprintRouting.approvalLabel(project, team.id, team.name, ops), exportMd: (id) => new BlueprintViews(db, blueprint).exportMarkdown(id).text, coordinatorProposes: (id) => teams.dynamics.proposes(id), notStarted: (id) => teams.notStarted(id), backupDir: config.backupDir ?? join(config.dataDir, 'backups') };
  decisions.blueprint = switched(modules, 'blueprint', blueprint, NO_BLUEPRINT_FOR_DECISIONS);
  // Module settings that code (not a route or a tool) enforces, and the lines agents get from what is on.
  blueprint.kindGate = (kind) => ((kind === 'paper' || kind === 'claim') && !modules.featureOn('blueprint', 'papers') ? 'Papers and claims are off in the Blueprint module on this hub, so paper and claim items are not available.' : null);
  teams.moduleLines = (who) => modules.instructionText(who);
  blueprint.onItemAsk = (a) => decisions.askForItem(a); // an unclear mark's question, opened by its own write (docs/blueprint.md §2.7)
  const directives = new Directives(db, keys, teams, audit);
  directives.accountGrants = users.projectGrantRecords.bind(users);
  // The Assistant (docs/assistant.md): it answers only while its module is on.
  const assistant = new AssistantService({ db, keys, audit, users, modules, connector, directives });
  // Directive reach follows live team memberships and their projects: each change tells the agents it moved (docs/directives.md#project-reach).
  teams.reachGuard = (ids, fn) => directives.refresh(ids, fn);
  blueprint.deps.reach = (ids, fn) => directives.refresh(ids, fn);
  blueprint.deps.stopTeam = (id, actor) => { teams.stop(id, actor); };
  // While owner enforcement is on, an owner's grant decides which memberships count: grant, owner and enforcement changes refresh too.
  users.reachGuard = (ids, fn) => directives.refresh(ids, fn);
  keys.reachGuard = (ids, fn) => directives.refresh(ids, fn);
  channels.lockdown = lockdown;
  // Checkout and handouts (docs/checkout.md): the expiry sweep runs on Teams.tick; the team pause at ready exempts checkout_* tools.
  const checkouts = new Checkouts(db, keys, teams, audit);
  // Move team with no one at the keyboard (docs/connector.md, "Reason orders"): once the target PC restored the agents, each moved one is woken to resume.
  connector.onRestored = (checkoutId) => { for (const h of checkouts.handouts(checkoutId)) if (h.new_credential_id && h.status !== 'consumed') connector.deliverReason(h.agent_id, 'resume'); };
  checkouts.seedRepoHosts = config.repoHosts ?? null; // the repo host allowlist until the operator saves one (§8)
  const onboarding = new Onboarding({ db, keys, teams, audit, vault, guard, lockdown, pepper: config.pepper, hubUrl: config.publicUrl, handovers, validateWorkDestination: target => connector.validateWorkDestination(target) });
  // The agent library and each agent's brief (docs/agent-library.md): who the agent is comes from the same place as its role file.
  const library = new Library({ db, keys, teams, directives, audit, guard, identity: (id) => onboarding.roleIdentity(id) });
  decisions.library = library;
  assistant.setLibrary(library);
  teams.onPlacedRecruitsRetired = (teamId, actor) => connector.retireTeamPlacedRecruits(teamId, teams, actor);
  onboarding.additionalAccounts = additionalAccounts;
  onboarding.retainedAccountPc = retainedPcReference(db, 'code_opened_at');
  onboarding.accountAccess = users;
  // A PC that joins on a link the account provider made (docs/modules.md, "Agent links").
  onboarding.links = users.agentLinks(onboarding.linksKit());
  // A new team's part, or for a project's only team (FR-PLAN-12) the project-level module or line its kept records go in.
  onboarding.onTeamApproved = (teamId, actor, o) => blueprint.openTeamPart(teamId, { kind: 'operator', id: actor.id }, o) ?? blueprint.projectLevelHome(teamId);
  // The requirements and research records kept at approval: one linked proposal (docs/onboarding.md#content-from-onboarding).
  onboarding.proposeContent = (teamId, track, c, reason, actor) => blueprint.proposeOnboarding(teamId, track, c, reason, { kind: 'operator', id: actor.id });
  onboarding.projectInfo = (name) => blueprint.projectInfo(name);
  onboarding.setProjectKind = (teamId, kind, actor) => blueprint.setNewProjectKind(teamId, kind, { kind: 'operator', id: actor.id });
  onboarding.setupContent = (teamId) => blueprint.setupContent(teamId); // a team's setup reads Done once its part holds content
  onboarding.repoHostCheck = (id, actor) => checkouts.assertRepoHosts(id, actor, 'pickup'); // pickup re-checks the allowlist (§8)
  onboarding.createDirective = (a, actor) => { directives.create(a, actor); }; // the rules kept at approval (docs/directives.md)
  const clientDir = findClientDir(config.clientDir);
  const clientProblem = clientDirProblem(clientDir);
  const clientFiles = new ClientFiles(clientDir, config.caCertFile);
  // Public or Private certificate mode (docs/connector.md, "Certificates"): checked at start and every 6 hours.
  const hubCertificate = new HubCertificate({ publicUrl: config.publicUrl, hasCa: () => !!clientFiles.ca() });
  const stopCertCheck = config.maintenanceSeconds !== 0 ? hubCertificate.start() : () => {};
  // New signed connector releases on the Releases page are found, checked against the release keys and approved by the hub itself (docs/connector.md, "Connector versions").
  const releaseWatch = new ReleaseWatch({ db, connector, audit, link: config.connectorReleaseUrl, clientDir, log: (m) => fastify.log.warn(m) });
  // The hub fetches the approved release itself unless a release folder is set or the fetch is off (docs/connector.md, "The hub fetches the release itself").
  const releaseCache = config.connectorReleaseFetch !== false && !config.connectorReleaseDir ? new ReleaseCache({ dataDir: config.dataDir, connector, audit, link: config.connectorReleaseUrl, clientDir, fetch: extras.releaseFetch, log: (m) => fastify.log.warn(m) }) : null;
  // Signed releases the release script uploaded (docs/connector.md, "Releases on the hub"): served first, before CONNECTOR_RELEASE_DIR and the GitHub copy.
  const hubReleases = new HubReleases({ db, store, connector, audit, clientDir });
  const stopReleaseWatch = config.maintenanceSeconds !== 0 ? releaseWatch.start() : () => {};
  // Checkout keys and render (docs/checkout.md §5): the checkout kind of onboarding request, successor keys, the target table.
  const checkoutKeys = new CheckoutKeys({ db, keys, teams, audit, onboarding, checkouts, files: clientFiles, hubUrl: config.publicUrl,
    release: { queue: (m, c, e) => { connector.queueRelease(m, c, e); }, cancel: (m, a) => connector.cancelRelease(m, a) } }); // the old PC's clean-up (§8)
  // Soul and data (docs/checkout.md §2.2): the target's key, the clean point, the held key, the sealed chunks in the blob store.
  const packs = new TransferPacks(db, keys, checkouts, audit, store, {
    queue: (m, k, p) => connector.queuePackOrder(m, k, p), cancel: (c, k, a, r) => connector.cancelPackOrders(c, k, a, r),
    stop: (a) => { connector.deliverReason(a, 'transfer_stop'); }, online: (m) => connector.status(m).online,
    takes: (m, k) => connector.takes(m, k), hasOpenPack: (m, c, a) => connector.hasOpenPack(m, c, a) });
  checkoutKeys.packs = packs;
  packs.additionalAccounts = additionalAccounts;
  packs.accountPcOwner = (id) => onboarding.links.pcOwner(id);
  packs.retainedLinkPc = (machineId) => onboarding.retainedLinkPc(machineId);
  connector.onPackResult = (kind, m, p, s, r) => { if (kind === 'pack') packs.packResult(m, p, s, r); else packs.keyResult(m, p, s, r); };
  const delegations = new Delegations({ db, keys, teams, audit, onboarding, checkouts, checkoutKeys, ownerScope, users });
  delegations.additionalAccounts = additionalAccounts;
  // The read-only copies of the hub's records in "99 Conclave/" and the deferred purge of handout bodies (D63).
  const mirror = new Mirror({ db, store, vault, guard, audit, decisions, publicUrl: config.publicUrl, pushList: (id) => checkoutKeys.pushList(checkouts.mustCheckout(id)) });
  checkouts.onChange = (id, expect) => { void mirror.checkoutChanged(id, expect); };
  teams.onReviewed = (teamId) => mirror.reviewed(teamId);
  teams.onTaskEvent = (taskId) => {
    mirror.noteEvent({ kind: 'task', id: taskId }, null);
    // A linked task changed: close or reopen the feedback reports it fixes (docs/feedback.md#closing-by-itself).
    try { feedback.onTaskEvent(taskId); } catch (e) { console.error('feedback task check failed', e); }
  };
  decisions.onSettled = (teamId) => mirror.settled(teamId);
  // The vault copy sees every event; a change that may move a brief (BRIEF_EVENTS) recomputes the briefs soon after (§7.1).
  audit.onEvent = (action, target, details) => { mirror.noteEvent(target, details, action); if (BRIEF_EVENTS.test(action)) library.schedule(); };
  // What the modules' jobs and hub routes reach (src/modules/builtin.ts).
  const hub = { config, db, keys, audit, vault, store, vaultSync, mirror, assistant, onboarding };
  connector.hub = hub; // a module's order result handler (a check of machines), connector routes and check-in fields
  // Files a module takes from a PC (contributes.channelTargets): while the module is off, an upload is refused.
  channels.moduleTarget = (kind) => {
    const entry = modules.contributions.channelTargets.get(kind);
    if (!entry) return null;
    const { module: id, target } = entry;
    return { maxBytes: target.maxBytes, fileMax: target.fileMax, describe: (t) => target.describe(t),
      refusal: (c) => (modules.isOn(id as ModuleId) ? target.refusal(hub, c) : { reason: 'module_disabled', message: moduleOff(modules.name(id as ModuleId)).message }),
      commit: (c, files) => target.commit(hub, c, files) };
  };
  // Module jobs (src/modules): those of modules that are on, and every job that protects data. A switch starts or stops a
  // module's start jobs (moduleSwitch below); the upkeep round asks the registry each time.
  const startJobs = new Set(modules.jobs('start'));
  for (const j of startJobs) j.run(hub);
  const graph = new Graph(db, store, vault, teams, keys, config.graph, audit);
  // The Graph module's upkeep job wakes curators through the connector (docs/vault.md, "Who wakes curators").
  const curatorWakes = new CuratorWakes(db, keys, graph, connector, ownerScope);
  Object.assign(hub, { graph, curatorWakes });
  const alerts = new Alerts(db, audit, keys, vault, config.alerts ? { ...DEFAULT_ALERT_OPTS, ...config.alerts } : DEFAULT_ALERT_OPTS);
  const maintenance = new Maintenance(db, store, access, alerts, config.retention ? { ...DEFAULT_RETENTION, ...config.retention } : DEFAULT_RETENTION);
  maintenance.health = new DbHealth({ db, audit, keys, lockdown, dbFile: config.dbFile, backupDir: config.backupDir ?? join(config.dataDir, 'backups'), pcStorage: pcStorage(), retained: () => retainedModules(db, modules.all), retention: config.retention ? { ...DEFAULT_RETENTION, ...config.retention } : DEFAULT_RETENTION });
  if (config.maintenanceSeconds !== 0) maintenance.start((config.maintenanceSeconds ?? 60) * 1000);
  let rollupTimer: ReturnType<typeof setTimeout> | undefined;
  const updateRollup = () => {
    try { rollupTimer = setTimeout(updateRollup, auditRollup.upkeep() ? 40 : 30_000); rollupTimer.unref(); }
    catch (error) { fastify.log.error(error); rollupTimer = setTimeout(updateRollup, 30_000); rollupTimer.unref(); }
  };
  if (config.maintenanceSeconds !== 0) { rollupTimer = setTimeout(updateRollup, 0); rollupTimer.unref(); }
  const upkeep = setInterval(() => { try { teams.tick(true); chiefOfStaff.sync(); channels.sweep(); users.sweepExpired(); for (const j of modules.jobs('upkeep')) j.run(hub); decisions.settleEnded(); handovers.sweep(); onboarding.expireCodes(); taskAttachments.sweep(); connector.tick(); } catch (e) { fastify.log.error(e); } }, 30_000);
  upkeep.unref();
  const pairLimit = new RateLimit(db, 10, 10 * 60 * 1000);
  const sys = { kind: 'system' as const, id: null };

  // Seed the built-in templates on first start.
  if (keys.templates().length === 0) {
    for (const t of builtinTemplates(config.vaultAlias)) keys.createTemplate(t.name, t.description, t.rules, sys);
  }
  bootstrapAdmin(db, audit, config);

  const fastify = Fastify({
    logger: config.logLevel === 'silent' ? false : {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-agent-hub-session"]', 'req.headers["x-conclave-enrol-code"]', 'req.headers["x-conclave-relay-secret"]'],
      serializers: {
        // Use the registered route template so search terms and path parameters stay out of request logs.
        req: (req: FastifyRequest) => ({
          method: req.method,
          url: req.routeOptions?.url,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort,
        }),
      },
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: config.trustProxy ?? 'loopback',
  });
  fastify.addHook('onClose', async () => { if (rollupTimer) clearTimeout(rollupTimer); });
  // The Assistant calls the console's routes in-process (docs/assistant.md): nothing leaves the hub.
  assistant.core.inject = async (o) => { const r = await fastify.inject(o); return { statusCode: r.statusCode, payload: r.payload, headers: r.headers as Record<string, unknown> }; };
  { const note = clientDirNote(clientDir); if (note) ((clientDir && hasReleaseFiles(clientDir)) ? fastify.log.info(note) : fastify.log.warn(note)); }
  if (clientProblem) fastify.log.warn(clientProblem); // once at start: a missing or unreadable client folder must never fail silently
  moduleError = (message) => { fastify.log.error(message); };
  for (const m of modules.all) { const s = modules.sources.get(m.id); if (s) fastify.log.info(`Module ${m.id} ${m.version} loaded from ${s.dir} (moduleApi ${m.moduleApi}, sha256 ${s.hash}).`); }
  for (const r of modules.refused) fastify.log.warn(`Module not loaded: ${r.name}: ${r.reason}`);
  await fastify.register(cookie);
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch { done(Object.assign(new Error('invalid JSON'), { statusCode: 400 }), undefined); }
  });

  fastify.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid_argument', message: err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    if (err instanceof KeyError || err instanceof VaultError) return reply.code(err instanceof StatusError ? err.status : STATUS[err.code] ?? 400).send({ error: err.code, message: err.message, ...(err instanceof KeyError ? err.extra ?? {} : {}) });
    const e = err as { statusCode?: number; message: string; code?: string };
    // A body over the limit: say what the limit is and what to do, instead of a bare refusal.
    // An MCP client reads a JSON-RPC error, not our {error, message}: for /mcp the reason (size and limit) goes in that shape, so the agent is told.
    if (e.statusCode === 413 && req.url.split('?')[0] === '/mcp') {
      const sent = Number(req.headers['content-length']);
      const size = Number.isFinite(sent) && sent > 0 ? ` The request was ${sent} bytes.` : '';
      return reply.code(413).type('application/json').send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: `too_large: the request is too large; this hub takes at most ${MCP_BODY_LIMIT} bytes (a 2 MiB text plus 64 KiB of JSON around it) in one call.${size} A vault text write takes at most ${MAX_CONTENT} bytes (2 MiB) of UTF-8 text; split larger text into several files.`, data: { error: 'too_large', limit_bytes: MCP_BODY_LIMIT, text_limit_bytes: MAX_CONTENT, ...(size ? { size_bytes: sent } : {}) } } });
    }
    const bodyLimitMessage = (req.routeOptions.config as { bodyLimitMessage?: string } | undefined)?.bodyLimitMessage;
    if (e.statusCode === 413 && bodyLimitMessage) return reply.code(413).send({ error: 'too_large', message: bodyLimitMessage });
    if (e.statusCode === 413) return reply.code(413).send({ error: 'too_large', message: `The request body is too large for this route. A vault text write takes at most ${MAX_CONTENT} bytes (2 MiB) of UTF-8 text; split larger text into several files.` });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'bad_request', message: e.message });
    fastify.log.error(err);
    return reply.code(500).send({ error: 'internal_error', message: 'Internal error.' });
  });

  // A registered relay's own secret makes its client-address header count (docs/relay.md): req.ip becomes the user's address and the
  // request records the relay as seen. Without the secret, or with a wrong one, the header is ignored and the connection address stays.
  fastify.decorateRequest('relay', null);
  // The client address of this request, for a key check deep in the call (a revoked key presented again names where it came from).
  fastify.addHook('onRequest', (req, _reply, done) => { requestSource.run({ get ip() { return req.ip ?? null; } }, done); });
  fastify.addHook('onRequest', async (req) => {
    const secret = req.headers[RELAY_SECRET_HEADER];
    if (typeof secret !== 'string') return;
    const relay = relays.verify(secret);
    if (!relay) return;
    req.relay = relay;
    const c = req.headers[RELAY_CLIENT_HEADER];
    const ip = typeof c === 'string' ? clientAddress(c) : null;
    if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
    relays.touch(relay.id, ip ?? req.ip);
  });

  // A general limit on the public routes, per address (after the relay hook above has set the user's address): 429 with Retry-After.
  const publicLimiter = new PublicLimiter({ max: config.publicRequestsPerMinute ?? 300 });
  fastify.addHook('onRequest', async (req, reply) => {
    const bucket = publicBucket(req.url, req.headers);
    if (!bucket) return;
    // The client address counts only when TRUST_PROXY is set (or a registered relay vouched for it); else the connection's own address.
    const r = publicLimiter.hit(limitAddress(req, config.trustProxy), Date.now(), bucket);
    if (!r.limited) return;
    return reply.code(429).header('retry-after', String(r.retryAfterSeconds)).send({ error: 'rate_limited', message: `Too many requests from this address. Try again in ${r.retryAfterSeconds} seconds.` });
  });

  fastify.addHook('onSend', async (req, reply, payload) => {
    if (!req.url.startsWith('/mcp')) {
      // A route that set a private policy keeps it (vault media: revalidated on every use, never in a shared cache).
      const cc = reply.getHeader('cache-control');
      reply.header('x-content-type-options', 'nosniff');
      if (!(typeof cc === 'string' && cc.startsWith('private'))) reply.header('cache-control', 'no-store');
      if (!req.url.startsWith('/api')) reply.header('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");
    }
    return payload;
  });

  // boot: changes with every start, so an open console page can tell the hub restarted (it reconnects and redraws).
  const bootId = Date.now().toString(36);
  fastify.get('/health', async () => ({ ok: true, boot: bootId, version: HUB_VERSION }));

  // ── static console ──
  const asset = (name: string, type: string) => {
    fastify.get(name === 'index.html' ? '/' : `/${name}`, async (_req, reply) => reply.type(type).send(readFileSync(join(config.publicDir, name))));
  };
  asset('index.html', 'text/html; charset=utf-8');
  fastify.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    if (wantsPage(req.method, path, req.headers.accept)) return reply.code(404).type('text/html; charset=utf-8').send(NOT_FOUND_PAGE);
    return reply.code(404).send({ message: `Route ${req.method}:${req.url} not found`, error: 'Not Found', statusCode: 404 });
  });
  asset('app.js', 'text/javascript; charset=utf-8');
  asset('requests.js', 'text/javascript; charset=utf-8');
  asset('challenges.js', 'text/javascript; charset=utf-8');
  asset('repository.js', 'text/javascript; charset=utf-8');
  asset('asks.js', 'text/javascript; charset=utf-8');
  asset('md.js', 'text/javascript; charset=utf-8');
  asset('style.css', 'text/css; charset=utf-8');
  asset('favicon.svg', 'image/svg+xml');
  asset('fonts/geist.woff2', 'font/woff2');
  asset('fonts/geist-mono.woff2', 'font/woff2');
  // The Mermaid library (docs/design-guidelines.md, Diagrams), served by the hub from its own dependency, never a CDN. The
  // console loads it only when a page holds a diagram; read once, on the first request. Missing: 404, and the console
  // shows the diagram's code with a note.
  let mermaidJs: Buffer | null = null;
  fastify.get('/vendor/mermaid.min.js', async (_req, reply) => {
    try { mermaidJs ??= readFileSync(createRequire(import.meta.url).resolve('mermaid/dist/mermaid.min.js')); }
    catch { return reply.code(404).type('text/plain; charset=utf-8').send('Mermaid is not installed on this hub.'); }
    return reply.type('text/javascript; charset=utf-8').header('cache-control', 'public, max-age=86400').send(mermaidJs);
  });
  // KaTeX for maths in Markdown (docs/design-guidelines.md, Maths): Mermaid's own copy, resolved through Mermaid so nothing
  // new is installed. The console loads it only when a page holds a formula. Fonts: only the file names KaTeX ships.
  const katex = katexFiles();
  const vendor = (path: string, type: string, read: () => Buffer | string | null) => {
    let body: Buffer | string | null = null;
    fastify.get(path, async (_req, reply) => {
      try { body ??= read(); } catch { body = null; }
      if (body === null) return reply.code(404).type('text/plain; charset=utf-8').send('KaTeX is not installed on this hub.');
      return reply.type(type).header('cache-control', 'public, max-age=86400').send(body);
    });
  };
  vendor('/vendor/katex.min.js', 'text/javascript; charset=utf-8', () => katex && readFileSync(join(katex.dist, 'katex.min.js')));
  // The stylesheet names its fonts as fonts/<name>; here they live under /vendor/katex/fonts/.
  vendor('/vendor/katex.min.css', 'text/css; charset=utf-8', () => katex && readFileSync(join(katex.dist, 'katex.min.css'), 'utf8').replace(/url\(fonts\//g, 'url(katex/fonts/'));
  const fontBodies = new Map<string, Buffer>();
  fastify.get<{ Params: { name: string } }>('/vendor/katex/fonts/:name', async (req, reply) => {
    const name = req.params.name;
    if (!katex || !katex.fonts.has(name)) return reply.code(404).type('text/plain; charset=utf-8').send('No such font.');
    let body = fontBodies.get(name);
    if (!body) { body = readFileSync(join(katex.dist, 'fonts', name)); fontBodies.set(name, body); }
    const ext = name.slice(name.lastIndexOf('.') + 1);
    return reply.type(ext === 'woff2' ? 'font/woff2' : ext === 'woff' ? 'font/woff' : 'font/ttf').header('cache-control', 'public, max-age=86400').send(body);
  });
  // PDF.js for the Vault's PDF viewer (docs/vault.md, "PDF viewer"): the hub's own copy, never a CDN. The console loads it
  // only when a PDF is opened. Only the names pdfjsFiles() lists; anything else is 404.
  const pdfjs = pdfjsFiles();
  const pdfBodies = new Map<string, Buffer>();
  fastify.get<{ Params: { '*': string } }>('/vendor/pdfjs/*', async (req, reply) => {
    const name = req.params['*'], file = pdfjs?.get(name);
    if (!file) return reply.code(404).type('text/plain; charset=utf-8').send('No such PDF.js file.');
    let body = pdfBodies.get(name);
    if (!body) { body = readFileSync(file); pdfBodies.set(name, body); }
    const type = /\.m?js$/.test(name) ? 'text/javascript; charset=utf-8' : name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
    return reply.type(type).header('cache-control', 'public, max-age=86400').header('X-Content-Type-Options', 'nosniff').send(body);
  });

  // The services an MCP server of one request gets (POST /mcp below).
  const mcpDeps = { connector, db, keys, audit, guard, vault, store, loginLimit, setup, links, messaging, teams, messagesPerHour: config.messagesPerHour ?? 120, shares, channels, access, lockdown, alerts, graph, feedback, decisions, requests, directives, library, blueprint, checkouts, ownerScope, attachments: taskAttachments, modules, assistant };
  // Switching modules (Hub settings → Modules): a switch starts or stops the module's start jobs (one that protects data
  // keeps running), and the registry learns the tool names from one MCP server built without a session.
  modules.teamModules = new TeamModules({ db, audit, modules, teamExists: (id) => !!teams.team(id), members: (id) => teams.members(id).map((m) => m.agent_id), notify: (agentId, kind, text) => keys.notify(agentId, kind, text), probeTools: () => { void buildMcpServer(mcpDeps, { id: 'module-probe' } as never, null).close(); } });
  const moduleSwitch = new ModuleSwitch({
    db, audit, modules, notify: (agentId, kind, text) => keys.notify(agentId, kind, text),
    // The stub session is cast: building a server only registers tools and must not read the credential.
    probeTools: () => { void buildMcpServer(mcpDeps, { id: 'module-probe' } as never, null).close(); },
    onSwitch: (id, on) => {
      if (!on) modules.module(id)?.onOff?.(hub);
      for (const j of modules.module(id)?.jobs ?? []) {
        if (j.stage !== 'start' || j.protectsData) continue;
        if (on && !startJobs.has(j)) { startJobs.add(j); j.run(hub); }
        if (!on && startJobs.delete(j)) void j.stop?.(hub);
      }
    },
  });
  const projectRepositories = new ProjectRepositories({ db, keys, users, connector, audit, dataDir:config.dataDir, additionalAccounts, pcOwner:id=>onboarding.links.pcOwner(id) });
  projectRepositories.registerPc(fastify);
  const adminRoutes = registerAdminApi(fastify, { projectRepositories, chiefOfStaff, hubCertificate, modules, moduleSwitch, ownerScope, users, additionalAccounts, approvals, demo: extras.demo, db, keys, audit, vault, store, config, loginLimit, setup, links, messaging, teams, phase5: { access, lockdown, alerts, shares, channels, maintenance }, graph, feedback, decisions, requests, directives, library, onboarding, clientFiles, blueprint, checkouts, checkoutKeys, packs, delegations, mirror, handovers, taskAttachments, connector, vaultSync, relays, releaseCache, hubReleases, assistant });
  registerOnboarding(fastify, onboarding, clientFiles, config.connectorReleaseDir, releaseCache, modules, hubReleases);
  const connectorRoute = registerConnector(fastify, db, connector, keys, setup, directives, packs, onboarding, library);
  const moduleConnectorRoute = (m: { id: ModuleId; name: string }, r: Parameters<typeof connectorRoute>[0]) => connectorRoute(r, () => modules.isOn(m.id), m.name);
  // A hub route of a module that is off answers 404 module_disabled (the admin API gates its own /api routes after sign-in).
  fastify.addHook('preHandler', async (req, reply) => {
    if ((req.routeOptions.url ?? '').startsWith('/api/')) return;
    const off = modules.offFor(req);
    if (off) return reply.code(404).send({ error: 'module_disabled', message: `The ${modules.name(off)} module is off on this hub.` });
    const f = modules.featureOffFor(req);
    if (f) return reply.code(404).send({ error: 'module_disabled', message: `${f.label} is off in the ${modules.name(f.module)} module on this hub.` });
  });
  modules.hubRoutes({ fastify, hub }, 'builtin');
  modules.connectorRoutes(fastify, 'builtin', moduleConnectorRoute);
  const bridge = registerBridge(fastify, setup, pairLimit, channels, keys);
  fastify.addHook('preClose', async () => { bridge.releaseAll(); connector.streams.releaseAll(); onboarding.releaseAll(); messaging.releaseAll(); teams.releaseAll(); clearInterval(upkeep); maintenance.stop(); vaultSync.stop(); });

  // ── MCP (stateless) ──
  const unauthorized = (reply: import('fastify').FastifyReply, msg: string) => reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'unauthorized', message: msg });
  const originOk = (req: import('fastify').FastifyRequest) => {
    const o = req.headers.origin;
    const origin = String(o).replace(/[/]+$/, '');
    return o === undefined || config.allowedOrigins.includes(origin) || relays.origins().includes(origin);
  };
  // Failed app-key checks are audited, but at most 20 rows per client address per minute: a client looping on a
  // wrong key must not grow the audit table without bound. The first rows are enough to see and alert on it.
  const authNoise = new Map<string, number>();
  const authFail = (req: import('fastify').FastifyRequest, row: Parameters<typeof audit.auth>[0]) => {
    const minute = Math.floor(Date.now() / 60_000), k = `${minute}|${req.ip}`;
    if (authNoise.size > 10_000) for (const key of authNoise.keys()) if (!key.startsWith(`${minute}|`)) authNoise.delete(key);
    const n = (authNoise.get(k) ?? 0) + 1;
    authNoise.set(k, n);
    if (n <= 20) audit.auth(row);
  };
  // A 2 MiB text arrives inside a JSON body that is larger than the text itself (quotes, escapes, the other arguments).
  fastify.post('/mcp', { bodyLimit: MCP_BODY_LIMIT }, async (req, reply) => {
    if (!originOk(req)) return reply.code(403).send({ error: 'forbidden_origin', message: 'Origin not allowed.' });
    const h = req.headers.authorization;
    const m = typeof h === 'string' ? /^Bearer\s+(\S+)$/i.exec(h) : null;
    const keyId = m ? /^ah_app_([a-z2-7]{12})_/.exec(m[1]!)?.[1] ?? null : null;
    // A session holds no app key (docs/connector.md, "Isolation levels"): a call may carry a TURN token alone, and the hub finds the PC from it.
    const turnOnly = !m && typeof req.headers['x-agent-hub-session'] === 'string' ? req.headers['x-agent-hub-session'].trim() : null;
    if (!m && !turnOnly) { authFail(req, { subject: 'app_key', outcome: 'invalid', source: req.ip }); return unauthorized(reply, 'Missing app key.'); }
    let app;
    try { app = m ? keys.verifyKey(m[1]!, 'app_key') : keys.appOfTurnToken(turnOnly!); }
    catch (e) {
      const code = e instanceof KeyError ? e.code : 'invalid';
      if (!m) return reply.code(401).header('www-authenticate', 'Bearer error="invalid_token"').send({ error: 'login_required', message: 'This turn token is not valid. Ask the connector for a new one.' });
      authFail(req, { subject: 'app_key', keyId, outcome: ['invalid', 'unknown', 'suspended', 'expired', 'revoked'].includes(code) ? code : 'invalid', source: req.ip });
      return unauthorized(reply, 'Invalid app key.');
    }
    // Optional: a session token in a header, for clients whose credential helper logs in outside the model. An invalid or
    // expired one is refused here with 401, so the client re-runs its helper (a fresh login) and retries the call.
    const sh = req.headers['x-agent-hub-session'];
    const headerToken = typeof sh === 'string' && sh.trim() ? sh.trim() : null;
    let headerSession: ReturnType<typeof keys.resolveToken> | null = null;
    if (headerToken) {
      try { headerSession = keys.resolveToken(app, headerToken); }
      catch (e) {
        const code = e instanceof KeyError ? e.code : 'login_required';
        return reply.code(401).header('www-authenticate', 'Bearer error="invalid_token"').send({ error: code, message: e instanceof Error ? e.message : 'Session token not accepted.' });
      }
    }
    // A call to a tool removed in 1.0 is answered here, before the transport (docs/mcp.md, "Removed tools").
    const removed = removedToolAnswer(req.body);
    if (removed) return reply.code(200).type('application/json').send(removed);
    const server = buildMcpServer(mcpDeps, app, req.ip, headerToken, headerSession, compactHeader(req.headers['x-agent-hub-compact']), clientHint(req.headers['x-agent-hub-folder'], req.headers['x-agent-hub-session-var']));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    // The digest of what this session lists (docs/mcp.md, "When the list changes"): conclave mcp compares it to tell the client.
    const digest = toolsDigest(server);
    if (digest) reply.raw.setHeader('x-agent-hub-tools', digest);
    reply.raw.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  const notAllowed = async (_req: unknown, reply: import('fastify').FastifyReply) => reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed', message: 'Use POST.' });
  fastify.get('/mcp', notAllowed);
  fastify.delete('/mcp', notAllowed);
  // Last, once every core route is in place (also those of the plugins queued above): the folder modules' own.
  (fastify.after as unknown as (done: (e: Error | null, next: (e?: Error | null) => void) => void) => void)((e, next) => {
    if (!e) {
      modules.hubRoutes({ fastify, hub }, 'folder');
      // A folder module's connector route whose path is already taken is left out, and the hub starts.
      modules.connectorRoutes(fastify, 'folder', (m, r) => {
        try { moduleConnectorRoute(m, r); } catch (error) { fastify.log.error({ module: m.id, url: r.url }, `Module ${m.id}: mounting its connector route ${r.method} ${r.url} failed: ${error instanceof Error ? error.message : String(error)}`); }
      });
    }
    next(e);
  });

  return { fastify, chiefOfStaff, hubCertificate, releaseWatch, releaseCache, hubReleases, relays, guard, users, approvals, adminRoutes, connector, onboarding, handovers, taskAttachments, checkouts, checkoutKeys, packs, delegations, clientFiles, db, keys, audit, vault, store, config, setup, links, messaging, teams, blueprint, shares, channels, access, lockdown, alerts, maintenance, graph, curatorWakes, feedback, decisions, requests, directives, library, mirror, modules, moduleSwitch, assistant, close: async () => { library.stop(); stopCertCheck(); stopReleaseWatch(); await fastify.close(); for (const j of startJobs) await j.stop?.(hub); startJobs.clear(); await store.stop(); db.close(); } };
}
export type App = Awaited<ReturnType<typeof buildApp>>;
