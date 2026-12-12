/**
 * Admin routes for requests (docs/workflow-reference.md, "Requests"), under /api/asks since /api/requests is the access
 * requests': the operator asks a team, and every answer (a task, a question, a report, a reply) comes back linked to that
 * one thread. Answering a linked question uses the decisions route.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { isAdmin } from '../audit/audit.js';
import type { Requests } from '../teams/requests.js';
import type { Connector } from '../connector/connector.js';
import { adminOnly } from './scopes.js';

export function registerRequestsApi(api: FastifyInstance, d: { requests: Requests; connector?: Connector }, actor: (req: FastifyRequest) => Actor): void {
  const { requests } = d;
  const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
  const admin = (req: FastifyRequest) => { const a = actor(req); if (!isAdmin(a)) throw adminOnly(); return a; };
  /** A member sees the requests of teams granted to them with tasks; an admin sees all. */
  const seen = (req: FastifyRequest) => (req.member ? req.member.teams('tasks') : undefined);

  api.get('/api/asks/recipients', async (req) => {
    admin(req);
    const openByPc = new Map<string, Set<string> | null>();
    const recipients = requests.recipients().map(({ pc, paused, ...recipient }) => {
      if (pc && !paused && d.connector && !openByPc.has(pc)) openByPc.set(pc, d.connector.reportedOpenAgents(pc));
      const open = pc ? openByPc.get(pc) : undefined;
      const delivery = paused ? 'paused' : open === null ? 'offline' : open?.has(recipient.agent_id) ? 'open_reported' : 'unknown';
      return { ...recipient, delivery };
    });
    return { recipients };
  });
  api.post('/api/asks', async (req) => {
    const a = admin(req);
    const b = z.object({ team_id: z.string().min(1).max(100), agent_id: z.string().min(1).max(100).optional(),
      text: z.string().max(4000).refine((value) => !!value.trim()), submission_key: z.string().trim().min(1).max(100).optional(),
      answer_only: z.boolean().optional(), recover_existing: z.literal(true).optional() }).parse(req.body ?? {});
    return { request: requests.create(b, a) };
  });
  api.put('/api/teams/:id/answer-only', async (req) => {
    const actor = admin(req);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body ?? {});
    requests.setAnswerOnly(idOf(req), enabled, actor);
    return { enabled };
  });
  api.get('/api/asks', async (req) => {
    const q = z.object({ state: z.enum(['done_today', 'waiting', 'sent', 'seen', 'working', 'needs_you', 'done']).optional(),
      team: z.string().max(100).optional(), agent: z.string().min(1).max(100).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(), dismissed: z.enum(['0', '1']).optional() }).parse(req.query ?? {});
    return requests.list({ ...q, dismissed: q.dismissed === '1', teams: seen(req) });
  });
  api.get('/api/asks/:id', async (req) => ({ request: requests.get(idOf(req), seen(req)) }));
  api.post('/api/asks/:id/close', async (req) => {
    const b = z.object({ reopened_at: z.number().int().positive().nullable().optional() }).parse(req.body ?? {});
    return { request: requests.close(idOf(req), admin(req), b.reopened_at) };
  });
  api.post('/api/asks/:id/reopen', async (req) => {
    const b = z.object({ done_at: z.number().int().positive().optional() }).parse(req.body ?? {});
    return { request: requests.reopen(idOf(req), admin(req), b.done_at) };
  });
  api.post('/api/asks/:id/retry', async (req) => {
    const b = z.object({ reopened_at: z.number().int().positive().nullable(), agent_id: z.string().min(1).max(100).optional() }).strict().parse(req.body ?? {});
    return { request: requests.retry(idOf(req), admin(req), b) };
  });
  // Dismiss takes a request out of the list (closing it first when still open); restore brings it back, reopening it on Undo.
  api.post('/api/asks/:id/dismiss', async (req) => {
    const b = z.object({ reopened_at: z.number().int().positive().nullable().optional() }).parse(req.body ?? {});
    return { request: requests.dismiss(idOf(req), admin(req), b.reopened_at) };
  });
  api.post('/api/asks/:id/restore', async (req) => {
    const b = z.object({ reopen: z.boolean().optional(), dismissed_at: z.number().int().positive().optional() }).strict().parse(req.body ?? {});
    return { request: requests.restore(idOf(req), admin(req), b) };
  });
  api.delete('/api/asks/:id', async (req) => {
    const a = admin(req);
    const { dismissed_at } = z.object({ dismissed_at: z.number().int().positive() }).strict().parse(req.body ?? {});
    requests.deleteDismissed(idOf(req), dismissed_at, a);
    return { deleted: true };
  });
}
