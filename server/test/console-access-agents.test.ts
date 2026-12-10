/**
 * Settings → Access and agents (docs/design-guidelines.md, Settings workspace): one list of the agents, each with its keys under it,
 * then App keys, Keys with no agent, Expired and revoked (behind Show) and Templates. It replaces Work → Agents, Settings → Keys and
 * the Agent access page, whose addresses and shortcuts now open it. Source checks on public/app.js and index.html, and the list's
 * own helpers run on sample data.
 */
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

const pub = (f: string) => readFileSync(join(process.cwd(), 'public', f), 'utf8').replace(/\r\n/g, '\n');
const js = pub('app.js'), html = pub('index.html');
const line = (start: string) => { const i = js.indexOf(start); if (i < 0) throw new Error(`app.js has no ${start}`); return js.slice(i, js.indexOf('\n', i)); };
const cut = (start: string, end: string) => { const i = js.indexOf(start); if (i < 0) throw new Error(`app.js has no ${start}`); return js.slice(i, js.indexOf(end, i) + end.length); };

const agents: Record<string, string> = { a1: 'Coordinator', a2: 'Developer 3', a3: 'Researcher' };
const lib = new Function('AG', 'keyName', 'stOf', `${['const lsHas = ', 'const sesFacts = ', 'const sesHay = ', 'const sesMatch = ', 'const keyHay = ', 'const keyGone = ', 'const KEY_RANK = ', 'const keySort = '].map(line).join('\n')}
${cut('const accParts = ', '\n};')}
return { accParts };`)(
  (id: string) => (agents[id] ? { label: agents[id] } : undefined),
  (k: { name: string }) => k.name,
  (k: { effective_status: string }) => ['', '', k.effective_status === 'active' ? 'live' : 'susp'],
) as { accParts: (...a: unknown[]) => Parts };
type Key = { id: string; name: string; kind: string; agent_id?: string; effective_status: string; pc?: { name: string }; created_at: number };
type Parts = { agents: { agent: { id: string } }[]; subOf: (s: unknown) => Key[]; app: Key[]; alone: Key[]; gone: Key[]; tpl: { name: string }[] };

const ses = (id: string, project: string, live = true) => ({ agent: { id, label: agents[id], project, role: 'worker' }, live, teams: [], logins: [{ pc: { name: 'workstation' } }] });
const all = [ses('a1', 'Conclave'), ses('a2', 'Conclave'), ses('a3', 'Lab', false)];
const key = (id: string, name: string, kind: string, agent_id: string | undefined, effective_status = 'active', pc = 'workstation'): Key => ({ id, name, kind, agent_id, effective_status, pc: { name: pc }, created_at: 1 });
const keys = [
  key('k1', 'coord-main', 'session_key', 'a1'),
  key('k2', 'dev3-desk', 'session_key', 'a2'), key('k3', 'dev3-laptop', 'session_key', 'a2', 'suspended', 'laptop'),
  key('k4', 'workstation app', 'app_key', undefined),
  key('k5', 'lab newcomer', 'session_key', undefined),
  key('k6', 'old coord', 'session_key', 'a1', 'revoked'),
];
const tpl = [{ name: 'Read-only reviewer', description: 'reads the vault' }, { name: 'Worker with vault write' }];
const parts = (f: Record<string, string> = {}, q = '') => lib.accParts(all, keys, tpl, f, q);
const ids = (L: { id?: string; agent?: { id: string } }[]) => L.map((x) => x.agent?.id ?? x.id);

