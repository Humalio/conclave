/** Admin routes for the agent library (docs/agent-library.md §10): items, versions, assignments, exemptions, and an agent's brief. Shaped like /api/directives. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { CATEGORY_IDS } from '../directives/directives.js';
import { ASSIGN_KINDS, LIBRARY_KINDS, WEB_RESOURCE_TYPES, type Library } from '../library/library.js';

export interface LibraryApiDeps { library: Library }

const category = z.enum(CATEGORY_IDS).nullable();
const tags = z.array(z.string().max(64)).max(10);
const guides = z.array(z.string().min(1).max(100)).max(32).optional();
const resource = z.object({
  type: z.enum(['mcp', 'git', 'other', ...WEB_RESOURCE_TYPES]),
  location: z.string().trim().min(1).max(1000),
  access: z.enum(['public', 'configured', 'request']),
  instructions: z.string().trim().max(2000).optional(),
}).strict().optional();
const sourceRefs = z.object({ sources: z.array(z.string().min(1).max(1500)).max(50) }).strict();
const scope = z.object({ kind: z.enum(ASSIGN_KINDS), ref: z.string().max(200).nullable().optional() }).strict();

export const LIBRARY_BODY = {
  create: z.object({ kind: z.enum(LIBRARY_KINDS), title: z.string().min(1).max(120), body: z.string().min(1).max(20000), name: z.string().max(40).optional(),
    description: z.string().max(500).nullable().optional(), model: z.string().max(80).nullable().optional(), required_guides: guides, brief_mode: z.enum(['inline', 'reference']).optional(), resource, category: category.optional(), tags: tags.optional(), scope: scope.optional() }).strict(),
  update: z.object({ expected_version: z.number().int().positive().optional(), title: z.string().min(1).max(120).optional(), body: z.string().min(1).max(20000).optional(), name: z.string().max(40).optional(),
    description: z.string().max(500).nullable().optional(), model: z.string().max(80).nullable().optional(), required_guides: guides, brief_mode: z.enum(['inline', 'reference']).optional(), resource, note: z.string().max(500).nullable().optional(), category: category.optional(), tags: tags.optional() }).strict(),
  exempt: z.object({ target_kind: z.enum(['agent', 'team', 'project']), target_ref: z.string().min(1).max(200), note: z.string().max(500).nullable().optional() }).strict(),
};

export function registerLibraryApi(api: FastifyInstance, d: LibraryApiDeps, actor: (req: FastifyRequest) => Actor): void {
  const { library } = d;
  const p = (req: FastifyRequest) => req.params as Record<string, string>;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});

  api.get('/api/library', async (req) => {
    const q = z.object({ kind: z.enum(LIBRARY_KINDS).optional(), status: z.enum(['active', 'retired', 'all']).optional() }).parse(req.query ?? {});
    return { items: library.list(q), kinds: LIBRARY_KINDS };
  });
  api.get('/api/library/:id', async (req) => library.detail(p(req).id!));
  api.get('/api/library/:id/sources', async (req,reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return { sources: library.sources(p(req).id!, actor(req)) };
  });
  api.put('/api/library/:id/sources', async (req,reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return { sources: library.saveSources(p(req).id!, body(sourceRefs, req).sources, actor(req)) };
  });
  api.post('/api/library', async (req) => {
    const b = body(LIBRARY_BODY.create, req);
    return library.create({ ...b, scope: b.scope ? { kind: b.scope.kind, ref: b.scope.ref ?? null } : undefined }, actor(req));
  });
  api.patch('/api/library/:id', async (req) => library.update(p(req).id!, body(LIBRARY_BODY.update, req), actor(req)));
  api.post('/api/library/:id/retire', async (req) => library.retire(p(req).id!, body(z.object({ note: z.string().max(500).nullable().optional() }), req).note ?? null, actor(req)));
  api.post('/api/library/:id/restore', async (req) => library.restore(p(req).id!, actor(req)));
  // "Give to…" (§9): everyone, a project, a team, a team role ("<team id>|<role>") or one agent.
  api.post('/api/library/:id/assignments', async (req) => {
    const b = body(scope, req);
    return library.assign(p(req).id!, { kind: b.kind, ref: b.ref ?? null }, actor(req));
  });
  api.delete('/api/library/:id/assignments/:assignmentId', async (req) => library.unassign(p(req).id!, p(req).assignmentId!, actor(req)));
  // Keep an item off an agent, a team or a project; DELETE gives it back there (the row stays as history).
  api.post('/api/library/:id/exemptions', async (req) => {
    const b = body(LIBRARY_BODY.exempt, req);
    return library.exempt(p(req).id!, { kind: b.target_kind, ref: b.target_ref, note: b.note ?? null }, actor(req));
  });
  api.delete('/api/library/:id/exemptions/:exemptionId', async (req) => library.unexempt(p(req).id!, p(req).exemptionId!, actor(req)));
  // The agent page's Brief card: the brief on the hub, what the PC last wrote and when, the size and what was shortened.
  api.put('/api/agents/:id/brief/profiles/:itemId', async (req) => {
    const fields = body(z.object({ addition: z.string().max(8000), expected: z.string().max(8000) }).strict(), req);
    return library.setProfileAddition(p(req).id!, p(req).itemId!, fields.addition, fields.expected, actor(req));
  });
  api.put('/api/agents/:id/brief/team', async (req) => {
    const { team_id } = body(z.object({ team_id: z.string().min(1).max(100).nullable() }).strict(), req);
    return library.setPlaybookTeam(p(req).id!, team_id, actor(req));
  });
  api.get('/api/agents/:id/brief', async (req) => library.view(p(req).id!));
}
