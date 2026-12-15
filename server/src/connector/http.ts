/**
 * The connector's routes (docs/connector.md, "Hub route contract"): check-in, orders, Disconnect's receipt, the messages it
 * reports shown, usage and the approved versions. The PC's app key authenticates them; during the transition the PC's
 * bridge key is accepted for check-in only. The disconnect routes take only that order's receipt credential.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { KeyError } from '../keys/keys.js';
import type { Keys } from '../keys/keys.js';
import type { Setup } from '../setup/setup.js';
import { tx, type Db } from '../db/db.js';
import type { ConnectorCall, ConnectorRoute } from '../modules/contributions.js';
import { LONG_POLL_MAX_S } from './stream.js';
import { counterSchema } from './wakeBudget.js';
import { jobId, soloResult, soloSshTarget } from './soloJobs.js';
import { approvalId } from './workDestination.js';
import { SUSPENDED_PC_LINE } from './identity.js';
import type { TransferPacks } from '../checkout/packs.js';
import { PACK_CHUNK_MAX, PACK_CHUNKS_MAX, PACK_MEMBER_MAX, PACK_ERRORS } from '../checkout/packs.js';
import { Connector, CLIENTS, WAKE_PROBLEMS, DELIVER_REASONS, DELIVER_VIA, WORK_ACCESS_CODES, WORK_GRANT_CODES, WAKE_STATES, REFUSAL_CAUSES, ISOLATION, LEFTOVER_KIND_WORDS, KEY_STORES, DESTINATION_RE, PC_REPORTED, RESET_RESULT_CODES, VERSION_RE, MODULE_SWITCH_RE, type OrderResultRejection } from './connector.js';

const STATUS: Record<string, number> = { invalid_argument: 400, contains_key: 400, forbidden: 403, not_found: 404, conflict: 409, invalid_state: 409, too_large: 413, lockdown: 423 };
const version = z.string().max(40).regex(VERSION_RE);
const short = (n: number) => z.string().max(n).nullable().optional();
const tokens = z.number().int().min(0).max(100_000_000);
const when = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const ContextRow = z.object({
  agent_id: z.string().max(100), source: z.enum(['connector', 'chat']), client: z.enum(CLIENTS), model: z.string().max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/),
  context_tokens: tokens, window: tokens.nullable(), percent: z.number().int().min(0).max(1000).nullable().optional(), turn_tokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  compacted_at: when, compacts: z.number().int().min(0).max(1_000_000), at: when,
}).strict();
const SkipBody = z.object({ reason: z.enum(['key_not_held', 'folder_refused']) }).strict();
const CheckInBody = z.object({
  version, platform: short(40), node: short(40), git: short(40),
  clients: z.array(z.object({ client: z.enum(CLIENTS), version: z.string().max(40).nullable() }).strict()).max(10).optional(),
  auto_update: z.boolean().nullable().optional(), remote_cleanup: z.boolean().nullable().optional(),
  remove_connector_with_last_hub: z.boolean().nullable().optional(), usage_opt_in: z.boolean().nullable().optional(),
  isolation: z.enum(ISOLATION).nullable().optional(), key_store: z.enum(KEY_STORES).nullable().optional(),
  // Only a yes or no: the PC never says which pieces or where.
  legacy_leftovers: z.boolean().nullable().optional(),
  // Which kinds, as fixed words: still no path or name.
  legacy_leftover_kinds: z.array(z.enum(LEFTOVER_KIND_WORDS)).max(4).nullable().optional(),
  // Names only (what a Hermes provider's /models lists); never a key, a URL or the config.
  hermes_models: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/)).max(200).optional(),
  agents: z.array(z.object({ agent_id: z.string().max(100), state: z.enum(PC_REPORTED), profile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/).optional(), profile_hidden: z.literal(true).optional() }).strict()).max(200).optional(),
  // Restore destinations the PC's user approved: an id and a plain label, never a path.
  destinations: z.array(z.object({ id: z.string().regex(DESTINATION_RE), label: z.string().min(1).max(80), approval: approvalId.optional(), source_read: z.literal(true).optional(), source_approval: approvalId.optional(), source_write: z.literal(true).optional(), repository_approval: approvalId.optional(), repository_project: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional() }).strict()).max(20)
    .refine((d) => new Set(d.map((x) => x.id)).size === d.length, 'destination ids must be unique').optional(),
  // How full each agent's context is (design 3c): numbers and a model id only, never text.
  context: z.array(ContextRow).max(100).optional(),
}).strict();
/**
 * A field the check-in schema does not name is refused, except a PC user's switch for a module (`<word>_opt_in`, true, false
 * or null): it is taken out and passed on to the loaded modules, and dropped when none declares it (docs/connector.md, "Check-in").
 */
