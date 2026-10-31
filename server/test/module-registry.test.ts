/**
 * The module registry (modules design, M1): manifests, dependencies, the stage order of tools, jobs and console views, and
 * the null fallbacks core uses when a module is off. The hub with every module on is covered by module-snapshot.test.ts;
 * here a hub with Blueprint and Designs off shows that core keeps working without them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { ModuleRegistry, defineModule, type ModuleManifest, type ToolKit } from '../src/modules/registry.js';
import { BUILTIN_MODULES, allModulesOn } from '../src/modules/builtin.js';
import { NO_BLUEPRINT_FOR_TEAMS, NO_BLUEPRINT_FOR_DECISIONS, NO_HARDWARE_CHECKIN, optionalModulePorts, type OptionalModuleKit } from '../src/modules/fallbacks.js';
import { KeyError } from '../src/keys/keys.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const bare = (id: ModuleManifest['id'], o: Partial<ModuleManifest> = {}): ModuleManifest => defineModule({
  id, name: id, summary: '', tables: [], version: '1', moduleApi: 1, dependsOn: [], settings: {}, tools: [], routes: {}, console: { nav: [], screens: [] }, instructions: [], migrations: [], jobs: [], ...o,
});

describe('the registry', () => {
  it('refuses a folder module and its dependents when service setup fails', () => {
    const dependentSetup = vi.fn(() => ({}));
    const workingSetup = vi.fn(() => ({}));
    const broken = bare('ideas', { setup:() => { throw new Error('fixture failed'); },
      contributes:{ roleTools:() => ['broken_tool'] } });
    const dependent = bare('skills', { dependsOn:['ideas'], setup:dependentSetup });
    const working = bare('feedback', { setup:workingSetup, contributes:{ roleTools:() => ['working_tool'] } });
    const modules = new ModuleRegistry([dependent, broken, working], undefined, {
      sources:new Map([[broken.id,{dir:'fixture',hash:'fixture'}]]),
    });
    const shared = modules.contributions;
    optionalModulePorts({modules} as OptionalModuleKit);
    expect(dependentSetup).not.toHaveBeenCalled();
    expect(workingSetup).toHaveBeenCalledOnce();
    expect(modules.views().map((module) => module.id)).toEqual([working.id]);
    expect(modules.refused).toEqual([
      {name:broken.id,reason:'Service setup failed: fixture failed'},
      {name:dependent.id,reason:'Service setup depends on the refused module ideas.'},
    ]);
    expect(shared.roleTools('worker')).toEqual(['working_tool']);
  });

  it('lists the built-in modules of the spec review cut, all on, with their dependencies', () => {
    const r = allModulesOn();
    expect(BUILTIN_MODULES.map((m) => m.id)).toEqual(['blueprint', 'vault', 'graph', 'feedback', 'designs', 'assistant']);
    expect(r.enabled()).toHaveLength(BUILTIN_MODULES.length);
    const deps = Object.fromEntries(BUILTIN_MODULES.map((m) => [m.id, m.dependsOn]));
    expect(deps).toEqual({ blueprint: ['vault'], vault: [], graph: ['vault'], feedback: [], designs: ['blueprint'], assistant: [] });
    // Core stays core: no module for checkout, relay, channels or tasks.
    for (const id of ['checkout', 'relay', 'channels', 'tasks']) expect(BUILTIN_MODULES.some((m) => m.id === id)).toBe(false);
  });
  it('refuses a module on while one it depends on is off, and an unknown module', () => {
    expect(() => new ModuleRegistry(BUILTIN_MODULES, ['blueprint'])).toThrow('needs vault');
    expect(() => new ModuleRegistry(BUILTIN_MODULES, ['vault', 'designs'])).toThrow('needs blueprint');
    expect(() => new ModuleRegistry(BUILTIN_MODULES, ['nope' as never])).toThrow('No module nope');
    expect(() => new ModuleRegistry([bare('graph', { dependsOn: ['vault'] })])).toThrow('not a module');
    expect(() => new ModuleRegistry([bare('vault'), bare('vault')])).toThrow('share an id');
  });
  it('registers tools by stage, in registry order, for every module, and says which are off', () => {
    const seen: string[] = [];
    const mods = [
      bare('blueprint', { dependsOn: ['vault'], tools: [{ stage: 'work', register: () => seen.push('blueprint:work') }] }),
      bare('vault', { tools: [{ stage: 'files', register: () => seen.push('vault:files') }, { stage: 'work', register: () => seen.push('vault:work') }] }),
      bare('hardware', { tools: [{ stage: 'extras', register: () => seen.push('hardware:extras') }] }),
    ];
    const kit = {} as ToolKit;
    const r = new ModuleRegistry(mods, ['vault', 'blueprint']);
    for (const s of ['files', 'work', 'extras'] as const) r.tools(s, kit);
    // A module that is off keeps its tools registered (a call answers module_disabled) and out of the list.
    expect(seen).toEqual(['vault:files', 'blueprint:work', 'vault:work', 'hardware:extras']);
    expect(r.refusal('vault', false)).toContain('blueprint');
    expect(r.refusal('hardware', true)).toBeNull();
  });
  it('lists the jobs of modules that are on, and every module for the console with its nav', () => {
    const r = new ModuleRegistry(BUILTIN_MODULES, ['vault', 'graph', 'feedback']);
    expect(r.jobs('start').map((j) => j.id)).toEqual(['mirror']);
    expect(r.jobs('upkeep').map((j) => j.id)).toEqual(['curator-wakes', 'flag-tasks']);
    expect(allModulesOn().jobs('upkeep').map((j) => j.id)).toEqual(['curator-wakes', 'flag-tasks', 'assistant']);
    expect(r.views().map(({ id }) => id)).toContain('feedback');
    expect(r.views().find((v) => v.id === 'vault')!.on).toBe(true);
  });
});

describe('the null fallbacks', () => {
  it('teams: no project and no sole team, and Blueprint requests refused as module_disabled', () => {
    expect(NO_BLUEPRINT_FOR_TEAMS.soleTeam('p1')).toBeNull();
    expect(NO_BLUEPRINT_FOR_TEAMS.projectOfTeam('t1')).toBeUndefined();
    expect(NO_BLUEPRINT_FOR_TEAMS.openRefineOf('t1')).toBeUndefined();
    for (const call of [() => NO_BLUEPRINT_FOR_TEAMS.requestPlan('t1', null, { kind: 'operator', id: 'u' }), () => NO_BLUEPRINT_FOR_TEAMS.ensureTeamProject('t1')]) {
      try { call(); expect.unreachable(); } catch (e) { expect(e).toBeInstanceOf(KeyError); expect((e as KeyError).code).toBe('module_disabled'); }
    }
  });
  it('decisions are kept in the hub only; hardware samples are accepted and dropped', () => {
    expect(NO_BLUEPRINT_FOR_DECISIONS.designOf('t1', ['ADR-1'])).toBeNull();
    expect(NO_BLUEPRINT_FOR_DECISIONS.clarify({ id: 'd', team_id: 't', refs: [] }, null, { kind: 'operator', id: 'u' }, null)).toBeNull();
    expect(NO_HARDWARE_CHECKIN.ingest('pc', [])).toEqual({ accepted: 0, duplicates: 0, skewed: 0 });
  });
});

describe('a hub with Blueprint and Designs off', () => {
  const sys = { kind: 'system' as const, id: null };
  let app: App, base = '', cookie = '', csrf = '', appKey = '';
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const cn = async (path: string, body: unknown) => {
    const r = await fetch(`${base}/connector/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${appKey}` }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahmodoff-'));
    mkdirSync(join(dir, 'vault'));
    app = await buildApp(testConfig(dir), { modules: new ModuleRegistry(BUILTIN_MODULES, ['vault', 'graph', 'feedback']) });
    await app.store.ready;
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    ({ cookie, csrf } = await adminLogin(base));
    const pc = (await api('POST', '/pcs', { name: 'gpu-box' })).body.pc.id as string;
    appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 5 }, sys).secret;
  });
  afterAll(async () => { await app?.close(); });

  it('lists no Blueprint or Hardware tools, and keeps the vault, graph, feedback and core tools', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    const names = ((await r.json()) as any).result.tools.map((t: { name: string }) => t.name) as string[];
    expect(names.filter((n) => n.startsWith('bp_') || n.startsWith('hw_'))).toEqual([]);
    for (const t of ['session_login', 'file_read', 'file_update', 'share_create', 'graph_query', 'feedback_file', 'task_list', 'channel_open', 'directives_read']) expect(names, t).toContain(t);
  });
  it('mounts no Hardware or Blueprint admin routes, and /api/me says which modules are off', async () => {
    expect((await api('GET', '/hardware')).status).toBe(404);
    expect((await api('GET', '/vault/conflicts')).status).toBe(200);
    const me = (await api('GET', '/me')).body;
    expect(me.modules.filter((m: any) => !m.on).map((m: any) => m.id)).toEqual(['blueprint', 'designs', 'assistant']);
  });
  it('core teams work, and a status request answers that the Blueprint module is off', () => {
    const a = app.keys.createAgent('coord', null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: 'coord' }, sys);
    const team = app.teams.create({ name: 'No Blueprint', goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
    app.teams.start(team, sys);
    expect(app.teams.team(team)?.status).not.toBe('stopped');
    expect(() => app.teams.requestStatus(team, null, sys)).toThrow('Blueprint module is off');
  });
});
