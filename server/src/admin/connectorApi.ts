/** Admin routes for the connector (docs/connector.md, "Hub route contract"): timeline, PC actions, Disconnect, versions, messages, usage. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { Keys } from '../keys/keys.js';
import { ACTION_KINDS, DESTINATION_RE, type Connector } from '../connector/connector.js';
import type { Messaging } from '../messaging/messaging.js';
import { PRICES_DATE, EUR_PER_USD } from '../connector/prices.js';

export function registerConnectorApi(api: FastifyInstance, d: { keys: Keys; connector: Connector; messaging: Messaging }, actor: (req: FastifyRequest) => Actor): void {
  const { keys, connector: cn } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const pc = (req: FastifyRequest) => { const id = idOf(req); if (!keys.machine(id)) throw new KeyError('not_found', 'PC not found'); return id; };

  api.get('/api/pcs/:id/setup-timeline', async (req) => cn.timeline(pc(req)));
  api.get('/api/pcs/:id/actions', async (req) => ({ actions: cn.actions(pc(req)) }));
  api.post('/api/pcs/:id/actions', async (req) => {
    const b = z.object({ kind: z.enum(ACTION_KINDS), checkout_id: z.string().max(100).optional(), destination_id: z.string().regex(DESTINATION_RE).optional(), version: z.string().max(40).optional() }).strict().parse(req.body ?? {});
    return { action: cn.createAction(pc(req), b, actor(req)) };
  });
  api.post('/api/pcs/:id/actions/:aid/cancel', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return { action: cn.cancelAction(pc(req), (req.params as { aid: string }).aid, actor(req)) };
  });
  api.post('/api/pcs/:id/disconnect', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return cn.disconnect(pc(req), actor(req));
  });
  // The agent's woken run and the operator's Stop (docs/connector.md, "The wake"). Admin only, as every route here.
  const agent = (req: FastifyRequest) => { const id = idOf(req); if (!keys.agent(id)) throw new KeyError('not_found', 'agent not found'); return id; };
  api.get('/api/agents/:id/wake', async (req) => ({ run: cn.wakeRunOf(agent(req)) }));
  api.post('/api/agents/:id/wake/stop', async (req) => {
    z.object({}).strict().parse(req.body ?? {});
    return cn.stopRun(agent(req), actor(req));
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

  api.get('/api/connector/versions', async () => ({ versions: cn.versions(), auto_approve: cn.autoApprove() }));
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
