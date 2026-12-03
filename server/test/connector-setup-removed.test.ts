/**
 * The connector's setup answer names this PC's agents that left the hub (docs/connector.md, "Pairing"): an agent the operator
 * retired, and one removed from its team, are in `removed` with their hub label and the reason, and out of `agents`, so the
 * PC never shows them as Ready to open or Key refused. An agent still in its team stays in `agents`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ob = async (method: string, path: string, o: { key?: string; body?: unknown; from?: string; raw?: boolean } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-forwarded-for': o.from ?? '10.8.0.1' };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  const r = await fetch(`${base}${o.raw ? '' : '/onboard'}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahsetuprm-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { publicUrl: 'https://hub.test' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app?.close(); });

describe('the setup answer of a PC whose agents left the hub', () => {
  it('lists a retired and a removed agent in removed, not in agents, and keeps an active one in agents', async () => {
    const add = await api('POST', '/pcs/add', { name: 'setup-removed-pc' });
    const n = 'nremovedxxxxxxxxxxxxxx', from = '10.8.3.1';
    const e = await ob('POST', '/enrol', { body: { code: add.body.code, nonce: n }, from });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect((await ob('POST', '/enrol/confirm', { body: { nonce: n }, from })).status).toBe(200);
    const key = e.body.app_key as string;
    const f = await ob('POST', '/requests', { key, body: {
      kind: 'new_team', project: { name: 'Removed agents', existing: false }, team: { name: 'Removed agents team', goal: 'Keep the grant calendar.' },
      roles: [
        { name: 'coordinator', team_role: 'coordinator', count: 1, job: 'Plans and assigns.' },
        { name: 'writer', team_role: 'worker', count: 2, job: 'Writes entries.' },
      ], prompt: 'a team of three',
    } });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
    const p = await ob('POST', '/pickup', { key, body: { request_id: f.body.request_id } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const c = await ob('POST', '/pickup/confirm', { key, body: { pickup_id: p.body.pickup_id, written: p.body.agents.map((x: { session_var: string }) => x.session_var) } });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const ids = p.body.agents.map((a: { agent_id: string }) => a.agent_id) as string[];
    expect(ids).toHaveLength(3);
    const [active, retired, gone] = ids;
    const label = (id: string) => (app.db.prepare('SELECT label FROM agents WHERE id=?').get(id) as { label: string }).label;
    const teamId = (app.db.prepare('SELECT team_id FROM onboarding_requests WHERE id=?').get(f.body.request_id) as { team_id: string }).team_id;

    const before = await ob('GET', '/connector/v1/setup', { key, raw: true });
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.removed).toEqual([]);

    const teamName = (app.db.prepare('SELECT name FROM teams WHERE id=?').get(teamId) as { name: string }).name;
    const slotOf = (id: string) => app.db.prepare('SELECT label, role, team_role FROM onboarding_slots WHERE agent_id=?').get(id) as { label: string; role: string; team_role: string };
    // The operator renames the active agent on the hub: the slot keeps the label from approval, the PC shows the new one.
    app.db.prepare('UPDATE agents SET label=? WHERE id=?').run('Renamed lead', active);
    expect(slotOf(active).label).not.toBe('Renamed lead');

    expect((await api('POST', `/sessions/${retired}/archive`)).status).toBe(200);
    const rm = await api('DELETE', `/teams/${teamId}/members/${gone}`);
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);

    const tl = await ob('GET', '/connector/v1/setup', { key, raw: true });
    expect(tl.status, JSON.stringify(tl.body)).toBe(200);
    const removed = new Map((tl.body.removed as { agent_id: string; label: string; reason: string }[]).map((r) => [r.agent_id, r]));
    expect(removed.get(retired)).toEqual({ agent_id: retired, label: label(retired), reason: 'retired', team_id: teamId, team_name: teamName });
    expect(removed.get(gone)).toEqual({ agent_id: gone, label: label(gone), reason: 'removed', team_id: teamId, team_name: teamName });
    expect(removed.has(active)).toBe(false);
    const shown = (tl.body.agents as { agent_id: string | null }[]).map((a) => a.agent_id);
    expect(shown).toContain(active);
    expect(tl.body.agents.find((a: { agent_id: string }) => a.agent_id === active)).toMatchObject({
      label: 'Renamed lead', role: slotOf(active).role, team_role: 'coordinator', team_id: teamId, team_name: teamName });
    expect(slotOf(active).role).toBe('coordinator');
    expect(shown).not.toContain(retired);
    expect(shown).not.toContain(gone);

    // The console's PC page lists them under retired (for the clean-up), not in agents, with the same removed list next to it.
    const pcId = (app.db.prepare('SELECT machine_id FROM onboarding_requests WHERE id=?').get(f.body.request_id) as { machine_id: string }).machine_id;
    const admin = await api('GET', `/pcs/${pcId}/setup-timeline`);
    expect(admin.status, JSON.stringify(admin.body)).toBe(200);
    const listed = (admin.body.agents as { agent_id: string | null }[]).map((a) => a.agent_id);
    expect(listed).toContain(active);
    expect(listed).not.toContain(retired);
    expect(listed).not.toContain(gone);
    expect((admin.body.retired.agents as { agent_id: string }[]).map((a) => a.agent_id)).toEqual(expect.arrayContaining([retired, gone]));
    expect((admin.body.removed as unknown[])).toHaveLength(2);
  });
});
