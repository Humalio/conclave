/**
 * The PC reports the model names its Hermes setup can reach (docs/connector.md "Hermes models"): the connector asks the endpoint the
 * user's own Hermes config names for its /models list, names only; the hub keeps the names with the PC's report; the delegation sheet
 * offers them as a list for a Hermes agent's model, typing still possible.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import { testConfig, adminLogin } from './hub.js';
// @ts-expect-error plain .mjs
import { hermesModels, modelsUrl, namesOf } from '../../deploy/client/connector/hermesmodels.mjs';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('the connector reads the models list', () => {
  let srv: Server, port = 0, seen: { auth: string | undefined; url: string | undefined }[] = [];
  beforeAll(async () => {
    srv = createServer((req, res) => {
      seen.push({ auth: req.headers.authorization, url: req.url });
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'vm003/qwen3.8-27b' }, { id: 'vm003/gemma-4b' }, { id: 'bad name' }, { id: 'vm003/gemma-4b' }] })); } else { res.statusCode = 404; res.end('{}'); }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as { port: number }).port;
  });
  afterAll(() => { srv.close(); });
  const home = (config: string, dotenv = '') => { const d = mkdtempSync(join(tmpdir(), 'hmodels-')); writeFileSync(join(d, 'config.yaml'), config); if (dotenv) writeFileSync(join(d, '.env'), dotenv); return d; };

  it('names the endpoint from the user config and lists valid, sorted, unique names only', async () => {
    const d = home(`model:\n  default: vm003/qwen3.8-27b\n  provider: litellm\n  base_url: http://127.0.0.1:${port}/v1\n`);
    expect(await hermesModels({ env: { HERMES_HOME: d } })).toEqual(['vm003/gemma-4b', 'vm003/qwen3.8-27b']);
  });
  it('takes the endpoint from the provider entry, and sends the key Hermes would use only to that endpoint', async () => {
    seen = [];
    const d = home(`model:\n  default: m\n  provider: litellm\nproviders:\n  litellm:\n    base_url: http://127.0.0.1:${port}/v1\n    api_key_env: LITELLM_KEY\n`, 'LITELLM_KEY=sk-test-1\nOTHER=1\n');
    expect((await hermesModels({ env: { HERMES_HOME: d } })).length).toBe(2);
    expect(seen).toEqual([{ auth: 'Bearer sk-test-1', url: '/v1/models' }]);
  });
  it('reports nothing for a missing config, no endpoint, a non-http address, a refusal or a dead endpoint', async () => {
    expect(await hermesModels({ env: { HERMES_HOME: mkdtempSync(join(tmpdir(), 'hnone-')) } })).toEqual([]);
    expect(await hermesModels({ env: { HERMES_HOME: home('model:\n  default: m\n  provider: openrouter\n') } })).toEqual([]);
    expect(modelsUrl('model:\n  base_url: file:///etc/passwd\n').url).toBeNull();
    expect(await hermesModels({ env: { HERMES_HOME: home(`model:\n  provider: x\n  base_url: http://127.0.0.1:${port}/nope\n`) } })).toEqual([]);
    expect(await hermesModels({ env: { HERMES_HOME: home('model:\n  provider: x\n  base_url: http://127.0.0.1:1/v1\n') }, timeoutMs: 500 })).toEqual([]);
  });
  it('drops credentials from the address and keeps only names from odd answers', () => {
    expect(modelsUrl('model:\n  base_url: https://u:p@gw.example/v1/?k=1\n').url).toBe('https://gw.example/v1/models');
    expect(namesOf(['a/b', 5, { id: '../x y' }, { name: 'c' }])).toEqual(['a/b', 'c']);
    expect(namesOf(null)).toEqual([]);
  });
});

describe('the hub keeps the names and the console offers them', () => {
  let app: App, base = '', cookie = '', csrf = '';
  const sys = { kind: 'system' as const, id: null };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const cn = async (key: string, body: unknown) => {
    const r = await fetch(`${base}/connector/v1/check-in`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hmlist-'));
    mkdirSync(join(dir, 'vault'), { recursive: true });
    app = await buildApp(testConfig(dir, { maintenanceSeconds: undefined } as Partial<Config>));
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    ({ cookie, csrf } = await adminLogin(base));
  });
  afterAll(async () => { await app.close(); });

  it('stores the names, keeps them when a check-in leaves the field out, clears them on an empty list, and refuses a bad name', async () => {
    const id = (await api('POST', '/pcs', { name: 'hm-pc' })).body.pc.id as string;
    const key = app.keys.createAppKey({ machineId: id, appName: 'claude-code', maxLiveSessions: 10 }, sys).secret;
    const b = { version: '1.4.0', platform: 'win32-x64', node: '22.11.0', git: '2.47.1', clients: [] };
    const pcOf = async () => (await api('GET', '/pcs')).body.pcs.find((p: any) => p.id === id);
    expect((await pcOf()).connector.hermes_models).toEqual([]);
    expect((await cn(key, { ...b, hermes_models: ['vm003/qwen3.8-27b', 'vm003/gemma-4b'] })).status).toBe(200);
    expect((await pcOf()).connector.hermes_models).toEqual(['vm003/qwen3.8-27b', 'vm003/gemma-4b']);
    expect((await cn(key, b)).status).toBe(200);
    expect((await pcOf()).connector.hermes_models).toEqual(['vm003/qwen3.8-27b', 'vm003/gemma-4b']);
    expect((await cn(key, { ...b, hermes_models: ['bad name'] })).status).toBe(400);
    expect((await cn(key, { ...b, hermes_models: [] })).status).toBe(200);
    expect((await pcOf()).connector.hermes_models).toEqual([]);
  });

  it('the delegation sheet fills a model list from the chosen PC for Hermes only, and the field stays a text box', () => {
    const js = readFileSync(join(__dirname, '..', 'public', 'app.js'), 'utf8');
    expect(js).toContain('id="dlgModel" maxlength="80" autocomplete="off" placeholder="Agent\'s own" list="dlgModelList"');
    expect(js).toContain("connector?.hermes_models || []");
    expect(js).toContain("$('#dlgPc', sh)?.addEventListener('change', provHint)");
  });
});
