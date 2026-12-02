/**
 * The members' denial matrix for module project routes (docs/modules.md#member-access): a member without the part, an
 * external member without it and a removed member are refused on every route a module declares under /api/projects/,
 * before the module runs, and none is told about a module their grants do not reach, in /api/me or by its script.
 * The routes are read from the hub, so a loaded module's routes are covered without a change here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp, type App } from '../src/app.js';
import { COMPONENTS, type Component } from '../src/modules/people.js';
import { ROUTE_SCOPES } from '../src/admin/scopes.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { defineModule, ModuleRegistry, MODULE_API, type ModuleManifest } from '../src/modules/registry.js';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const dir = mkdtempSync(join(tmpdir(), 'member-denials-'));
const script = join(dir, 'probe.js'), style = join(dir, 'probe.css');
writeFileSync(script, 'export default () => {};');
writeFileSync(style, '.probe{}');

/** Calls that reached a handler of the probe module. */
let handled: string[] = [];
const BASE = '/api/projects/:project/denial-probe';
/** One project route of every kind a module can leave behind: two for members (two parts), and three that are not theirs. */
const PROBE = defineModule({
  id: 'denial-probe', name: 'Denial probe', summary: 'A test module.', moduleApi: MODULE_API, version: '1',
  dependsOn: [], settings: {}, tables: [], migrations: [], jobs: [], instructions: [], tools: [],
  console: { nav: [], screens: [] }, placements: { sidebar: false, projectMenu: true, memberProject: 'messages' },
  consoleAsset: pathToFileURL(script), consoleStyle: pathToFileURL(style),
  contributes: {
    adminScopes: {
      [`GET ${BASE}`]: 'project_part', [`POST ${BASE}`]: 'project_part',
      [`GET ${BASE}/admin`]: 'admin', [`GET ${BASE}/filtered`]: 'filtered',
    },
    memberRoutes: { [`GET ${BASE}`]: 'messages', [`POST ${BASE}`]: 'graph' },
  },
  routes: { admin: ({ api }) => {
    const answer = async (req: { method: string; url: string }) => { handled.push(`${req.method} ${req.url}`); return { ok: true }; };
    api.get(BASE, answer);
    api.post(BASE, answer);
    api.get(`${BASE}/admin`, answer);
    api.get(`${BASE}/filtered`, answer);
    api.get(`${BASE}/undeclared`, answer);
  } },
});

type Session = Record<string, string>;
type Person = { id: string; auth: Session };
let app: App, admin: Session, projectA: string, projectB: string, made = 0;

async function signIn(username: string, password: string): Promise<Session> {
  const r = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username, password } });
  expect(r.statusCode).toBe(200);
  return { cookie: r.cookies.map(({ name, value }) => `${name}=${value}`).join('; '), 'x-csrf-token': r.json().csrf };
}
/** A member (external when asked) holding these parts of these projects. */
async function member(grants: { project: string; parts: readonly Component[] }[], external = false): Promise<Person> {
  const username = `member${++made}`;
  const r = await app.fastify.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username, role: 'member', external } });
  expect(r.statusCode).toBe(200);
  const id = r.json().user.id as string;
  for (const g of grants) {
    app.db.prepare('INSERT INTO user_project_grants(user_id,project_id,components,vault_folders,granted_at) VALUES (?,?,?,?,?)')
      .run(id, g.project, JSON.stringify(g.parts), '[]', Date.now());
  }
  return { id, auth: await signIn(username, r.json().password) };
}
const allBut = (part?: Component) => COMPONENTS.filter((c) => c !== part);

