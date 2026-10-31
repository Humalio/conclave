/**
 * A client per role (docs/onboarding.md, "Client per role"): a request names the coding client of each role (claude, codex or
 * hermes; claude when absent), the hub keeps it on each agent, the pickup and the PC's setup timeline carry it, and the operator
 * can change it later (audited). One request makes three agents, one for each client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error: a plain ES module without types
import { validateRequest } from '../../deploy/client/connector/request.mjs';

let app: App, base = '', cookie = '', csrf = '', dir = '', ip = 1, seq = 0;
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
const enrol = async (name: string) => {
  const add = await api('POST', '/pcs/add', { name });
  const n = `n${Math.random().toString(36).slice(2)}`.padEnd(22, 'x'), from = `10.8.2.${ip++}`;
  const e = await ob('POST', '/enrol', { body: { code: add.body.code, nonce: n }, from });
  expect(e.status, JSON.stringify(e.body)).toBe(200);
  expect((await ob('POST', '/enrol/confirm', { body: { nonce: n }, from })).status).toBe(200);
  return e.body.app_key as string;
};
const request = (roles?: Record<string, unknown>[]) => ({
  kind: 'new_team', project: { name: `Client ${++seq}`, existing: false }, team: { name: `Client team ${seq}`, goal: 'Keep the grant calendar.' },
  roles: roles ?? [
    { name: 'coordinator', team_role: 'coordinator', count: 1, job: 'Plans and assigns.' },
    { name: 'writer', team_role: 'worker', count: 1, client: 'codex', job: 'Writes entries.' },
    { name: 'reviewer', team_role: 'reviewer', count: 1, client: 'hermes', job: 'Reviews entries.', reviews: ['writer'] },
  ], prompt: 'a team with three clients',
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahobrclient-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { publicUrl: 'https://hub.test' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app?.close(); });

describe('the client of a role', () => {
  it('is checked by the PC and by the hub with the same words', async () => {
    const bad = request([{ name: 'coordinator', team_role: 'coordinator', count: 1, client: 'gemini', job: 'Plans.' }]);
    expect(validateRequest(bad).map((p: { field: string }) => p.field)).toContain('roles[0].client');
    const key = await enrol('client-bad-pc');
    const f = await ob('POST', '/requests', { key, body: bad });
    expect(f.status).toBe(400);
    expect(JSON.stringify(f.body)).toContain('roles[0].client');
    expect(validateRequest(request())).toEqual([]);
  });

  it('one request makes three agents, one for each client: the pickup, the PC timeline and the agent carry it', async () => {
    const key = await enrol('client-three-pc');
    const f = await ob('POST', '/requests', { key, body: request() });
    expect(f.status, JSON.stringify(f.body)).toBe(200);
    expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
    const p = await ob('POST', '/pickup', { key, body: { request_id: f.body.request_id } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const byRole = Object.fromEntries(p.body.agents.map((a: { role: string; client: string }) => [a.role, a.client]));
    expect(byRole).toEqual({ coordinator: 'claude', writer: 'codex', reviewer: 'hermes' });
    const tl = await ob('GET', '/connector/v1/setup', { key, raw: true });
    expect(tl.status, JSON.stringify(tl.body)).toBe(200);
    expect(tl.body.agents.map((a: { client: string }) => a.client).sort()).toEqual(['claude', 'codex', 'hermes']);
    const writer = p.body.agents.find((a: { role: string }) => a.role === 'writer');
    const row = app.db.prepare('SELECT client FROM agents WHERE id=?').get(writer.agent_id) as { client: string | null };
    expect(row.client).toBe('codex');
  });
});

describe('the operator changes the client of an agent', () => {
  it('is audited, leaves an unchanged value alone, refuses an unknown client, and reaches the PC timeline', async () => {
    const key = await enrol('client-edit-pc');
    const f = await ob('POST', '/requests', { key, body: request([{ name: 'coordinator', team_role: 'coordinator', count: 1, job: 'Plans.' }]) });
    expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
    const p = await ob('POST', '/pickup', { key, body: { request_id: f.body.request_id } });
    const id: string = p.body.agents[0].agent_id;
    expect(p.body.agents[0].client).toBe('claude');
    const audits = () => app.db.prepare("SELECT details FROM audit_events WHERE action='agent.client' ORDER BY rowid").all() as { details: string }[];
    const before = audits().length;
    expect((await api('PUT', `/agents/${id}/client`, { client: 'codex' })).status).toBe(200);
    expect(JSON.parse(audits().at(-1)!.details)).toMatchObject({ from: 'claude', to: 'codex' });
    expect((await api('PUT', `/agents/${id}/client`, { client: 'codex' })).status).toBe(200);
    expect(audits()).toHaveLength(before + 1);
    expect((await api('PUT', `/agents/${id}/client`, { client: 'gemini' })).status).toBe(400);
    expect((await api('PUT', `/agents/${id}/client`, { client: 'hermes' })).status).toBe(200);
    expect(audits()).toHaveLength(before + 2);
    const tl = await ob('GET', '/connector/v1/setup', { key, raw: true });
    expect(tl.body.agents.find((a: { agent_id: string }) => a.agent_id === id).client).toBe('hermes');
    expect((await api('PUT', `/agents/${id}/client`, { client: 'claude' })).status).toBe(200);
    expect((app.db.prepare('SELECT client FROM agents WHERE id=?').get(id) as { client: string | null }).client).toBeNull();
  });
});
