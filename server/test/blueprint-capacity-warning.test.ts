/**
 * The warning before a Blueprint part is full (fb_ykp64ptugqyd4): bp_read prints the capacity of the project and of the
 * reader's part, says "nearly full" from 90% and "at capacity" at the limit, and the console shows the same two states
 * on the Blueprint page. Hub side: bp_read and the project summary. Console side: the code in public/app.js, run on its own.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
let app: App, base = '', cookie = '', P = '', teamA = '', teamB = '', read: () => Promise<Res>;
let seq = 0;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-cap-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const login = await adminLogin(base);
  cookie = login.cookie;
  const pc = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: login.cookie, 'x-csrf-token': login.csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id;
  const appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 5 }, sys).secret;
  const agent = (label: string) => {
    const a = app.keys.createAgent(label, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, secret: k.secret };
  };
  const ca = agent('coord-a'), cb = agent('coord-b');
  teamA = app.teams.create({ name: 'Signals Lab', goal: 'g', members: [{ agent_id: ca.id, role: 'coordinator', credential_id: ca.cred }] }, sys).id;
  teamB = app.teams.create({ name: 'Tern-9 Keepers', goal: 'g', members: [{ agent_id: cb.id, role: 'coordinator', credential_id: cb.cred }] }, sys).id;
  app.teams.start(teamA, sys); app.teams.start(teamB, sys);
  P = app.blueprint.ensureTeamProject(teamA).id;
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, teamB); // two parts, so neither is the project's only part
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: ca.secret } })) as Res).structuredContent.session_token;
  read = async () => (await c.callTool({ name: 'bp_read', arguments: { session_token: token, limit: 1 } })) as Res;
  app.blueprint.setLimits({ itemsPerProject: 20, itemsPerTeam: 10 });
});
afterAll(async () => { await app?.close(); });

/** n more items in a part, written as the operator would. */
const add = (team: string, n: number) => {
  const ops: Op[] = Array.from({ length: n }, () => {
    const k = `I${++seq}`;
    return { op: 'upsert', kind: 'issue', key: k, title: k, team_id: team } as Op;
  });
  app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops }, { kind: 'operator', id: null });
};
const lines = async () => {
  const r = await read();
  const t = (r.content ?? []).map((c) => c.text).join('\n');
  return { project: /^Project capacity: .*$/m.exec(t)?.[0], team: /^Team part capacity: .*$/m.exec(t)?.[0], data: r.structuredContent.capacity };
};

describe('bp_read tells how full the project and the reader\'s part are', () => {
  it('says nothing but the count below 90%', async () => {
    add(teamA, 8); add(teamB, 1);
    const l = await lines();
    expect(l.project).toBe('Project capacity: 9/20 items.');
    expect(l.team).toBe('Team part capacity: 8/10 items.');
    expect(l.data).toEqual({ project: { used: 9, limit: 20 }, team: { used: 8, limit: 10 } });
  });
  it('says "nearly full" from exactly 90% of the part\'s limit, while the project is still well below it', async () => {
    add(teamA, 1);
    const l = await lines();
    expect(l.team).toBe('Team part capacity: 9/10 items (nearly full).');
    expect(l.project).toBe('Project capacity: 10/20 items.');
  });
  it('says "at capacity" when the part is full, and a write beyond it is refused', async () => {
    add(teamA, 1);
    expect((await lines()).team).toBe('Team part capacity: 10/10 items (at capacity).');
    expect(() => add(teamA, 1)).toThrow(/limit items_per_team/);
    seq--; // the refused item was never written
  });
  it('warns on the project line when the whole project reaches 90% of its limit', async () => {
    add(teamB, 7); // 11 + 7 = 18 of 20
    const l = await lines();
    expect(l.project).toBe('Project capacity: 18/20 items (nearly full).');
    expect(l.data.project).toEqual({ used: 18, limit: 20 });
  });
  it('gives the same numbers to the console in the project summary', async () => {
    const r = await (await fetch(`${base}/api/projects/${P}/summary`, { headers: { cookie } })).json() as any;
    expect(r.capacity.project).toEqual({ used: 18, limit: 20 });
    expect(r.capacity.teams).toEqual(expect.arrayContaining([{ team_id: teamA, used: 10, limit: 10 }, { team_id: teamB, used: 8, limit: 10 }]));
  });
});