const SWITCHES_MAX = 20;
const takeSwitches =(body: unknown): { body: unknown; switches: Record<string, boolean | null> } => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { body, switches: {} };
  const rest: Record<string, unknown> = {}, switches: Record<string, boolean | null> = {};
  for (const [k, v] of Object.entries(body)) {
    // At most SWITCHES_MAX: one more is left in, so the schema refuses it.
    if (!Object.hasOwn(CheckInBody.shape, k) && MODULE_SWITCH_RE.test(k) && (v === null || typeof v === 'boolean') && Object.keys(switches).length < SWITCHES_MAX) switches[k] = v;
    else rest[k] = v;
  }
  return { body: rest, switches };
};
const line = z.string().max(200);
/** A restore's result: a reason when it failed, and the line that starts each restored agent (a PC's own folder in it). */
const RestoreResult = z.object({ reason: line.optional(), start_lines: z.array(z.string().max(400)).max(40).optional(), notes: z.array(line).max(40).optional() }).strict();
/** A release's result (docs/connector.md): ids only, bounded; the hub keeps only the order's own agents and the fixed reasons. */
const agentRef = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const ReleaseResult = z.object({ removed: z.array(agentRef).max(200).optional(), kept: z.array(z.object({ agent_id: agentRef, reason: z.string().max(40) }).strict()).max(200).optional(), reason: line.optional() }).strict();
const CheckResult = z.object({ checks: z.array(z.object({ name: z.string().max(100), ok: z.boolean(), detail: line.optional() }).strict()).max(40) }).strict();
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Soul and data (docs/checkout.md §2.2): the target's public key, and a sealed pack's numbers, ids and fixed words only. */
const b64url = (n: number) => z.string().length(n).regex(/^[A-Za-z0-9_-]+$/);
const TransferKeyResult = z.object({ public_key: b64url(43).optional(), dropped: z.boolean().optional(), reason: line.optional() }).strict();
const PackDone = z.object({ size: z.number().int().min(1).max(PACK_MEMBER_MAX + PACK_CHUNKS_MAX * 16), sha256: z.string().regex(/^[0-9a-f]{64}$/), chunks: z.number().int().min(1).max(PACK_CHUNKS_MAX),
  ephemeral: b64url(43), salt: b64url(43), branch: z.string().max(200).regex(/^[A-Za-z0-9._/-]+$/).nullable(), memory_files: z.number().int().min(0).max(10_000), branches: z.number().int().min(0).max(10_000),
  // Since 1.0.6's rework: what the pack holds and left behind. File names are screened again before they are stored (packs.ts).
  files: z.number().int().min(0).max(1_000_000).optional(), wip: z.boolean().optional(), shared: z.boolean().optional(), no_git: z.boolean().optional(),
  memory_names: z.array(z.string().max(200)).max(50).optional(), left: z.array(z.string().max(200)).max(50).optional(), left_count: z.number().int().min(0).max(1_000_000).optional() }).strict();
const PackFailed = z.object({ code: z.enum(PACK_ERRORS).optional(), size: count.optional(), reason: line.optional() }).strict();

/** Adds one module's connector route (modules/contributions.ts): `on` says whether its module is on, `name` names it in the off answer. */
export type ModuleConnectorRoute = (r: ConnectorRoute, on: () => boolean, name: string) => void;

/** The agent brief as the connector gets it (docs/agent-library.md §7, §10): the Library, or a stand-in in tests. */
export interface BriefSource {
  versions(agentIds: readonly string[]): Record<string, string>;
  forConnector(agentId: string): { version: string; text: string; files: { kind: string; name: string; content: string; sha256: string }[]; size: number; shortened: { id: string }[] } | null;
  delivered(agentId: string, version: string): void;
}

