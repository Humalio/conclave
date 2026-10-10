/**
 * The operator's team dynamics API (docs/team-dynamics.md#api): a project's ways of working, and a team's switch with
 * its preview. Admin routes (admin/scopes.ts); registered with the team routes.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { Actor } from '../audit/audit.js';
import type { Teams } from '../teams/teams.js';
import { KeyError } from '../keys/keys.js';
import { KINDS, PACES, changesSchema, choiceSchema, compose } from '../teams/dynamics.js';

const named = { kind: z.enum(KINDS), pace: z.enum(PACES) };
const save = z.object({ name: z.string().max(200), ...named, changes: changesSchema.optional() }).strict();
const edit = z.object({
  name: z.string().max(200).optional(), kind: named.kind.optional(), pace: named.pace.optional(), changes: changesSchema.optional(),
  /** For each team that uses it: the members that stay active, what happens to the others' tasks, the models (left out: those its switch named) and its preview's stamp. */
  teams: z.record(z.string().max(100), choiceSchema.pick({ active: true, tasks: true, models: true, stamp: true })).optional(),
}).strict();
const fallback = z.object({ default: z.object({ kind: named.kind.optional(), pace: named.pace.optional(), dynamic_id: z.string().max(100).optional() }).strict().nullable() }).strict();

export function registerDynamics(api: FastifyInstance, teams: Teams, actor: (r: FastifyRequest) => Actor): void {
  const dyn = teams.dynamics;
  const body = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => s.parse(req.body ?? {});
  const p = (req: FastifyRequest) => req.params as { id: string; dynamicId: string };
  // The editor's save errors, each naming its field.
  const form = <T extends z.ZodType>(s: T, req: FastifyRequest): z.infer<T> => {
    try { return body(s, req); } catch (e) {
      if (!(e instanceof ZodError)) throw e;
      const errors = e.issues.map((i) => ({ field: i.path.join('.') || 'body', message: i.message }));
      throw new KeyError('invalid_argument', errors.map((x) => `${x.field}: ${x.message}`).join('; '), { errors });
    }
  };

  api.get('/api/projects/:id/dynamics', async (req) => dyn.catalog(p(req).id));
  // The settings a kind and a pace give, for the editor to start from.
  api.get('/api/projects/:id/dynamics/compose', async (req) => {
    dyn.catalog(p(req).id);
    const q = z.object(named).parse(req.query);
    return { def: compose(q.kind, q.pace) };
  });
  api.post('/api/projects/:id/dynamics', async (req, reply) => {
    const dynamic = dyn.save(p(req).id, form(save, req), actor(req));
    reply.code(201);
    return { dynamic };
  });
  api.post('/api/projects/:id/dynamics/:dynamicId/preview', async (req) => dyn.editPreview(p(req).id, p(req).dynamicId, form(edit, req)));
  api.put('/api/projects/:id/dynamics/:dynamicId', async (req) => dyn.update(p(req).id, p(req).dynamicId, form(edit, req), actor(req)));
  api.delete('/api/projects/:id/dynamics/:dynamicId', async (req) => {
    dyn.remove(p(req).id, p(req).dynamicId, actor(req));
    return { ok: true };
  });
  api.put('/api/projects/:id/dynamics-default', async (req) => dyn.setDefault(p(req).id, body(fallback, req).default, actor(req)));

  api.get('/api/teams/:id/dynamic', async (req) => {
    const t = teams.mustTeam(p(req).id);
    return { team_id: t.id, project_id: t.project_id ?? null, dynamic: dyn.current(t), applied: dyn.applied(t) };
  });
  api.post('/api/teams/:id/dynamic/preview', async (req) => ({ preview: dyn.preview(p(req).id, body(choiceSchema, req)) }));
  api.post('/api/teams/:id/dynamic', async (req) => {
    const preview = dyn.apply(p(req).id, body(choiceSchema, req), actor(req));
    return { preview, team: teams.view(teams.mustTeam(p(req).id)) };
  });
}
