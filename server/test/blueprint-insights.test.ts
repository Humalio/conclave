/**
 * Blueprint list insights (docs/blueprint.md §6.1, browse `ins=1`): the figures of the console's wide-screen rail are over the
 * whole filtered list, across every page, and follow each filter and the search: the statuses, the areas (built or verified of
 * all), the drafts left alone for a week, the agreed requirements no task names, and those built but not verified.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const DAY = 86_400_000;
type S = { cookie: string; csrf: string };
let app: App, base = '', admin: S, P = '', T = '';
const get = async (path: string) => {
  const r = await fetch(`${base}/api${path}`, { headers: { cookie: admin.cookie, 'x-csrf-token': admin.csrf } });
  const text = await r.text();
  expect(r.status, text).toBe(200);
  return JSON.parse(text);
};
const post = async (path: string, body: unknown) => (await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: JSON.stringify(body) })).json() as Promise<any>;
const STATUS = ['draft', 'agreed', 'built', 'verified', 'dropped'];
const MODS = ['AAA', 'BBB', 'CCC'];
/** Every item of a list, across its pages, with each one's status and area. */
async function every(q: string): Promise<{ key: string; status: string; area: string; kind: string }[]> {
  const out: { key: string; status: string; area: string; kind: string }[] = [];
  let cursor: string | null = null;
  do {
    const r = await get(`/projects/${P}/browse?${q}&limit=100${cursor ? `&cursor=${cursor}` : ''}`);
    out.push(...r.items.map((i: any) => ({ key: i.key, status: i.status, kind: i.kind, area: i.kind === 'fr' ? i.parent?.key : i.fields?.category })));
    cursor = r.next_cursor;
  } while (cursor);
  return out;
}
const tally = (xs: string[]) => { const m: Record<string, number> = {}; for (const x of xs) m[x] = (m[x] ?? 0) + 1; return m; };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahins-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  P = (await post('/projects', { key: 'INS', name: 'Insights' })).project.id;
  const a = app.keys.createAgent('ins-coord', null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: 'ins-coord key' }, sys);
  T = app.teams.create({ name: 'Insight One', goal: 'goal', members: [{ agent_id: a.id, role: 'coordinator' }] }, sys).id;
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, T);
  const op = { kind: 'operator' as const, id: null };
  const w = (ops: unknown[]) => { for (let i = 0; i < ops.length; i += 50) app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops: ops.slice(i, i + 50) as never }, op); };
  w(MODS.map((m) => ({ op: 'upsert', kind: 'module', key: m, title: `Module ${m}` })));
  // 90 FRs over three modules and every status, every fifth titled "gauge" for the search; 10 NFRs.
  const reqs: unknown[] = [];
  for (let i = 1; i <= 90; i++) reqs.push({ op: 'upsert', kind: 'fr', key: `FR-${MODS[i % 3]}-${String(i).padStart(3, '0')}`, parent_key: MODS[i % 3], title: `${i % 5 ? 'Requirement' : 'Gauge'} ${i}`, status: STATUS[i % 5], fields: { priority: i % 2 ? 'must' : 'should' } });
  for (let i = 1; i <= 10; i++) reqs.push({ op: 'upsert', kind: 'nfr', key: `NFR-SEC-${String(i).padStart(3, '0')}`, parent_key: 'AAA', title: `Quality ${i}`, status: STATUS[i % 5], fields: { category: 'security' } });
  w(reqs);
  // Drafts left alone: every draft FR numbered below 40 was last changed 10 days ago; one 6 days ago does not count.
  app.db.prepare("UPDATE bp_items SET updated_at=? WHERE project_id=? AND kind='fr' AND status='draft' AND CAST(substr(key, -3) AS INTEGER) < 40").run(Date.now() - 10 * DAY, P);
  app.db.prepare("UPDATE bp_items SET updated_at=? WHERE project_id=? AND key='FR-AAA-045'").run(Date.now() - 6 * DAY, P);
  // A task names every agreed FR of module AAA: those are not in No task.
  const named = (await every('section=2&kind=fr&status=agreed')).filter((i) => i.area === 'AAA').map((i) => i.key);
  app.db.prepare('INSERT INTO tasks(id,team_id,title,status,claimable,created_at,updated_at,plan_refs) VALUES (?,?,?,?,0,?,?,?)').run('task_ins1', T, 'Task', 'open', Date.now(), Date.now(), JSON.stringify(named));
  app.db.prepare('UPDATE projects SET version=version+1 WHERE id=?').run(P);
});
afterAll(async () => { await app?.close(); });

