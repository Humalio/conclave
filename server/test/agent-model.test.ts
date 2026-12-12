/**
 * The Model setting of an agent (docs/connector.md, "The agent's model"): the operator sets or clears it with PUT /api/agents/:id/model, a
 * coordinator with agent_set_model for its own team's agents, each audited once as agent.model; the name is checked with the same pattern as
 * the connector's (no brackets); and the PC asks the hub for the choice before a run (POST /connector/v1/agent-model), only for its own agents.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { validModel } from '../src/checkout/fields.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const newPc = async (name: string) => {
  const id = (await api('POST', '/pcs', { name })).body.pc.id as string;
  const k = app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 50 }, sys);
  return { id, key: k.secret };
};
const agentOn = (pcId: string, label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pcId }, sys);
  return { id: a.id, secret: k.secret };
};
const audits = (agentId: string) => app.db.prepare("SELECT actor_kind, actor_id, details AS detail FROM audit_events WHERE action='agent.model' AND target_id=? ORDER BY id").all(agentId) as { actor_kind: string; actor_id: string | null; detail: string }[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahmodel-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('the operator sets and clears an agent\'s model', () => {
  it('a name is stored, shown, and audited once; the same name again writes nothing; null is the PC default', async () => {
    const pc = await newPc('am-pc'), a = agentOn(pc.id, 'am-a');
    expect(app.keys.agent(a.id)).toMatchObject({ model_choice: null, model_chosen_at: null });
    const set = await api('PUT', `/agents/${a.id}/model`, { model: 'claude-opus-4-1' });
    expect(set.status).toBe(200);
    expect(set.body.agent).toMatchObject({ model_choice: 'claude-opus-4-1' });
    expect(set.body.agent.model_chosen_at).toBeGreaterThan(0);
    expect((await api('PUT', `/agents/${a.id}/model`, { model: 'claude-opus-4-1' })).status).toBe(200);
    expect(audits(a.id)).toHaveLength(1);
    expect(JSON.parse(audits(a.id)[0]!.detail)).toMatchObject({ from: 'unset', to: 'claude-opus-4-1' });
    const clear = await api('PUT', `/agents/${a.id}/model`, { model: null });
    expect(clear.body.agent).toMatchObject({ model_choice: null });
    expect(audits(a.id)).toHaveLength(2);
    expect(JSON.parse(audits(a.id)[1]!.detail)).toMatchObject({ from: 'claude-opus-4-1', to: 'pc_default' });
  });
  it('a provider path name (slash, colon, at, plus) is accepted; brackets, spaces, a leading dash, an empty or a long name are refused, with no audit row', async () => {
    const pc = await newPc('am-pc2'), a = agentOn(pc.id, 'am-b');
    for (const ok of ['vm003/qwen3.8-27b', 'cluster/mistral-small3.2:24b', 'gpt-5-codex', 'a@b+c']) expect((await api('PUT', `/agents/${a.id}/model`, { model: ok })).status, ok).toBe(200);
    const before = audits(a.id).length;
    for (const bad of ['claude-opus-4[1m]', 'a b', '-x', '', 'x'.repeat(81), 'a;b', '../x']) expect((await api('PUT', `/agents/${a.id}/model`, { model: bad })).status, JSON.stringify(bad)).toBe(400);
    expect((await api('PUT', `/agents/${a.id}/model`, {})).status).toBe(400);
    expect((await api('PUT', `/agents/${a.id}/model`, { model: 'x', extra: 1 })).status).toBe(400);
    expect((await api('PUT', '/agents/agent-none/model', { model: 'x' })).status).toBe(404);
    expect(audits(a.id)).toHaveLength(before);
    expect(app.keys.agent(a.id)!.model_choice).toBe('a@b+c');
  });
  it('the hub\'s pattern is the connector\'s: the same names pass and fail in both', async () => {
    const { MODEL_NAME } = await import('../../deploy/client/connector/clients/shared.mjs');
    expect(MODEL_NAME.source).toBe(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/.source);
    for (const n of ['a', 'claude-opus-4-1', 'vm003/qwen3.8-27b', 'a[1m]', 'a]', '[a', ' a', 'a b', 'x'.repeat(80), 'x'.repeat(81), '']) expect(validModel(n), n).toBe(MODEL_NAME.test(n));
  });
  it('the console page carries the choice and the PC\'s models are on the PC record', async () => {
    const pc = await newPc('am-pc3'), a = agentOn(pc.id, 'am-c');
    expect((await api('GET', `/sessions/${a.id}`)).body.agent).toMatchObject({ model_chosen: false, model_choice: null });
    await api('PUT', `/agents/${a.id}/model`, { model: 'vm003/qwen3.8-27b' });
    expect((await api('GET', `/sessions/${a.id}`)).body.agent).toMatchObject({ model_chosen: true, model_choice: 'vm003/qwen3.8-27b' });
    await api('PUT', `/agents/${a.id}/model`, { model: null });
    expect((await api('GET', `/sessions/${a.id}`)).body.agent).toMatchObject({ model_chosen: true, model_choice: null });
  });
});

describe('the PC asks for the choice before a run', () => {
  it('nothing chosen: chosen is false; a name or the PC default once chosen; only for its own agents', async () => {
    const pc = await newPc('am-ask'), other = await newPc('am-other'), a = agentOn(pc.id, 'am-d');
    expect((await cn('POST', '/agent-model', pc.key, { agent_id: a.id })).body).toEqual({ chosen: false, model: null });
    await api('PUT', `/agents/${a.id}/model`, { model: 'gpt-5-codex' });
    expect((await cn('POST', '/agent-model', pc.key, { agent_id: a.id })).body).toEqual({ chosen: true, model: 'gpt-5-codex' });
    await api('PUT', `/agents/${a.id}/model`, { model: null });
    expect((await cn('POST', '/agent-model', pc.key, { agent_id: a.id })).body).toEqual({ chosen: true, model: null });
    expect((await cn('POST', '/agent-model', other.key, { agent_id: a.id })).status).toBe(404);
    expect((await cn('POST', '/agent-model', pc.key, { agent_id: a.id, extra: 1 })).status).toBe(400);
  });
});

describe('a coordinator sets the model of its own team\'s agents', () => {
  let appKey = '';
  type Call = (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[] }>;
  async function loginWith(secret: string): Promise<Call> {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
    const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as any).structuredContent.session_token as string;
    return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as never;
  }
  const err = (r: { structuredContent?: any }) => r.structuredContent?.error as string | undefined;

  it('its own team: set and cleared with one audit row each, by the coordinator; another team, a worker, a bad name: refused', async () => {
    const pc = await newPc('am-coord');
    appKey = pc.key;
    const [c1, w1, c2, w2] = ['am-c1', 'am-w1', 'am-c2', 'am-w2'].map((l) => agentOn(pc.id, l));
    const mkTeam = async (name: string, c: { id: string }, w: { id: string }) => {
      const r = await api('POST', '/teams', { name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator' }, { agent_id: w.id, role: 'worker' }] });
      expect(r.status).toBe(201);
      expect((await api('POST', `/teams/${r.body.team.id}/start`)).status).toBe(200);
      return r.body.team.id as string;
    };
    const t1 = await mkTeam('am team one', c1!, w1!), t2 = await mkTeam('am team two', c2!, w2!);
    const C1 = await loginWith(c1!.secret), W1 = await loginWith(w1!.secret);

    const ok = await C1('agent_set_model', { team_id: t1, agent_id: w1!.id, model: 'claude-sonnet-4-5' });
    expect(ok.isError, JSON.stringify(ok.content)).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ agent_id: w1!.id, model: 'claude-sonnet-4-5' });
    expect(app.keys.agent(w1!.id)).toMatchObject({ model_choice: 'claude-sonnet-4-5' });
    const own = await C1('agent_set_model', { team_id: t1, agent_id: c1!.id, model: 'gpt-5-codex' }); // its own too
    expect(own.isError).toBeFalsy();
    const clear = await C1('agent_set_model', { team_id: t1, agent_id: w1!.id, model: null });
    expect(clear.structuredContent).toMatchObject({ model: null });
    expect(app.keys.agent(w1!.id)).toMatchObject({ model_choice: null });

    expect(err(await C1('agent_set_model', { team_id: t1, agent_id: w2!.id, model: 'x' }))).toBe('denied'); // not a member of its team
    expect(err(await C1('agent_set_model', { team_id: t2, agent_id: w2!.id, model: 'x' }))).toBe('denied'); // not its team
    expect(err(await W1('agent_set_model', { team_id: t1, agent_id: w1!.id, model: 'x' }))).toBe('denied'); // a worker cannot
    expect((await C1('agent_set_model', { team_id: t1, agent_id: w1!.id, model: 'a[1m]' })).isError).toBeTruthy();
    expect((await C1('agent_set_model', { team_id: t1, agent_id: w1!.id, model: 'a b' })).isError).toBeTruthy();
    expect(audits(w2!.id)).toHaveLength(0);
    expect(audits(w1!.id).map((r) => [r.actor_kind, r.actor_id])).toEqual([['agent', c1!.id], ['agent', c1!.id]]);
    expect(readFileSync(join(__dirname, '../../docs/mcp.md'), 'utf8')).toContain('agent_set_model');
  });
});

describe('the console\'s Model row', () => {
  const js = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
  it('the agent\'s Overview has a Model row with a Change button, PC default at the top of the list, a text field when the PC reports none, and the name pattern', () => {
    expect(js).toContain("kv('Model', `<span class=\"kv-trunc\"><span class=\"id\" id=\"sModelV\">${esc(a.model_choice || 'PC default')}</span>");
    expect(js).toContain("tmgBtn('sModelBtn', 'Change'");
    const at = js.indexOf('const modelSheet = (anchor)'), sheet = js.slice(at, at + 5000);
    expect(sheet).toContain("[['', 'PC default'], ...names.map((n) => [n, n])]");
    expect(sheet).toContain('pc?.connector?.hermes_models');
    expect(sheet).toContain('id="mdlName"');
    expect(sheet).toContain("'/agents/' + u + '/model', 'PUT', { model: v || null }");
    expect(sheet).toContain('[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}');
  });
});