describe('one list: agents with their keys, then the other sections', () => {
  it('puts each agent\'s live keys under it, and the rest in their own sections', () => {
    const p = parts();
    expect(ids(p.agents)).toEqual(['a1', 'a2', 'a3']);
    expect(ids(p.subOf(all[0]))).toEqual(['k1']);
    expect(ids(p.subOf(all[1]))).toEqual(['k2', 'k3']);
    expect(p.subOf(all[2])).toEqual([]); // the agent with no key: the row says "No key"
    expect(ids(p.app)).toEqual(['k4']);
    expect(ids(p.alone)).toEqual(['k5']);
    expect(ids(p.gone)).toEqual(['k6']);
    expect(p.tpl.map((t) => t.name)).toEqual(['Read-only reviewer', 'Worker with vault write']);
  });

  it('an agent with no key reads "No key", and Expired and revoked opens only with Show (x=1 in the address)', () => {
    const view = cut('VIEWS.sessions = async (arg) => {', '\n};');
    const render = cut('const accAgent = ', '\n};');
    expect(render).toContain('<span class="meta acc-no-key">No key</span>');
    expect(render).toContain('data-key="${esc(only.id)}"');
    expect(render).toContain('data-acc-keys="${esc(s.agent.id)}"');
    expect(render).not.toContain('keyRow');
    expect(view).toContain("(f.x ? sec('Expired and revoked', P.gone.length, P.gone.map((k) => keyRow(k)).join(''), show) : `<section class=\"sec acc-sec\">${overline('Expired and revoked', P.gone.length, show)}</section>`)");
    expect(view).toContain('go({ ...f, x: f.x ? \'\' : \'1\' })');
  });
});

describe('the search matches key rows too (it replaces the Keys list\'s Agent filter)', () => {
  it('a key\'s name finds its agent, and the key itself in the other sections', () => {
    expect(ids(parts({}, 'laptop').agents)).toEqual(['a2']);
    expect(ids(parts({}, 'dev3').agents)).toEqual(['a2']);
    expect(ids(parts({}, 'newcomer').alone)).toEqual(['k5']);
    expect(parts({}, 'newcomer').agents).toEqual([]);
    expect(ids(parts({}, 'workstation app').app)).toEqual(['k4']);
  });
  it('an agent\'s own words still find it, and a template is found by its name or description', () => {
    expect(ids(parts({}, 'researcher').agents)).toEqual(['a3']);
    expect(parts({}, 'vault').tpl.map((t) => t.name)).toEqual(['Read-only reviewer', 'Worker with vault write']);
    expect(parts({}, 'reads').tpl.map((t) => t.name)).toEqual(['Read-only reviewer']);
  });
});

describe('Filters', () => {
  it('the key type: App leaves only app keys; Session keeps the agents', () => {
    const app = parts({ y: 'app_key' });
    expect([app.agents.length, ids(app.app), app.alone.length, app.tpl.length]).toEqual([0, ['k4'], 0, 0]);
    expect(ids(parts({ y: 'session_key' }).agents)).toEqual(['a1', 'a2', 'a3']);
    expect(parts({ y: 'session_key' }).app).toEqual([]);
  });
  it('a status keeps the agents that have such a key, with only those keys under them', () => {
    const p = parts({ s: 'suspended' });
    expect(ids(p.agents)).toEqual(['a2']);
    expect(ids(p.subOf(all[1]))).toEqual(['k3']);
    expect(ids(parts({ s: 'revoked' }).gone)).toEqual(['k6']);
  });
  it('project, team, role and Live describe agents only: the key sections and templates stay out', () => {
    const p = parts({ p: 'Lab' });
    expect([ids(p.agents), p.app.length, p.alone.length, p.gone.length, p.tpl.length]).toEqual([['a3'], 0, 0, 0, 0]);
    expect(ids(parts({ l: '1' }).agents)).toEqual(['a1', 'a2']);
  });
  it('the sheet holds Group by, the key type and the status with the facets; the address keeps them all', () => {
    const view = cut('VIEWS.sessions = async (arg) => {', '\n};');
    for (const s of ["selField('sFlg', 'Group by', [['', 'None'], ['project', 'Project'], ['team', 'Team']]", "selField('sFly', 'Keys'", "selField('sFls', 'Status'"]) expect(view).toContain(s);
    expect(view).toContain("for (const k of ['g', 'y', 's', ...facets.map(([k]) => k)]) nf[k] = $('#sFl' + k, sh).value; closeSheet(); openD('sessions', lsArg(nf), true);");
    expect(js).toContain("const lsArg = (f) => ['l', 'k', 'm', 'y', 's', 'x', 'p', 't', 'r', 'c', 'g', 'q']");
  });
});

