/**
 * Admin routes for Hub settings → Modules (modules design, M2): the modules with their state, the preview of a switch, and
 * the switch and settings change behind the 2FA re-check, as for Database health. The Modules screen itself comes in M3.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';
import type { ModuleSwitch } from '../modules/switch.js';
import type { TeamModules } from '../modules/teamModules.js';
import { recheckAdmin, type ResetDeps } from './resetApi.js';

export type ModulesDeps = Pick<ResetDeps, 'db' | 'audit' | 'loginLimit' | 'users'> & { moduleSwitch: ModuleSwitch; teamModules?: TeamModules };

export function registerModulesApi(api: FastifyInstance, d: ModulesDeps, actor: (req: FastifyRequest) => Actor): void {
  const sw = d.moduleSwitch;
  const idOf = (req: FastifyRequest) => String((req.params as { id: string }).id);
  const proof = z.object({ password: z.string(), totp: z.string().optional() });

  // The refused folders and their reasons are there only when there are any: without a modules folder the answer is unchanged.
  api.get('/api/modules', async () => ({ modules: sw.list(), ...(sw.refused().length ? { refused: sw.refused() } : {}) }));

  api.get('/api/modules/:id', async (req) => ({ module: sw.detail(idOf(req)) }));

  api.get('/api/modules/:id/preview', async (req) => {
    const q = z.object({ on: z.enum(['true', 'false']) }).parse(req.query ?? {});
    return { preview: sw.preview(idOf(req), q.on === 'true') };
  });

  api.post('/api/modules/:id', async (req) => {
    const b = proof.extend({ on: z.boolean() }).parse(req.body ?? {});
    // An unknown module, one already in that state, or a refused switch (the module that blocks it, work in flight) answers
    // before the password is checked: a wrong guess costs nothing, and the refusal is the same the preview gave.
    const pre = sw.preview(idOf(req), b.on);
    if (pre.change === 'none') throw new KeyError('invalid_state', `${pre.module.name} is already ${b.on ? 'on' : 'off'}.`);
    if (pre.refusal) throw new KeyError('invalid_state', pre.refusal);
    await recheckAdmin(d, req, b.password, b.totp);
    return sw.set(idOf(req), b.on, actor(req));
  });

  // What a settings change would do (tools, screens and routes that go or return, agents told), before it is confirmed.
  api.post('/api/modules/:id/settings/preview', async (req) => {
    const b = z.object({ settings: z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(500)])) }).strict().parse(req.body ?? {});
    return { preview: sw.previewSettings(idOf(req), b.settings) };
  });

  // The per-team override (M6): the team's choice for each module, and one change (inherit or off), audited as module.team_configure.
  const tm = d.teamModules;
  if (tm) {
    const teamOf = (req: FastifyRequest) => String((req.params as { id: string }).id);
    api.get('/api/teams/:id/modules', async (req) => ({ modules: tm.list(teamOf(req)) }));
    api.put('/api/teams/:id/modules/:module', async (req) => {
      const b = z.object({ mode: z.enum(['inherit', 'off']) }).strict().parse(req.body ?? {});
      return { modules: tm.set(teamOf(req), String((req.params as { module: string }).module), b.mode, actor(req)) };
    });
  }

  api.put('/api/modules/:id/settings', async (req) => {
    const b = proof.extend({ settings: z.record(z.string(), z.union([z.boolean(), z.number(), z.string().max(500)])) }).parse(req.body ?? {});
    sw.state(idOf(req)); // an unknown module answers before the password is checked
    await recheckAdmin(d, req, b.password, b.totp);
    return { module: sw.configure(idOf(req), b.settings, actor(req)) };
  });
}
