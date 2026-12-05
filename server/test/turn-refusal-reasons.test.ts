/**
 * Why the hub refuses a turn token (docs/connector.md, "A paused team"). An agent of a paused team told the operator
 * that Conclave could not connect and whoever set it up must look. The refusal now says why, so the agent's PC can say it plainly:
 * a paused team comes with its name, when and by whom; a lockdown, a suspended PC and a removed agent each have their own code.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (path: string, key: string, body: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
let n = 0;
/** A PC with its app key, and one agent of it in a running team. */
const world = async () => {
  const pc = (await api('POST', '/pcs', { name: `refusal-${++n}` })).body.pc.id as string;
  const appKey = app.keys.createAppKey({ machineId: pc, appName: 'conclave-connector', maxLiveSessions: 10 }, sys).secret;
  const mk = (label: string) => { const a = app.keys.createAgent(`${label} ${n}`, null, sys); const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys); return { id: a.id, key: k.secret, cred: k.credential }; };
  const worker = mk('worker'), coord = mk('coord');
  const team = app.teams.create({ name: `Research Desk ${n}`, goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator', credential_id: coord.cred.id }, { agent_id: worker.id, role: 'worker', credential_id: worker.cred.id }] }, sys);
  app.teams.start(team.id, sys);
  const issue = (run = `r-${++n}`) => cn('/turn-tokens', appKey, { session_key: worker.key, run });
  return { pc, appKey, worker, team, issue };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrefuse-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('a turn refused for a paused team says which team, when and by whom', () => {
  it('paused by the operator: the team name, the time and "operator"; after resume a token is issued again', async () => {
    const w = await world();
    expect((await w.issue()).status).toBe(200);
    expect((await api('POST', `/teams/${w.team.id}/pause`, {})).status).toBeLessThan(300);
    const r = await w.issue();
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ error: 'paused', team: w.team.name, paused_by: 'operator' });
    expect(r.body.paused_at).toBe(app.teams.team(w.team.id)!.paused_at);
    expect(r.body.message).toContain(w.team.name);
    expect((await api('POST', `/teams/${w.team.id}/resume`, {})).status).toBeLessThan(300);
    const again = await w.issue();
    expect(again.status).toBe(200);
    expect(again.body.token).toMatch(/^ah_tok_/);
  });

  it('paused by its coordinator says so', async () => {
    const w = await world();
    app.teams.pause(w.team.id, 'coordinator', sys);
    expect((await w.issue()).body).toMatchObject({ error: 'paused', team: w.team.name, paused_by: 'coordinator' });
  });
});

describe('the other refusals each have their own code', () => {
  it('a lockdown of the agent refuses the first token too, not only its renewal', async () => {
    const w = await world();
    app.lockdown.set('agent', w.worker.id, true, null);
    try {
      const r = await w.issue();
      expect(r.status).toBe(423);
      expect(r.body.error).toBe('lockdown');
    } finally { app.lockdown.set('agent', w.worker.id, false, null); }
    expect((await w.issue()).status).toBe(200);
  });

  it('a suspended PC hears "suspended" (423), not a refused key', async () => {
    const w = await world();
    app.keys.setMachineStatus(w.pc, 'suspended', sys);
    const r = await w.issue();
    expect(r.status).toBe(423);
    expect(r.body.error).toBe('suspended');
  });

  it('a suspended key says "suspended"', async () => {
    const w = await world();
    app.keys.setStatus(w.worker.cred.id, 'suspended', 'test', sys);
    expect((await w.issue()).body.error).toBe('suspended');
  });

  it('a removed (archived) agent says "revoked" with removed; a key revoked for another reason does not', async () => {
    const w = await world();
    app.keys.archiveAgent(w.worker.id, sys);
    expect((await w.issue()).body).toMatchObject({ error: 'revoked', removed: true });
    const v = await world();
    app.keys.setStatus(v.worker.cred.id, 'revoked', 'rotated', sys);
    const r = await v.issue();
    expect(r.body.error).toBe('revoked');
    expect(r.body.removed).toBeUndefined();
  });
});