describe('old links land on the new tab', () => {
  it('#keys and #grant open Access and agents; a key, a new key and the templates hang under it', () => {
    expect(js).toContain("keys: async () => ['sessions', ''], grant: async () => ['sessions', ''],");
    expect(js).toContain("key: { parent: () => ['sessions'],");
    expect(js).toContain("new: navUnder(() => ['sessions'], 'New key'), app: navUnder(() => ['sessions'], 'New app key'),");
    expect(js).toContain("tpls: navUnder(() => ['sessions'], 'Templates'),");
    expect(js).toContain("sessions: navRoot('Access and agents')");
  });
  it('the S and K shortcuts, Home\'s Agents figure and the delete-hub-data links open it', () => {
    expect(js).toContain("const m = { s: 'sessions', m: 'hometeams', c: 'chats', k: 'sessions',");
    expect(js).toContain("{ id: 'ses', l: 'Agents', go: 'sessions'");
    expect(js).toContain("credentials: ['Keys', 'sessions'],");
    expect(js).toContain("permission_policies: ['Key permissions', 'sessions'], permission_rules: ['Permission rules', 'sessions'], policy_versions: ['Permission history', 'sessions'],");
  });
  it('it is Settings\' first tab, so Settings opens on it; Work has no Agents tab', () => {
    const settings = html.slice(html.indexOf('id="securityBar"'), html.indexOf('id="vaultBar"'));
    expect(settings.match(/data-go="([a-z]+)"/)![1]).toBe('sessions');
    expect(js).toContain("sessions: '#securityBar'");
    expect(js).toContain("const settingsHome = () => $$('#securityBar [data-go]').find(");
    const work = html.slice(html.indexOf('id="agentsBar"'), html.indexOf('id="securityBar"'));
    expect(work).not.toContain('data-go="sessions"');
  });
});

describe('who sees it', () => {
  it('a member keeps the member shell, which has no such tab', () => {
    expect(js).toContain("if (me.setup_needed || me.role !== 'admin') return muEnter(me);");
  });
  it('the routes the list reads are admin-only in core', () => {
    const scopes = readFileSync(join(process.cwd(), 'src', 'admin', 'scopes.ts'), 'utf8');
    for (const r of ['GET /api/sessions', 'GET /api/keys', 'GET /api/templates']) expect(scopes).toContain(`'${r}': 'admin',`);
  });
});

/* The tab is for admins only (Coordinator, 9 Dec): a member still cannot read the agents, keys or templates it lists. */
describe.runIf(HAS_ACCOUNT_PROVIDER)('a member is refused what the list reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'access-agents-')); let app: App;
  const signIn = async (username: string, password: string) => {
    const r = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username, password } });
    expect(r.statusCode).toBe(200);
    return { cookie: r.cookies.map(({ name, value }) => `${name}=${value}`).join('; '), 'x-csrf-token': r.json().csrf as string };
  };
  beforeAll(async () => { mkdirSync(join(dir, 'vault')); app = await buildApp(testConfig(dir)); });
  afterAll(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }); });
  it('GET /api/sessions, /api/keys and /api/templates answer 403 admin_only to a member and 200 to an admin', async () => {
    const admin = await signIn(ADMIN_USERNAME, ADMIN_PASSWORD);
    const made = await app.fastify.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'member1', role: 'member' } });
    expect(made.statusCode).toBe(200);
    const member = await signIn('member1', made.json().password);
    for (const url of ['/api/sessions?all=1', '/api/keys', '/api/templates']) {
      const m = await app.fastify.inject({ method: 'GET', url, headers: member });
      expect([url, m.statusCode, m.json().error]).toEqual([url, 403, 'admin_only']);
      expect((await app.fastify.inject({ method: 'GET', url, headers: admin })).statusCode).toBe(200);
    }
  });
});