export function registerConnector(f: FastifyInstance, db: Db, connector: Connector, keys: Keys, setup: Setup, directives?: { unreadIds(agentId: string): string[] }, packs?: TransferPacks, roles?: { roleFile(agentId: string): string | null }, briefs?: BriefSource): ModuleConnectorRoute {
  // A delivery order's result: done means a turn started; failed carries the fixed code (and its sentence) for why none did.
  // team_paused: Stop team dropped the waiting work (docs/connector.md, "Reason orders"); it is not a delivery state of a task turn.
  // The reason is longer than a `line`: released connectors say why a wake was held in 257 characters, and a refused answer is lost.
  const DeliverResult = z.object({ reason: z.string().max(1000).optional(), code: z.enum([...DELIVER_REASONS, ...DELIVER_VIA, ...connector.contrib.deliveryReasons, ...RESET_RESULT_CODES, 'team_paused', 'stale_work']).optional() }).strict();
  // A genuine app key (its secret matched) that has expired is told so, so the connector never pairs it again with a new PC code
  // (docs/onboarding.md, "Pairing"); anything else gets the one answer. Still 401, so every caller that counts a refusal keeps doing so.
  // A suspended PC or key is told so on the setup check instead, with 423 (`suspensionHolds` below).
  const HELD = { expired: { error: 'key_expired', message: "This PC's key on this hub has expired. Ask the admin to re-enrol this PC." } } as const;
  const refuse = (reply: FastifyReply, held?: keyof typeof HELD) => reply.code(401).header('www-authenticate', 'Bearer').send(held ? HELD[held] : { error: 'unauthorized', message: 'Invalid key, or the PC is suspended.' });
  const bearer = (req: FastifyRequest) => /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? null;
  /**
   * The PC behind the app key (or bridge key): `{pc}`, or `{refused, disconnected?}`. A key whose secret is right but whose
   * PC was suspended by Disconnect gets that order's receipt credential instead, and nothing else.
   */
  const pcOf = (req: FastifyRequest, bridge: boolean): { pc: string; credential?: string } | { refused: true; receipt?: string; held?: keyof typeof HELD } => {
    const k = bearer(req);
    if (!k) return { refused: true };
    try {
      if (k.startsWith('ah_app_')) { const c = keys.verifyKey(k, 'app_key'); return c.machine_id ? { pc: c.machine_id, credential: c.id } : { refused: true }; }
      // The bridge key: check-in only, and never handed a receipt.
      if (k.startsWith('ah_brg_')) return bridge ? { pc: setup.verifyBridgeKey(k).machine.id } : { refused: true };
    } catch (e) {
      if (!(e instanceof KeyError)) throw e;
      // Thrown only after the secret matched: the key is genuine, its PC is not active.
      if (e.code === 'suspended' && k.startsWith('ah_app_')) {
        const pc = suspendedPc(k);
        const r = pc ? connector.issueReceipt(pc) : null;
        if (r) return { refused: true, receipt: r };
      }
      // An expired key tells a genuine key why, apart from a disconnected PC (Disconnect suspends it), which gets the plain refusal once
      // its order is over, as before: it is paired again with a new code. A suspended PC or key is told on the setup check (423).
      if (k.startsWith('ah_app_') && e.code === 'expired') {
        const pc = suspendedPc(k);
        if (!pc || !connector.disconnected(pc)) return { refused: true, held: 'expired' };
      }
    }
    return { refused: true };
  };
  const suspendedPc = (k: string): string | null => {
    const app = /^ah_app_([a-z2-7]{12})_/.exec(k);
    return app ? (db.prepare("SELECT machine_id FROM credentials WHERE key_id=? AND kind='app_key'").get(app[1]!) as { machine_id: string | null } | undefined)?.machine_id ?? null : null;
  };
  const run = async (reply: FastifyReply, fn: () => unknown) => {
    try { return await fn(); }
    catch (e) {
      if (e instanceof z.ZodError) return reply.code(400).send({ error: 'invalid_argument', message: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
      if (e instanceof KeyError && STATUS[e.code]) return reply.code(STATUS[e.code]!).send({ error: e.code, message: e.message });
      throw e;
    }
  };
  /** A suspension holds this app key. Disconnect suspends the PC too, but ends its pairing: such a PC may pair again. */
  const suspensionHolds = (req: FastifyRequest): boolean => {
    const s = keys.suspendedAppKey(bearer(req) ?? '');
    return !!s && !(s.machineId && connector.disconnected(s.machineId));
  };
  /** `saysSuspended`: a suspended PC or app key is told so, apart from a refused key (docs/connector.md, "Pairing"). */
  const withPc = (fn: (pc: string, req: FastifyRequest, credential: string | null, reply: FastifyReply) => unknown, bridge = false, saysSuspended = false) => async (req: FastifyRequest, reply: FastifyReply) => {
    const who = pcOf(req, bridge);
    if ('refused' in who) {
      if (who.receipt) return reply.code(401).send({ error: 'disconnected', message: 'This hub was disconnected from this PC. Fetch the cleanup order with the receipt credential.', receipt: who.receipt, disconnect_url: '/connector/v1/disconnect' });
      // Neither 401 nor 403: every released connector reads those as a refused key, which a linked PC's short prompt pairs again.
      if (saysSuspended && suspensionHolds(req)) return reply.code(423).send({ error: 'suspended', message: SUSPENDED_PC_LINE });
      return refuse(reply, who.held);
    }
    return run(reply, () => fn(who.pc, req, who.credential ?? null, reply));
  };

  const LocalLoginBody = z.object({hold:z.number().int().positive(),public_key:z.string().max(300)}).strict();
  f.post('/connector/v1/short-login',withPc((pc,req,cred)=>{
    if (!cred || !connector.localLoginIssue) throw new KeyError('not_found','Short-lived local logins are unavailable.');
    if (connector.measureOnly(pc) || connector.isLocked(pc)) throw new KeyError('denied','This PC cannot request a short-lived login.');
    const item=LocalLoginBody.parse(req.body ?? {});
    return connector.localLoginIssue(pc,cred,item.hold,item.public_key);
  }));
  f.post('/connector/v1/check-in', withPc((pc, req, cred) => {
    const { body, switches } = takeSwitches(req.body ?? {});
    const checkedIn = connector.checkIn(pc, { ...CheckInBody.parse(body), switches }, cred);
    // Each agent's brief version, next to the skills manifest (docs/agent-library.md §7.2); a measure-only PC runs no agents.
    const briefVersions = briefs && !checkedIn.measure_only ? briefs.versions([...connector.agentsOf(pc)]) : null;
    return { ...checkedIn, project_repositories:true, ...(connector.recoveryPending(pc)?{recovery_pending:true}:{}), ...(briefVersions ? { briefs: briefVersions } : {}), token_wake_budget: true, stop_only_orders: true, denial_receipts: true,
      ...(switches.solo_job_opt_in ? { solo_jobs: true } : {}), ...(switches.solo_files_opt_in ? { solo_files: true, solo_folder_access: true, solo_folder_preflight: true, solo_additional_source: true, solo_project_edits: true, solo_teams: true, solo_apply: true } : {}),
      ...(switches.solo_claude_opt_in ? { solo_claude: true } : {}), ...(switches.solo_hermes_opt_in ? { solo_hermes: true, solo_hermes_job_model: true } : {}),
      ...(switches.solo_files_opt_in && switches.solo_ssh_evidence_opt_in ? { solo_ssh: true, solo_ssh_evidence: true } : {}) };
  }, true));
  // Key handovers waiting for this app key (docs/connector.md, "Receiving a rotated key or a recruit"): descriptions and public key ids, no secret.
  // The app key only: a bridge key or a turn token gets nothing here.
  f.get('/connector/v1/handovers', withPc((pc, _req, cred) => {
    const app = cred ? keys.credential(cred) : null;
    // Under a lockdown of all writes or of this PC the list is refused like the pickup (423), not answered empty.
    if (connector.handoversLocked?.(pc) || connector.isLocked(pc)) throw new KeyError('lockdown', 'Key handovers are locked down by the administrator; nothing is listed until the lockdown is lifted.');
    if (!app || !connector.handovers) return { handovers: [] };
    return { handovers: connector.handovers.list(app) };
  }));
  // The connector cannot take a handover: the PC does not hold the key being rotated, or a recruit's folder broke the rules.
  // The hub cancels it at once (not_on_pc or folder_refused), so the operator sees why instead of waiting 24 hours.
  f.post('/connector/v1/handovers/:id/skip', withPc((pc, req, cred) => {
    const app = cred ? keys.credential(cred) : null;
    if (!app || app.kind !== 'app_key' || !connector.handovers) throw new KeyError('not_found', 'No such handover for this PC.');
    const { reason } = SkipBody.parse(req.body ?? {});
    connector.handovers.skip(app, (req.params as { id: string }).id, reason);
    return { ok: true };
  }));
  // The long poll (the fallback when the stream cannot open): with ?wait=N (at most 25 s) it holds the answer until an order is queued.
  f.get('/connector/v1/orders', async (req, reply) => {
    const who = pcOf(req, false);
    if ('refused' in who) return withPc(() => null)(req, reply);
    const query = req.query as { wait?: string; stop_only?: string };
    const w = Math.min(Number(query.wait ?? 0) || 0, LONG_POLL_MAX_S);
    const stopOnly = query.stop_only === '1';
    return run(reply, async () => {
      // Short polls let a worker retry an update it deferred while draining local work. Long polls keep the normal retry delay.
      const rehanded = req.headers['x-conclave-order-replay'] === '1' ? new Set<string>() : undefined;
      let orders = connector.fetchOrders(who.pc, w <= 0, stopOnly, rehanded);
      if (!orders.length && w > 0 && !connector.measureOnly(who.pc)) {
        const ac = new AbortController();
        req.raw.once('close', () => ac.abort());
        await connector.streams.wait(who.pc, w * 1000, ac.signal);
        if (ac.signal.aborted) return null;
        // Access may have ended while waiting: the same check as at the start.
        const again = pcOf(req, false);
        if ('refused' in again) return withPc(() => null)(req, reply);
        orders = connector.fetchOrders(who.pc, false, stopOnly,rehanded);
      }
      return { orders, ...(rehanded?.size ? {rehanded:[...rehanded]} : {}) };
    });
  });
  // The push stream: Server-Sent Events that only say "orders waiting". One per PC; a measure-only PC opens none (docs/connector.md, "The push stream").
  f.get('/connector/v1/stream', async (req, reply) => {
    const who = pcOf(req, false);
    if ('refused' in who) return withPc(() => null)(req, reply);
    if (connector.isLocked(who.pc)) return reply.code(423).send({ error: 'lockdown', message: 'This PC is locked down: its connector gets no orders and opens no stream until the lockdown is lifted.' });
    if (connector.measureOnly(who.pc)) return reply.code(403).send({ error: 'forbidden', message: 'A compute-machine connector only measures; it opens no push stream.' });
    if (!connector.streams.admit(who.pc)) return reply.code(429).header('retry-after', '30').send({ error: 'rate_limited', message: 'Too many stream openings from this PC. Wait and try again.' });
    const q = req.query as { installation?: string };
    const installation = /^[A-Za-z0-9_-]{6,64}$/.test(q.installation ?? '') ? q.installation! : 'unknown';
    reply.hijack();
    connector.streams.attach(who.pc, reply.raw, { installation, address: req.ip, credential: who.credential ?? null });
  });
  f.post('/connector/v1/solo-job/plan', withPc((pc, req) => {
    if (connector.isLocked(pc)) throw new KeyError('lockdown', 'This PC is locked down.');
    const b = z.object({ job_id: jobId, order: z.string().regex(/^pca_[A-Za-z0-9_-]{1,80}$/), file_jobs: z.boolean().optional(), folder_jobs: z.boolean().optional(), folder_preflight: z.boolean().optional(), additional_source: z.boolean().optional(), ssh_jobs: z.boolean().optional(), ssh_evidence: z.boolean().optional(), project_edits: z.boolean().optional(), claude_jobs: z.boolean().optional(), hermes_jobs: z.boolean().optional(), hermes_job_model: z.boolean().optional(), team_jobs: z.boolean().optional(), apply_jobs: z.boolean().optional() }).strict().parse(req.body ?? {});
    return connector.soloJobs.plan(pc, b.order, b.job_id, { files: b.file_jobs === true, folders: b.folder_jobs === true, preflight: b.folder_preflight === true,
      additionalSource: b.additional_source === true,
      ssh: b.ssh_jobs === true && b.ssh_evidence === true && connector.status(pc).solo_ssh_jobs,
      edits: b.project_edits === true, claude: b.claude_jobs === true, hermes: b.hermes_jobs === true, hermesModel: b.hermes_job_model === true, teams: b.team_jobs === true, apply: b.apply_jobs === true });
  }));
  f.post('/connector/v1/solo-job/ssh-target', withPc((pc, req) => {
    if (connector.isLocked(pc)) throw new KeyError('lockdown', 'This PC is locked down.');
    if (connector.measureOnly(pc) || !connector.status(pc).solo_ssh_jobs)
      throw new KeyError('forbidden', 'This PC cannot run SSH jobs.');
    const b = z.object({ job_id: jobId, order: z.string().regex(/^pca_[A-Za-z0-9_-]{1,80}$/), alias: soloSshTarget }).strict().parse(req.body ?? {});
    return connector.soloJobs.registerSshTarget(pc, b.order, b.job_id, b.alias);
  }));
  f.post('/connector/v1/recovery-receipts',withPc((pc,req)=>{
    const {ids}=z.object({ids:z.array(z.string().regex(/^pca_[A-Za-z0-9_-]{1,80}$/)).max(100)}).strict().parse(req.body);
    return {needed:connector.recoveryReceipts(pc,ids)};
  }));
  f.post('/connector/v1/orders/:id/uncertain',withPc((pc,req)=>{
    const {id}=req.params as {id:string};
    return connector.holdUncertain(pc,id);
  }));
  const orderResultRoute = '/connector/v1/orders/:id/result';
  // Log the route pattern only. The unmatched URL, parser error, schema paths and request body can include private data.
  f.addHook('onResponse', async (req, reply) => {
    if (req.method !== 'POST' || !req.is404 || reply.statusCode !== 404) return;
    const path = req.url.split('?', 1)[0]!;
    if (path.startsWith('/connector/v1/orders/') && path.replace(/\/$/, '').endsWith('/result'))
      req.log.info({ event: 'connector.order_result_rejected', route: orderResultRoute, status: 404, reason: 'route_not_found', expected: false }, 'Connector result route was not found');
  });
  const OrderResultBody = z.object({ state: z.enum(['done', 'failed']), result: z.unknown().optional() }).strict();
  const receiveOrderResult = async (pc: string, id: string, b: z.infer<typeof OrderResultBody>) => {
    const kind = connector.orderKind(pc, id);
    if (kind === null) throw new KeyError('not_found', 'Order not found');
    if (kind === 'solo_start' || kind === 'solo_cleanup') return connector.reportOrder(pc, id, b.state, soloResult.parse(b.result ?? null));
    if (kind === 'open_console' && b.state === 'done') {
      z.null().optional().parse(b.result);
      return connector.reportOrder(pc, id, 'done', null);
    }
    if (kind === 'work_grant' && b.state === 'done') return connector.reportOrder(pc, id, 'done', z.object({ code: z.enum(WORK_GRANT_CODES) }).strict().parse(b.result));
    if (kind === 'work_access' && b.state === 'done') return connector.reportOrder(pc, id, 'done', z.object({ code: z.enum(WORK_ACCESS_CODES) }).strict().parse(b.result));
    if (kind === 'transfer_key') return connector.reportOrder(pc, id, b.state, TransferKeyResult.parse(b.result ?? {}));
    if (kind === 'pack') {
      if (b.state === 'failed') return connector.reportOrder(pc, id, 'failed', PackFailed.parse(b.result ?? {}));
      const done = PackDone.parse(b.result);
      // The hub checks the chunks it holds against the size and SHA-256 the source reports before it stages them (§2.2 step 4).
      const bad = packs ? await packs.check(pc, connector.orderPayload(pc, id), done) : null;
      return bad ? connector.reportOrder(pc, id, 'failed', { code: bad }) : connector.reportOrder(pc, id, 'done', done);
    }
    // A check's result is bounded and typed; other kinds report at most a short reason.
    // A module's order kind checks its own result (modules/contributions.ts).
    const spec = connector.contrib.orderKinds.get(kind);
    const result = spec ? spec.result(b.state, b.result) : kind === 'check' && b.state === 'done' ? CheckResult.parse(b.result) : kind === 'restore' ? RestoreResult.parse(b.result ?? {}) : kind === 'deliver' ? DeliverResult.parse(b.result ?? {}) : kind === 'release' ? ReleaseResult.parse(b.result ?? {}) : z.object({ reason: line.optional() }).strict().optional().parse(b.result);
    return connector.reportOrder(pc, id, b.state, result ?? null);
  };
  f.post(orderResultRoute, { onError: async (req, _reply, error) => {
    const status = error.statusCode;
    const reason = status === 413 ? 'body_too_large' : status === 415 ? 'unsupported_content_type'
      : status === 400 && !(error instanceof z.ZodError) && !(error instanceof KeyError) ? 'invalid_request_body' : null;
    if (reason) req.log.warn({ event: 'connector.order_result_rejected', route: orderResultRoute, status, reason, expected: false }, 'Connector result could not be read');
  } }, withPc(async (pc, req) => {
    const id = (req.params as { id: string }).id;
    const parsed = OrderResultBody.safeParse(req.body ?? {});
    try {
      if (!parsed.success) throw parsed.error;
      return await receiveOrderResult(pc, id, parsed.data);
    } catch (error) {
      let reason: OrderResultRejection | undefined;
      if (error instanceof z.ZodError) reason = parsed.success ? 'invalid_result' : 'invalid_envelope';
      else if (error instanceof KeyError) {
        if (error.code === 'not_found') reason = 'order_unavailable';
        else if (error.code === 'contains_key') reason = 'contains_key';
        else if (error.code === 'conflict' || error.code === 'invalid_state') reason = 'result_conflict';
        else if (error.code === 'invalid_argument') reason = 'invalid_result';
      }
      if (reason) {
        const status = error instanceof KeyError ? STATUS[error.code] ?? 400 : 400;
        const diagnostic = { event: 'connector.order_result_rejected', route: orderResultRoute, status, reason };
        try {
          const { recorded, ...detail } = connector.recordOrderResultRejection(pc, id, reason);
          if (recorded) req.log.warn({ ...diagnostic, ...detail }, 'Connector result rejected');
          else req.log.info({ ...diagnostic, ...detail }, 'Connector result rejected');
        } catch {
          req.log.warn(diagnostic, 'Connector result rejected; action diagnostic could not be saved');
        }
      }
      throw error;
    }
  }));
  // Soul and data (docs/checkout.md §2.2): the member's PC uploads its sealed chunks while its pack order is open; the target
  // reads them while the pack is staged. Raw ciphertext, at most 4 MiB and 16 bytes a chunk, never readable on the hub.
  if (packs) {
    const packRef = z.object({ checkout: z.string().regex(/^cko_[A-Za-z0-9_-]{1,40}$/), agent: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), idx: z.coerce.number().int().min(0).max(PACK_CHUNKS_MAX - 1) }).strict();
    f.register(async (s) => {
      if (s.hasContentTypeParser('application/octet-stream')) s.removeContentTypeParser('application/octet-stream');
      s.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: PACK_CHUNK_MAX }, (_r, body, done) => done(null, body));
      s.put('/connector/v1/packs/:checkout/:agent/:idx', { bodyLimit: PACK_CHUNK_MAX }, withPc(async (pc, req) => {
        if (connector.isLocked(pc)) throw new KeyError('lockdown', 'This PC is locked down: it sends no data until the lockdown is lifted.');
        const p = packRef.parse(req.params ?? {});
        if (!Buffer.isBuffer(req.body)) throw new KeyError('invalid_argument', 'body: the sealed chunk as application/octet-stream');
        return packs.putChunk(pc, p.checkout, p.agent, p.idx, req.body);
      }));
    });
    f.get('/connector/v1/packs/:checkout/:agent/:idx', async (req, reply) => {
      const who = pcOf(req, false);
      if ('refused' in who) return refuse(reply, who.held);
      if (connector.isLocked(who.pc)) return reply.code(423).send({ error: 'lockdown', message: 'This PC is locked down: it gets no data until the lockdown is lifted.' });
      return run(reply, async () => {
        const p = packRef.parse(req.params ?? {});
        const buf = await packs.getChunk(who.pc, p.checkout, p.agent, p.idx);
        return reply.code(200).type('application/octet-stream').header('Cache-Control', 'no-store').send(buf);
      });
    });
  }
  f.post('/connector/v1/orders/:id/progress', withPc((pc, req) => {
    const b = z.object({ note: line, start_lines: z.array(z.string().max(400)).max(40).optional() }).strict().parse(req.body ?? {});
    return connector.progressOrder(pc, (req.params as { id: string }).id, b);
  }));
  // Turn tokens (docs/connector.md, "Isolation levels"): the connector asks for one per run, renews it while the run lives and ends it with the turn.
  // The session key goes in this body only, from the connector to the hub; a session never sees one.
  f.post('/connector/v1/turn-tokens', withPc((pc, req) => {
    const b = z.object({ session_key: z.string().min(10).max(200), run: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/), task_launch: z.uuid().optional(),
      // A run the connector started says what it may do (migration 0271); a chat a person opened says nothing.
      access: z.object({ shell: z.boolean(), folders: z.boolean() }).strict().optional() }).strict().parse(req.body ?? {});
    return connector.issueTurn(pc, b.session_key, b.run, b.task_launch, b.access);
  }, false, true)); // a suspended PC hears so (423 suspended), so its chats can say it rather than blame the key
  const renewRoute = '/connector/v1/turn-tokens/renew';
  f.post(renewRoute, withPc((pc, req) => {
    const { token } = z.object({ token: z.string().max(100) }).strict().parse(req.body ?? {});
    try { return connector.renewTurn(pc, token); }
    catch (error) {
      if (error instanceof KeyError && error.code === 'paused')
        req.log.info({ event: 'connector.turn_renewal_refused', route: renewRoute, status: 409, reason: 'team_paused', expected: true }, 'Connector turn ended because the team is paused');
      throw error;
    }
  }));
  f.post('/connector/v1/turn-tokens/revoke', withPc((pc, req) => {
    const b = z.object({ token: z.string().max(100), reason: z.enum(['turn_ended', 'leak_found']).optional() }).strict().parse(req.body ?? {});
    return connector.revokeTurn(pc, b.token, b.reason);
  }));
  // Folders the connector allowed without a click at the upgrade to turn tokens (registered before it, unchanged since): one audit entry each.
  const denialReceipt = z.string().regex(/^[a-f0-9]{64}$/).optional();
  const denialBatch = z.object({ denied: z.array(z.discriminatedUnion('what', [
    z.object({ what: z.literal('folder'), agent: z.string().max(100), receipt: denialReceipt }).strict(),
    z.object({ what: z.literal('pickup'), request: z.string().max(100), receipt: denialReceipt }).strict(),
  ])).max(50) }).strict();
  f.post('/connector/v1/folders-denied', withPc((pc, req) => {
    const { denied } = denialBatch.parse(req.body ?? {});
    return tx(db, () => connector.foldersDenied(pc, denied));
  }));
  f.post('/connector/v1/folders-allowed-with-pickup', withPc((pc, req) => connector.foldersAllowedWithPickup(pc, z.object({ allowed: z.array(z.object({ agent_id: z.string().max(100), ref: z.string().max(100) }).strict()).max(100) }).strict().parse(req.body ?? {}).allowed)));
  f.post('/connector/v1/folders-grandfathered', withPc((pc, req) => connector.foldersGrandfathered(pc, z.object({ agents: z.array(z.string().max(100)).max(200) }).strict().parse(req.body ?? {}).agents)));
  // The agent folders the connector registered: each becomes a proposed folder row, for the operator to approve (docs/connector.md, "Folders").
  f.post('/connector/v1/folders', withPc((pc, req) => connector.proposeFolders(pc, z.object({ folders: z.array(z.object({ agent: z.string().max(100), agent_id: z.string().max(100).optional(), path: z.string().max(600) }).strict()).max(200) }).strict().parse(req.body ?? {}).folders)));
  // The wake: a run's state (a heartbeat rides on it) and the completion check after it (docs/connector.md, "The wake").
  const wakeId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
  // A run's start report carries the brief version written before it started (docs/agent-library.md §8): that run counts as
  // having read every directive in it. Only a run's start (running) records it; the report itself is unchanged.
  const reportWithBrief = (pc: string, b: Parameters<Connector['wakeReport']>[1] & { brief_version?: string }) => {
    const { brief_version, ...report } = b;
    const r = connector.wakeReport(pc, report);
    if (brief_version && briefs && report.state === 'running' && connector.agentsOf(pc).has(report.agent_id)) briefs.delivered(report.agent_id, brief_version);
    return r;
  };
  // The brief for an agent of this PC (docs/agent-library.md §10): the app key only; any other agent is not found.
  f.get('/connector/v1/brief/:agent', withPc((pc, req) => {
    const agent = wakeId.parse((req.params as { agent: string }).agent);
    const mine = !!briefs && connector.agentsOf(pc).has(agent);
    const b = mine ? briefs!.forConnector(agent) : null;
    if (!b) throw new KeyError('not_found', 'Agent not found on this PC');
    return { version: b.version, text: b.text, files: b.files, size: b.size, shortened: b.shortened.map((x) => x.id) };
  }));
  f.post('/connector/v1/wake/report', withPc((pc, req) => reportWithBrief(pc, z.object({ brief_version: z.string().regex(/^[0-9a-f]{12}$/).optional(), agent_id: wakeId, state: z.enum(WAKE_STATES), run: wakeId.optional(), turn: wakeId.optional(), task: wakeId.optional(), route_epoch: count.optional(), session_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).optional(), last_activity: count.optional(), resumes_at: count.optional(), waiting_on: wakeId.optional(), problem: z.enum(WAKE_PROBLEMS).optional(), denial: z.object({ tool: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), path: z.string().max(200).optional(), remote_control: z.literal(false).optional(), cause: z.enum(REFUSAL_CAUSES).optional() }).strict().optional() }).strict().parse(req.body ?? {}))));
  f.post('/connector/v1/wake/check', withPc((pc, req) => {
    const b = z.object({ agent_id: wakeId, task: wakeId.optional(), route_epoch: count.optional() }).strict().parse(req.body ?? {});
    return connector.wakeCheck(pc, b.agent_id, b.task, b.route_epoch);
  }));
  f.post('/connector/v1/wake/validate', withPc((pc, req) => connector.wakeValidate(pc,
    z.object({ agent_id: wakeId, task: wakeId, turn: wakeId.optional(), order: wakeId.optional(), route_epoch: count.optional() }).strict().parse(req.body ?? {}))));
  f.post('/connector/v1/wake/admit', withPc((pc, req) => connector.admitWake(pc, z.object({
    agent_id: wakeId, run: z.uuid(), task: wakeId.optional(), order: wakeId.optional(), turn: wakeId.optional(), route_epoch: count.optional(), answer_only: z.boolean().optional(),
  }).strict().parse(req.body ?? {}))));
  f.post('/connector/v1/wake/settle', withPc((pc, req) => connector.settleWake(pc, z.object({
    agent_id: wakeId, run: z.uuid(), counters: counterSchema.nullable(), cancelled: z.boolean().optional(), budget_stop: z.boolean().optional(),
  }).strict().parse(req.body ?? {}))));
  f.post('/connector/v1/wake/answer-plan', withPc((pc, req) => {
    const b = z.object({ agent_id: wakeId, order: wakeId }).strict().parse(req.body ?? {});
    return connector.answerOnlyPlan(pc, b.agent_id, b.order);
  }));
  f.post('/connector/v1/wake/answer-result', withPc((pc, req) => connector.finishAnswerOnly(pc, z.object({
    agent_id: wakeId, order: wakeId, request_id: wakeId, attempt: count, answer: z.string().trim().min(1).max(4000),
  }).strict().parse(req.body ?? {}))));
  // The connector's own file tool is gone since 1.0.20: a woken Claude run edits with its own tools in folders the PC user approved
  // (docs/connector.md, "Work folders"). An older connector still asking hears plainly that it must update.
  f.post('/connector/v1/agent-work-files', withPc((_pc, _req, _credential, reply) => {
    reply.code(410);
    return { error: 'connector_outdated', message: 'Update your connector: the work file tool was replaced by work folders on the connector screen.' };
  }));
  f.post('/connector/v1/agent-model', withPc((pc, req) => connector.agentModel(pc, z.object({ agent_id: wakeId }).strict().parse(req.body ?? {}).agent_id)));
  f.post('/connector/v1/agent-role', withPc((pc, req) => connector.agentRole(pc, z.object({ agent_id: wakeId }).strict().parse(req.body ?? {}).agent_id, (id) => roles?.roleFile(id) ?? null)));
  f.get('/connector/v1/versions/approved', withPc(() => ({ versions: connector.approvedVersions() })));
  // The update the connector just tried (docs/connector.md, "Releases on the hub"): fixed codes only, never text; the hub has its own sentences.
  f.post('/connector/v1/update-result', withPc((pc, req) => {
    const b = z.object({ version, ok: z.boolean(), reason: z.string().regex(/^[a-z_]{1,40}$/).nullable().optional(), source: z.enum(['hub', 'github', 'hub+github']).nullable().optional() }).strict().parse(req.body ?? {});
    return connector.reportUpdate(pc, b);
  }));
  // The PC's own setup timeline, for the connector's local screen (docs/connector.md, "Pairing").
  f.get('/connector/v1/setup', withPc((pc) => { const { retired: _retired, ...t } = connector.timeline(pc, { forConnector: true }); return t; }, false, true));
  f.post('/connector/v1/messages/shown', withPc((pc, req) => {
    const b = z.object({ agent_id: z.string().max(100), room_id: z.string().max(100), seq: count }).strict().parse(req.body ?? {});
    return connector.reportShown(pc, b.agent_id, b.room_id, b.seq);
  }));
  // The reminder line's counts for one agent of this PC: numbers and sender labels only, read-only (docs/connector.md, "The one reminder line").
  f.post('/connector/v1/messages/unread', withPc((pc, req) => {
    const b = z.object({ agent_id: z.string().max(100) }).strict().parse(req.body ?? {});
    const m = connector.unreadSummary(pc, b.agent_id);
    let d = 0; try { d = directives?.unreadIds(b.agent_id).length ?? 0; } catch { d = 0; }
    return { ...m, directives: d };
  }));
  f.post('/connector/v1/usage', withPc((pc, req) => {
    const row = z.object({ agent_id: z.string().max(100), client: z.enum(CLIENTS), model: z.string().max(100), input_tokens: count, output_tokens: count,
      cache_read_tokens: count, cache_write_tokens: count, sessions: count, turns: count.nullish() }).strict();
    const skill = z.object({ agent_id: z.string().max(100), skill: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/i), calls: count }).strict();
    const b = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), rows: z.array(z.unknown()).max(500), skills: z.array(z.unknown()).max(2000).optional() }).strict().parse(req.body ?? {});
    return connector.reportUsage(pc, b.day, b.rows.map((value) => {
      const parsed = row.safeParse(value);
      return parsed.success ? parsed.data : null;
    }), (b.skills ?? []).map((value) => {
      const parsed = skill.safeParse(value);
      return parsed.success ? parsed.data : null;
    }));
  }));

  // Disconnect: the receipt credential only, which works after the PC's own keys are dead.
  const receipt = (req: FastifyRequest) => {
    const k = bearer(req);
    if (!k) return null;
    try { return connector.verifyReceipt(k); } catch (e) { if (e instanceof KeyError) return null; throw e; }
  };
  f.get('/connector/v1/disconnect', async (req, reply) => {
    const a = receipt(req); if (!a) return refuse(reply);
    return run(reply, () => ({ order: connector.fetchDisconnect(a) }));
  });
  f.post('/connector/v1/disconnect/result', async (req, reply) => {
    const a = receipt(req); if (!a) return refuse(reply);
    return run(reply, () => {
      const b = z.object({ state: z.enum(['removed', 'needs_attention', 'cleanup_off']), left: z.array(line).max(20).optional() }).strict().parse(req.body ?? {});
      return connector.reportDisconnect(a, b.state, b.left ?? []);
    });
  });

  // A module's connector route (docs/modules.md, "Connector routes"): the same PC authentication and answers as core's own.
  return (r, on, name) => {
    const answer = (pc: string, req: FastifyRequest, reply: FastifyReply) => {
      const call: ConnectorCall = { pc, params: (req.params ?? {}) as Record<string, string>, query: req.query, body: req.body, reply,
        agents: () => connector.agentsOf(pc), scrub: (v) => connector.scrubReport(pc, v) };
      if (r.lockdown && connector.isLocked(pc)) return reply.code(423).send({ error: 'lockdown', message: r.lockdown });
      if (on()) return r.handler(connector.hub, call);
      // The hub's gate answers first for a route without whenOff; this holds wherever the route was mounted.
      return r.whenOff ? r.whenOff(connector.hub, call) : reply.code(404).send({ error: 'module_disabled', message: `The ${name} module is off on this hub.` });
    };
    f.route({ method: r.method, url: r.url, ...(r.whenOff ? { config: { answersWhenOff: true } } : {}),
      handler: r.receipt === false
        ? async (req, reply) => {
          const who = pcOf(req, false);
          if ('refused' in who) return refuse(reply, who.held);
          return run(reply, () => answer(who.pc, req, reply));
        }
        : withPc((pc, req, _credential, reply) => answer(pc, req, reply)) });
  };
}