/** The insights of a filtered list against the list itself, read page by page. */
async function check(q: string) {
  const r = await get(`/projects/${P}/browse?${q}&limit=25&ins=1`);
  const L = await every(q);
  const ins = r.insights;
  expect(ins.total).toBe(L.length);
  expect(ins.total).toBe(r.total);
  expect(Object.fromEntries(ins.status.map((s: any) => [s.value, s.count]))).toEqual(tally(L.map((i) => i.status)));
  expect(ins.status.every((s: any) => s.count > 0)).toBe(true);
  if (ins.areas) {
    const req = L.filter((i) => i.area);
    expect(Object.fromEntries(ins.areas.map((a: any) => [a.value, a.total]))).toEqual(tally(req.map((i) => i.area)));
    expect(Object.fromEntries(ins.areas.map((a: any) => [a.value, a.done]))).toEqual(Object.fromEntries(Object.keys(tally(req.map((i) => i.area))).map((a) => [a, req.filter((i) => i.area === a && ['built', 'verified'].includes(i.status)).length])));
    for (const a of ins.areas) expect(a.status.reduce((n: number, s: any) => n + s.count, 0)).toBe(a.total);
  }
  expect(ins.built).toBe(L.filter((i) => i.status === 'built').length);
  // The drafts and the No task entries are those of the list, and their counts equal the lists they open.
  const keys = new Set(L.map((i) => i.key));
  for (const i of [...ins.stale.items, ...(ins.no_task?.items ?? [])]) expect(keys.has(i.key)).toBe(true);
  expect(ins.stale.items.every((i: any) => i.days >= 7)).toBe(true);
  if (ins.no_task) expect(ins.no_task.count).toBe(q.includes("gap=no_task") ? L.length : (await every(`${q}&gap=no_task`)).length);
  return ins;
}

describe('Blueprint list insights', () => {
  it('are only sent when asked for', async () => {
    expect((await get(`/projects/${P}/browse?section=2`)).insights).toBeUndefined();
  });

  it('count the whole list, not the page, and follow every filter and the search', async () => {
    const all = await check('section=2&kind=fr');
    expect(all.total).toBe(90);
    expect(all.areas.map((a: any) => a.value).sort()).toEqual(MODS);
    // The 7 drafts below 40 were left alone for 10 days, oldest first; the one changed 6 days ago is not among them.
    expect(all.stale.count).toBe(7);
    expect(all.stale.items).toHaveLength(3);
    expect(all.stale.items.map((i: any) => i.key)).not.toContain('FR-AAA-045');
    // 18 agreed FRs, the 6 of AAA named by a task.
    expect(all.no_task.count).toBe(12);
    expect(all.built).toBe(18);

    const area = await check('section=2&kind=fr&f=area:BBB');
    expect(area.total).toBe(30);
    expect(area.areas.map((a: any) => a.value)).toEqual(['BBB']);
    const pri = await check(`section=2&f=${encodeURIComponent('priority:must,area:AAA')}`);
    expect(pri.total).toBeLessThan(all.total);
    const st = await check('section=2&kind=fr&status=built');
    expect(st.status).toEqual([{ value: 'built', label: 'Built', count: 18 }]);
    expect(st.stale.count).toBe(0);
    const search = await check('section=2&kind=fr&q=gauge');
    expect(search.total).toBe(18);
    await check('section=2&sel=open');
    await check('section=2&gap=no_task');
  });

  it('give areas only where the kinds in view have them', async () => {
    const ms = await get(`/projects/${P}/browse?section=4&ins=1`);
    expect(ms.insights.areas).toBeNull();
    expect(ms.insights.no_task).toBeNull();
  });
});