/** Every route under /api/projects/ that core does not own: the modules' project routes, declared or not. */
const moduleRoutes = () => app.adminRoutes.filter((r) => /^\S+ \/api\/projects\/:/.test(r) && !ROUTE_SCOPES[r]).sort();
/** The part a module opens a route to members with, or undefined when the route is not theirs. */
function partOf(route: string): Component | undefined {
  for (const m of app.modules.all) {
    const c = m.contributes;
    if (c?.adminScopes?.[route] === 'project_part') return c.memberRoutes?.[route];
  }
  return undefined;
}
async function call(route: string, project: string, auth: Session) {
  const [method, pattern] = route.split(' ') as ['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string];
  const url = pattern.replace(/^\/api\/projects\/:\w+/, `/api/projects/${project}`).replace(/:\w+/g, 'none');
  const r = await app.fastify.inject({ method, url, headers: auth, ...(method === 'GET' ? {} : { payload: {} }) });
  return { status: r.statusCode, error: (r.body.startsWith('{') ? r.json().error : undefined) as string | undefined };
}
const REFUSED = { status: 403, error: 'admin_only' };
/** The refusal a member gets on a route: core's admin_only, or, on a route the account provider opens to members itself
 * (People.readyRoutes, such as the Users task board), that route's own 403, which never says whether the project exists. */
const refused = (route: string) => (app.users.readyRoutes.has(route) ? { status: 403, error: expect.stringMatching(/_denied$/) } : REFUSED);

/** The modules a person with these grants may be told about: the account provider, and those placed on a part they hold. */
const reachable = (parts: Iterable<Component>) => {
  const held = new Set(parts);
  return app.modules.all.filter((m) => m.accounts || (m.placements?.memberProject && held.has(m.placements.memberProject)));
};
async function expectModules(who: Person, parts: Iterable<Component>) {
  const allowed = reachable(parts).map((m) => m.id);
  const me = await app.fastify.inject({ url: '/api/me', headers: who.auth });
  expect(me.statusCode).toBe(200);
  expect(me.json().modules.map((m: { id: string }) => m.id).sort()).toEqual([...allowed].sort());
  for (const m of app.modules.all) {
    for (const [file, has] of [['console.js', m.consoleAsset], ['console.css', m.consoleStyle]] as const) {
      const r = await app.fastify.inject({ url: `/modules/${m.id}/${file}`, headers: who.auth });
      expect([m.id, file, r.statusCode]).toEqual([m.id, file, has && allowed.includes(m.id) ? 200 : 404]);
    }
  }
}
/** The member parts in play: those that open a route or place a module. */
const parts = () => [...new Set(app.modules.all.flatMap((m: ModuleManifest) =>
  [...Object.values(m.contributes?.memberRoutes ?? {}), ...(m.placements?.memberProject ? [m.placements.memberProject] : [])]))];

describe.runIf(HAS_ACCOUNT_PROVIDER)('members and module project routes', () => {
  beforeAll(async () => {
    mkdirSync(join(dir, 'vault'));
    // Source-level runs carry the account provider among the built-ins; a hub with a modules folder loads its own set.
    const inSource = BUILTIN_MODULES.some((m) => m.accounts);
    app = await buildApp(testConfig(dir), inSource ? { modules: new ModuleRegistry([...BUILTIN_MODULES, PROBE]) } : {});
    admin = await signIn(ADMIN_USERNAME, ADMIN_PASSWORD);
    for (const m of app.modules.all) if (!app.modules.isOn(m.id)) app.moduleSwitch.set(m.id, true, { kind: 'system', id: null });
    const project = async (key: string, name: string) => (await app.fastify.inject({ method: 'POST', url: '/api/projects', headers: admin, payload: { key, name } })).json().project.id as string;
    projectA = await project('DNA', 'Denials A');
    projectB = await project('DNB', 'Denials B');
  });
  afterAll(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }); });

  it('reads the module project routes from the hub, and each member route names its part', () => {
    const routes = moduleRoutes();
    expect(routes.length).toBeGreaterThan(0);
    for (const m of app.modules.all) {
      for (const route of Object.keys(m.contributes?.memberRoutes ?? {})) {
        expect(routes).toContain(route);
        expect(partOf(route)).toBeDefined();
      }
    }
  });

  it('lets a member who holds the part past the hub check, so a refusal below is the check at work', async () => {
    const full = await member([{ project: projectA, parts: allBut() }]);
    const open = moduleRoutes().filter((route) => partOf(route));
    for (const route of open) expect([route, (await call(route, projectA, full.auth)).error]).not.toEqual([route, 'admin_only']);
    for (const route of moduleRoutes().filter((route) => !partOf(route))) expect([route, await call(route, projectA, full.auth)]).toEqual([route, refused(route)]);
    await expectModules(full, allBut());
  });

  for (const external of [false, true]) {
    const who = external ? 'an external member' : 'a member';

    it(`refuses ${who} without the part on every module project route, and does not name its modules`, async () => {
      for (const part of parts()) {
        // Everything but the part, on this project and on another: another part's grant carries nothing over.
        const without = await member([{ project: projectA, parts: allBut(part) }, { project: projectB, parts: allBut(part) }], external);
        handled = [];
        for (const route of moduleRoutes()) {
          if (partOf(route) && partOf(route) !== part) continue;
          expect([part, route, await call(route, projectA, without.auth)]).toEqual([part, route, refused(route)]);
        }
        expect(handled).toEqual([]);
        await expectModules(without, allBut(part));
      }
    });

    it(`refuses ${who} of another project on every module project route`, async () => {
      const elsewhere = await member([{ project: projectB, parts: allBut() }], external);
      handled = [];
      for (const route of moduleRoutes()) expect([route, await call(route, projectA, elsewhere.auth)]).toEqual([route, refused(route)]);
      expect(handled).toEqual([]);
    });

    it(`tells ${who} with no grant about the account module only`, async () => {
      const none = await member([], external);
      for (const route of moduleRoutes()) expect([route, await call(route, projectA, none.auth)]).toEqual([route, refused(route)]);
      await expectModules(none, []);
    });

    it(`refuses ${who} removed from the project at once, on the same session`, async () => {
      const gone = await member([{ project: projectA, parts: allBut() }], external);
      await expectModules(gone, allBut());
      const removed = await app.fastify.inject({ method: 'PUT', url: `/api/users/${gone.id}/grants`, headers: admin, payload: { grants: [] } });
      expect(removed.statusCode).toBe(200);
      handled = [];
      for (const route of moduleRoutes()) expect([route, await call(route, projectA, gone.auth)]).toEqual([route, refused(route)]);
      expect(handled).toEqual([]);
      await expectModules(gone, []);
    });

    it(`ends the session of ${who} whose account is disabled`, async () => {
      const gone = await member([{ project: projectA, parts: allBut() }], external);
      const disabled = await app.fastify.inject({ method: 'POST', url: `/api/users/${gone.id}/disable`, headers: admin, payload: {} });
      expect(disabled.statusCode).toBe(200);
      handled = [];
      for (const route of moduleRoutes()) expect([route, (await call(route, projectA, gone.auth)).status]).toEqual([route, 401]);
      expect(handled).toEqual([]);
      expect((await app.fastify.inject({ url: '/api/me', headers: gone.auth })).statusCode).toBe(401);
      for (const m of app.modules.all) expect((await app.fastify.inject({ url: `/modules/${m.id}/console.js`, headers: gone.auth })).statusCode).toBe(404);
    });
  }
});
