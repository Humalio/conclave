/**
 * Hermes runs are reliable (docs/connector.md, "A failed run" and "The agent's model"): a run that ended because the model is not served
 * (HTTP 400) shows on Needs you with its reason until the operator chooses another model or the next run clears it; the Model sheet gets what the
 * hub knows about models as data the operator can update, and the console marks the ones that work and warns about a small one.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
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
const world = async (name: string, label: string) => {
  const pc = (await api('POST', '/pcs', { name })).body.pc.id as string;
  const key = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 50 }, sys).secret;
  const a = app.keys.createAgent(label, null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys);
  return { pc, key, agent: a.id };
};
const failedRows = async () => ((await api('GET', '/needs-you?limit=200')).body.items as any[]).filter((r) => r.kind === 'run_failed');
const appJs = () => readFileSync(join(__dirname, '..', 'public', 'app.js'), 'utf8');

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahrel-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('a failed run shows on Needs you', () => {
  it('a 400 run is listed with its reason and opens the agent; choosing another model after it, or the next run, takes the row away', async () => {
    const w = await world('rel-pc1', 'rel-writer');
    expect((await cn('POST', '/wake/report', w.key, { agent_id: w.agent, state: 'ended', task: 'task_f', problem: 'model_unavailable' })).status).toBe(200);
    const row = (await failedRows()).find((r) => r.source.id === w.agent);
    expect(row).toMatchObject({ kind: 'run_failed', reason: "Last run failed: the model isn't served (400)", open: { kind: 'agent', id: w.agent } });
    expect(row.title).toContain('rel-writer');
    expect(app.connector.wakeStateOf(w.agent)).toMatchObject({ problem: 'model_unavailable' });
    // the operator chooses another model: they acted, the row goes
    await new Promise((r) => setTimeout(r, 5));
    expect((await api('PUT', `/agents/${w.agent}/model`, { model: 'vm003/qwen3.8-27b-nothink' })).status).toBe(200);
    expect((await failedRows()).some((r) => r.source.id === w.agent)).toBe(false);
    // a second failure after that is listed again, and the next run that starts clears it
    await new Promise((r) => setTimeout(r, 5));
    await cn('POST', '/wake/report', w.key, { agent_id: w.agent, state: 'ended', task: 'task_f', problem: 'model_unavailable' });
    expect((await failedRows()).some((r) => r.source.id === w.agent)).toBe(true);
    await cn('POST', '/wake/report', w.key, { agent_id: w.agent, state: 'running', task: 'task_f' });
    expect((await failedRows()).some((r) => r.source.id === w.agent)).toBe(false);
  });
  it('a rate limit, which resumes by itself, is not a row; refused credentials are', async () => {
    const w = await world('rel-pc2', 'rel-limited');
    await cn('POST', '/wake/report', w.key, { agent_id: w.agent, state: 'paused_usage', task: 'task_l', resumes_at: Date.now() + 600_000, problem: 'rate_limited' });
    expect((await failedRows()).some((r) => r.source.id === w.agent)).toBe(false);
    await cn('POST', '/wake/report', w.key, { agent_id: w.agent, state: 'ended', task: 'task_l', problem: 'model_credentials' });
    expect((await failedRows()).find((r) => r.source.id === w.agent)?.reason).toContain('credentials');
  });
  it('the agent page says it in the same words', () => {
    const js = appJs();
    expect(js).toContain('model_unavailable: ["Last run failed: the model isn\'t served (400)"');
    expect(js).toContain("run_failed: ['Run failed'");
  });
});

describe('the Model sheet marks what is known about models', () => {
  it('the hub holds the list as data: seeded, shown to the page, updated by the operator and audited', async () => {
    const w = await world('rel-pc3', 'rel-hints');
    const view = (await api('GET', `/sessions/${w.agent}`)).body;
    const hints = view.model_hints as { name: string; level: string }[];
    expect(hints.find((h) => h.name === 'vm003/qwen3.8-27b-nothink')?.level).toBe('works');
    expect(hints.find((h) => h.name === 'vm003/qwen3.5:4b')?.level).toBe('small');
    expect(hints.find((h) => h.name === 'vm003/qwen3.5:9b')?.level).toBe('unserved');
    const put = await api('PUT', '/model-hints', { name: 'vm003/new-big', level: 'works', note: 'Tried by the operator' });
    expect(put.status).toBe(200);
    expect(put.body.model_hints.find((h: any) => h.name === 'vm003/new-big')).toMatchObject({ level: 'works', note: 'Tried by the operator' });
    expect((app.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='model.hint' AND target_id='vm003/new-big'").get() as { n: number }).n).toBe(1);
    expect((await api('PUT', '/model-hints', { name: 'vm003/new-big', level: null })).body.model_hints.some((h: any) => h.name === 'vm003/new-big')).toBe(false);
    expect((await api('PUT', '/model-hints', { name: 'bad name[1]', level: 'works' })).status).toBe(400);
    expect((await api('PUT', '/model-hints', { name: 'x', level: 'fine' })).status).toBe(400);
  });
  it('the sheet marks a working model, warns on a small or unserved one, and picks small names by size', () => {
    const js = appJs();
    expect(js).toContain('Works with the task tools');
    expect(js).toContain('id="mdlWarn"');
    expect(js).toContain('d.model_hints');
    const m = /const modelSmall = (\(n\) => \{[^\n]*\});/.exec(js);
    const small = new Function(`return ${m![1]}`)() as (n: string) => boolean;
    expect(['vm003/qwen3.5:4b', 'llama3.1:8b', 'phi-3.5b', 'qwen2:1.5b'].map(small)).toEqual([true, true, true, true]);
    expect(['vm003/qwen3.8-27b-nothink', 'gemma4:12b', 'gpt-oss:20b', 'claude-opus-4-1', 'gpt-5-codex', 'mistral-small3.2:24b'].map(small)).toEqual([false, false, false, false, false, false]);
  });
});