/* The console half (public/app.js, the Blueprint page): the code that picks the parts to warn about and draws them,
   cut out of the source and run with small stand-ins for the page's helpers. */
const js = readFileSync(join(__dirname, '..', 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const pick = (() => {
  const from = js.indexOf('const capacity = sum.capacity ?');
  const to = js.indexOf(': [];', from) + 5;
  return new Function('sum', 'team', 'teamName', `${js.slice(from, to)}\nreturn capacity;`) as (sum: unknown, team: string, teamName: (id: string) => string) => { label: string; used: number; limit: number }[];
})();
const draw = (() => {
  const from = js.indexOf('${capacity.length?`<section class="bp-c">') + 2;
  const to = js.indexOf(":''}", from) + 4;
  return new Function('capacity', 'overline', 'row', 'ic', `return ${js.slice(from, to - 1)};`) as (
    capacity: unknown[], overline: (t: string, n: unknown, a: string) => string, row: (o: { lead: string; title: string; meta: string }) => string, ic: (n: string) => string) => string;
})();
const name = (id: string) => ({ team_a: 'Signals Lab', team_b: 'Tern-9 Keepers', project: 'Project level' } as Record<string, string>)[id] ?? id;
const summary = (project: [number, number], teams: [string, number, number][]) => ({ capacity: { project: { used: project[0], limit: project[1] }, teams: teams.map(([team_id, used, limit]) => ({ team_id, used, limit })) } });
const html = (caps: ReturnType<typeof pick>) => draw(caps, (t, _n, a) => `<h>${t}${a}</h>`, (o) => `<row>${o.title}: ${o.meta}</row>`, () => '!');

describe('the Blueprint page warns about parts at 90% or more', () => {
  it('lists none when every part is below 90%, and so draws no card', () => {
    const caps = pick(summary([9, 20], [['team_a', 8, 10], ['team_b', 1, 10]]), '', name);
    expect(caps).toEqual([]);
    expect(html(caps)).toBe('');
  });
  it('lists the project and each part from 90%, with the name people know', () => {
    const caps = pick(summary([18, 20], [['team_a', 9, 10], ['team_b', 8, 10]]), '', name);
    expect(caps.map((c) => [c.label, c.used, c.limit])).toEqual([['Project', 18, 20], ['Signals Lab', 9, 10]]);
  });
  it('shows only the open team\'s part, besides the project', () => {
    const s = summary([18, 20], [['team_a', 9, 10], ['team_b', 10, 10]]);
    expect(pick(s, 'team_b', name).map((c) => c.label)).toEqual(['Project', 'Tern-9 Keepers']);
    expect(pick(s, '', name).map((c) => c.label)).toEqual(['Project', 'Signals Lab', 'Tern-9 Keepers']);
  });
  it('reads "Nearly full" below the limit and "At capacity" at it, with the Blueprint limits button', () => {
    const out = html(pick(summary([20, 20], [['team_a', 9, 10], ['team_b', 10, 10]]), '', name));
    expect(out).toContain('<row>Project: 20 of 20 items · At capacity</row>');
    expect(out).toContain('<row>Signals Lab: 9 of 10 items · Nearly full</row>');
    expect(out).toContain('<row>Tern-9 Keepers: 10 of 10 items · At capacity</row>');
    expect(out).toContain('Blueprint capacity');
    expect(out).toContain('data-bp-capacity>Blueprint limits</button>');
  });
  it('draws nothing when the summary carries no capacity (a member\'s view)', () => {
    expect(pick({}, '', name)).toEqual([]);
  });
});
