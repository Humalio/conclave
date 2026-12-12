/** Admin routes for the connector (docs/connector.md, "Hub route contract"): timeline, PC actions, Disconnect, versions, messages, usage. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { Keys } from '../keys/keys.js';
import { ACTION_KINDS, DESTINATION_RE, type Connector } from '../connector/connector.js';
import type { Messaging } from '../messaging/messaging.js';
import { PRICES_DATE, EUR_PER_USD } from '../connector/prices.js';
import { configSchema } from '../connector/wakeBudget.js';
import { jobId, soloFolderGrant, soloOutputName, soloRunAs, soloSshTarget, soloWorkKind } from '../connector/soloJobs.js';
import { workDestination } from '../connector/workDestination.js';
import { validModel } from '../checkout/fields.js';
import type { HubReleases, HubReleaseInfo } from '../connector/hubReleases.js';
import type { MachineWork } from '../teams/machineWork.js';

/** The largest upload of one release file: the bundle's limit (deploy/client/connector/release.mjs MAX_BUNDLE) and a byte to tell it apart. */
const RELEASE_UPLOAD_MAX = 25 * 1024 * 1024 + 1;

export function registerConnectorApi(api: FastifyInstance, d: { keys: Keys; connector: Connector; messaging: Messaging; hubReleases?: HubReleases | null; machineWork?: MachineWork | null }, actor: (req: FastifyRequest) => Actor): void {
  const { keys, connector: cn } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const pc = (req: FastifyRequest) => { const id = idOf(req); if (!keys.machine(id)) throw new KeyError('not_found', 'PC not found'); return id; };
  const soloOrder = z.string().regex(/^pca_[A-Za-z0-9_-]{1,80}$/);
  const validateSoloPlacement = (b: z.infer<typeof workDestination> & { work_kind: 'files' | 'answer'; ssh_target?: string; model?: string }) => {
    cn.validateWorkDestination(b);
    const status = cn.status(b.machine_id);
    if (b.model && (b.client !== 'hermes' || b.work_kind !== 'files'))
      throw new KeyError('invalid_argument', 'Choose Hermes with Files to select a model.');
    if (b.model && !status.hermes_models.some(model => model === b.model))
      throw new KeyError('invalid_state', 'Choose a model reported by Hermes on the selected PC.');
    if (b.ssh_target && (b.work_kind !== 'files' || !status.solo_ssh_jobs)) throw new KeyError('invalid_state', 'Choose Files and a connector that supports SSH jobs.');
    if (b.work_kind === 'answer' && b.client === 'hermes') throw new KeyError('invalid_state', 'Hermes is available for file jobs.');
    if (b.work_kind === 'files' && (!status.solo_file_jobs || (b.client === 'claude' && !status.solo_claude_jobs) ||
        (b.client === 'hermes' && !status.solo_hermes_jobs)))
      throw new KeyError('invalid_state', 'This connector does not support file jobs with the selected client.');
  };

  api.get('/api/solo-jobs', async () => {
    cn.expireNow();
    return { jobs: cn.soloJobs.active() };
  });
  api.post('/api/solo-jobs', async (req) => {
    const b = workDestination.extend({ work_kind: soloWorkKind.default('answer'), run_as: soloRunAs.default('agent'), brief: z.string().max(4000).refine(s => s.trim().length > 0),
      ssh_target: soloSshTarget.optional(), model: z.string().refine(validModel).optional(), start_key: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
      recover_existing: z.literal(true).optional() }).parse(req.body ?? {});
    return cn.soloJobs.start(b, actor(req), () => {
      if (b.run_as === 'team' && b.work_kind !== 'files') throw new KeyError('invalid_argument', 'Choose Files for a temporary team.');
      validateSoloPlacement(b);
    }, b.recover_existing);
  });
  api.post('/api/solo-jobs/:id/retry-ssh', async (req) => {
    const b = z.object({ order: soloOrder }).strict().parse(req.body ?? {});
    return { job: cn.soloJobs.retrySsh(jobId.parse(idOf(req)), b.order, actor(req)) };
  });
  api.post('/api/solo-jobs/:id/retry-setup', async (req) => {
    const { order } = z.object({ order: soloOrder }).strict().parse(req.body ?? {});
    return { job: cn.soloJobs.retrySetup(jobId.parse(idOf(req)), order, actor(req)) };
  });
  api.post('/api/solo-jobs/:id/continue', async (req) => {
    const { order, ...choice } = z.union([
      z.object({ order: soloOrder, work_kind: z.literal('files') }).strict(),
      z.object({ order: soloOrder, clarification: z.string().trim().min(1).max(1000) }).strict(),
    ]).parse(req.body ?? {});
    return { job: cn.soloJobs.continueText(jobId.parse(idOf(req)), order, choice, actor(req), validateSoloPlacement) };
  });
  api.post('/api/solo-jobs/:id/folder-decision', async (req) => {
    const b = z.object({ order: soloOrder, grant: soloFolderGrant.nullable() }).strict().parse(req.body ?? {});
    return { job: cn.soloJobs.decideFolder(jobId.parse(idOf(req)), b.order, b.grant, actor(req), (machine_id, grant, client) => {
        const folder = cn.status(machine_id).destinations?.find(d => d.id === grant.destination_id && d.source_read === true);
        if (!folder?.approval || folder.source_approval !== grant.approval)
          throw new KeyError('invalid_state', 'Check this hub’s job folder access on the PC and try again.');
        cn.validateWorkDestination({ machine_id, client, destination_id: folder.id, approval: folder.approval });
      }) };
  });
  api.post('/api/solo-jobs/:id/accept', async (req) => {
    const b = z.object({ keep: z.array(soloOutputName).max(20).optional(), apply_project: z.boolean().optional(), local_cleanup: z.literal(true).optional() }).strict().parse(req.body ?? {});
    return { job: cn.soloJobs.accept(jobId.parse(idOf(req)), actor(req), b.keep, b.apply_project, b.local_cleanup) };
  });
  api.post('/api/solo-jobs/:id/abandon', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return { job: cn.soloJobs.abandon(jobId.parse(idOf(req))) };
  });

  api.get('/api/pcs/:id/setup-timeline', async (req) => cn.timeline(pc(req)));
  api.get('/api/pcs/:id/actions', async (req) => ({ actions: cn.actions(pc(req)), held_orders: cn.heldOrders(pc(req)) }));
  api.post('/api/pcs/:id/actions', async (req) => {
    const b = z.object({ kind: z.enum(ACTION_KINDS), checkout_id: z.string().max(100).optional(), destination_id: z.string().regex(DESTINATION_RE).optional(), version: z.string().max(40).optional() }).strict().parse(req.body ?? {});
    return { action: cn.createAction(pc(req), b, actor(req)) };
  });
  api.post('/api/pcs/:id/actions/:aid/cancel', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return { action: cn.cancelAction(pc(req), (req.params as { aid: string }).aid, actor(req)) };
  });
  // Clean up the retired agents' folder entries on this PC (docs/connector.md, "Clean up retired agents"): one release order.
  api.post('/api/pcs/:id/cleanup-retired', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return cn.cleanupRetired(pc(req), actor(req));
  });
  api.post('/api/pcs/:id/disconnect', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return cn.disconnect(pc(req), actor(req));
  });
  // The agent's woken runs and the operator's Stop (docs/connector.md, "The wake"). Admin only, as every route here.
  const agent = (req: FastifyRequest) => { const id = idOf(req); if (!keys.agent(id)) throw new KeyError('not_found', 'agent not found'); return id; };
  api.post('/api/agents/:id/work-folder', async (req) => {
    const b = z.object({ team_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), folder: z.string().trim().min(1).max(600) }).strict().parse(req.body ?? {});
    return cn.grantWorkFolder(agent(req), b.folder, b.team_id, actor(req));
  });
  const workId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
  api.get('/api/work-permission-questions', async (req) => {
    const q = z.object({ team: workId.optional(), project: workId.optional(), agent: workId.optional() }).strict().parse(req.query ?? {});
    return { questions: cn.workPermissionQuestions(q.team, q.project, q.agent) };
  });
  api.post('/api/agents/:id/work-permission', async (req) => {
    const b = z.object({ team_id: workId, mode: z.enum(['unrestricted', 'max_security', 'on_demand']), approver: z.enum(['operator', 'coordinator']).optional() }).strict()
      .refine(b => !b.approver || b.mode === 'on_demand').parse(req.body ?? {});
    return cn.grantWorkFolder(agent(req), '', b.team_id, actor(req), undefined, b.mode, b.approver);
  });
  api.post('/api/agents/:id/work-permission/answer', async (req) => {
    const b = z.object({ team_id: workId, episode: z.string().regex(/^\d{1,20}$/), mode: z.enum(['specific', 'unrestricted']) }).strict().parse(req.body ?? {});
    return cn.answerWorkPermission(agent(req), b.team_id, b.episode, b.mode, actor(req));
  });
  api.get('/api/agents/:id/wake', async (req) => {
    const runs = cn.wakeRunsOf(agent(req));
    return { run: runs[0] ?? null, runs };
  });
  api.post('/api/agents/:id/wake/stop', async (req) => {
    const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
    const b = z.object({ run_id: id.nullable().optional(), pc_id: id.optional() }).strict().parse(req.body ?? {});
    return cn.stopRun(agent(req), actor(req), b.run_id, b.pc_id);
  });
  // Wake again: one new delivery of work the agent holds; a team filter selects its pending operator requests.
  api.post('/api/agents/:id/wake/again', async (req) => {
    const b = z.object({ task_id: z.string().min(1).max(100).optional(), team_id: z.string().min(1).max(100).optional() })
      .strict().refine((value) => !(value.task_id && value.team_id), 'Choose one task or one team.').parse(req.body ?? {});
    return cn.wakeAgain(agent(req), actor(req), b.task_id, b.team_id);
  });
  // Work on this machine (docs/connector.md): what agents report doing there, with machine holds and GPU leases from their modules.
  api.get('/api/pcs/:id/work', async (req) => {
    const id = pc(req);
    return d.machineWork ? d.machineWork.list(id) : { work: [], open: 0, ended: 0 };
  });
  api.get('/api/pcs/:id/usage', async (req) => {
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).optional() }).parse(req.query ?? {});
    return cn.usage(pc(req), q.days ?? 30);
  });
  // Usage per agent (one line per PC) and per team (one line per current member), admin only like the PC's view.
  const days = (req: FastifyRequest) => z.object({ days: z.coerce.number().int().min(1).max(90).optional() }).parse(req.query ?? {}).days ?? 30;
  const historyDays = (req: FastifyRequest) => z.object({ days: z.coerce.number().int().min(1).max(400).optional() }).parse(req.query ?? {}).days ?? 7;
  api.get('/api/agents/:id/usage', async (req) => {
    const id = idOf(req);
    if (!keys.agent(id)) throw new KeyError('not_found', 'Agent not found');
    return cn.usageOf([id], days(req), 'pc');
  });
  // How full an agent's context is (design 3c), and Reset: the operator may reset any agent (audited in the connector).
  api.get('/api/agents/:id/context', async (req) => {
    const id = idOf(req);
    if (!keys.agent(id)) throw new KeyError('not_found', 'Agent not found');
    return cn.contextOf(id);
  });
  // The same over time (operator only, like usage): readings kept under the PC's usage opt-in for 400 days, 1 to 400 days back.
  api.get('/api/agents/:id/context/history', async (req) => {
    const id = idOf(req);
    if (!keys.agent(id)) throw new KeyError('not_found', 'Agent not found');
    return cn.contextHistoryOf(id, historyDays(req));
  });
  api.get('/api/teams/:id/context/history', async (req) => {
    const members = cn.teamAgents(idOf(req));
    if (!members) throw new KeyError('not_found', 'Team not found');
    return { days: historyDays(req), agents: cn.contextHistoryOfMany(members, historyDays(req)) };
  });
  api.get('/api/teams/:id/context', async (req) => {
    const members = cn.teamAgents(idOf(req));
    if (!members) throw new KeyError('not_found', 'Team not found');
    return { agents: cn.contextOfMany(members) };
  });
  api.post('/api/agents/:id/reset', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    const id = idOf(req);
    if (!keys.agent(id)) throw new KeyError('not_found', 'Agent not found');
    return { ...cn.resetAgent(id, actor(req)), context: cn.contextOf(id) };
  });
  api.get('/api/teams/:id/usage', async (req) => {
    const members = cn.teamAgents(idOf(req));
    if (!members) throw new KeyError('not_found', 'Team not found');
    return cn.usageOf(members, days(req), 'agent');
  });
  api.get('/api/teams/:id/wake-budget', async (req) => {
    const id = idOf(req);
    if (!cn.teamAgents(id)) throw new KeyError('not_found', 'Team not found');
    const q = z.object({ day: z.iso.date().optional() }).strict().parse(req.query ?? {});
    return cn.wakeBudget.view(id, q.day ? Date.parse(q.day) : undefined);
  });
  api.put('/api/teams/:id/wake-budget', async (req) => {
    const id = idOf(req);
    if (!cn.teamAgents(id)) throw new KeyError('not_found', 'Team not found');
    const b = z.object({ budget: configSchema.nullable() }).strict().parse(req.body ?? {});
    cn.wakeBudget.set(id, b.budget);
    return cn.wakeBudget.view(id);
  });

  // The estimated cost of the last 7 days in euros for every team and agent in one call (operator only); the console shows it on the team page, Home's Teams card and the agent Overview.
  api.get('/api/usage/week-cost', async () => {
    const teams = cn.teamIds(), members = Object.fromEntries(teams.map((t) => [t, cn.teamAgents(t) ?? []]));
    const agents = cn.weekCostOf(Object.values(members).flat());
    const byTeam = Object.fromEntries(teams.map((t) => {
      const L = members[t]!.map((a) => agents[a]!), on = L.filter((x): x is Extract<typeof x, { shared: true }> => x.shared);
      const tok = (k: 'input' | 'output' | 'cache_read' | 'cache_write' | 'total') => on.reduce((n, x) => n + x.tokens[k], 0);
      return [t, on.length ? { shared: true as const, eur: Math.round(on.reduce((n, x) => n + x.eur, 0) * 100) / 100, unpriced: on.some((x) => x.unpriced), tokens: { input: tok('input'), output: tok('output'), cache_read: tok('cache_read'), cache_write: tok('cache_write'), total: tok('total') }, agents_not_shared: L.length - on.length } : { shared: false as const, why: 'not_shared' as const }];
    }));
    return { currency: 'EUR', days: 7, prices_date: PRICES_DATE, eur_per_usd: EUR_PER_USD, teams: byTeam, agents };
  });

  // Each version says whether the hub holds its signed release (checked, with the manifest's date and key) and which PCs refused it, and why.
  api.get('/api/connector/versions', async () => {
    const held = d.hubReleases?.all() ?? new Map<string, HubReleaseInfo>();
    const refusals = cn.updateRefusals();
    return { versions: cn.versions().map((v) => {
      const h = held.get(v.version);
      return { ...v, hub_release: h ? { checked: true, checked_at: h.checked_at, created_at: h.created_at, key_id: h.key_id, files: h.files.length, size: h.files.reduce((n, f) => n + f.size, 0) } : null, update_refused: refusals.get(v.version) ?? [] };
    }), auto_approve: cn.autoApprove() };
  });
  // The release script uploads a signed release to the hub, one raw file per request (docs/connector-release.md, "Upload to the hub").
  // Admin session and CSRF, as every route here; each upload is audited, and the hub checks the files against the release keys.
  if (d.hubReleases) {
    const hr = d.hubReleases;
    api.register(async (s) => {
      if (s.hasContentTypeParser('application/octet-stream')) s.removeContentTypeParser('application/octet-stream');
      s.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: RELEASE_UPLOAD_MAX }, (_r, body, done) => done(null, body));
      // The session and CSRF checks run before the handler, after the body is read: a request with no session cookie or no CSRF
      // header is turned away before its up to 25 MB are read. The full check still follows.
      s.addHook('onRequest', async (req, reply) => {
        if (!req.headers.cookie) return reply.code(401).send({ error: 'unauthenticated', message: 'Sign in first.' });
        if (typeof req.headers['x-csrf-token'] !== 'string') return reply.code(403).send({ error: 'csrf', message: 'Missing or wrong x-csrf-token header.' });
      });
      s.put('/api/connector/versions/:version/files/:name', { bodyLimit: RELEASE_UPLOAD_MAX, config: { bodyLimitMessage: 'A release file is at most 25 MB.' } }, async (req) => {
        const { version, name } = req.params as { version: string; name: string };
        if (!Buffer.isBuffer(req.body)) throw new KeyError('invalid_argument', 'Send the file as raw bytes (content-type application/octet-stream).');
        return { upload: await hr.upload(version, name, req.body, actor(req)) };
      });
    });
  }
  api.put('/api/connector/auto-approve', async (req) => ({ auto_approve: cn.setAutoApprove(z.object({ on: z.boolean() }).strict().parse(req.body ?? {}).on, actor(req)) }));
  api.post('/api/connector/versions', async (req) => ({ version: cn.addVersion(z.object({ version: z.string().max(40) }).strict().parse(req.body ?? {}).version, actor(req)) }));
  for (const s of ['approve', 'refuse'] as const) {
    api.post(`/api/connector/versions/:version/${s}`, async (req) => ({ version: cn.decideVersion((req.params as { version: string }).version, s === 'approve' ? 'approved' : 'refused', actor(req), s === 'approve' ? z.object({ installer_sha256: z.string().optional() }).strict().parse(req.body ?? {}).installer_sha256 : undefined) }));
  }

  // Who has been delivered, shown and has read each message of a conversation: positions per agent, the console works out each message.
  api.get('/api/conversations/:roomId/delivery', async (req) => {
    const roomId = (req.params as { roomId: string }).roomId;
    if (!d.messaging.room(roomId)) throw new KeyError('not_found', 'conversation not found');
    const out = cn.roomDelivery(roomId);
    return { last_seq: out.last_seq, members: out.members.map((m) => ({ ...m, label: keys.agent(m.agent_id)?.label ?? null })) };
  });

  api.get('/api/agents/:id/message-states', async (req) => {
    const id = idOf(req);
    if (!keys.agent(id)) throw new KeyError('not_found', 'Agent not found');
    const q = z.object({ room_id: z.string().max(100).optional() }).parse(req.query ?? {});
    return { states: cn.messageStates(id, q.room_id) };
  });
}
