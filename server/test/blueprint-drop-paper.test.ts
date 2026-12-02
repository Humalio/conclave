/**
 * Drop the paper (docs/blueprint.md, Paper): the operator drops a paper from any status, submitted included, with an
 * optional reason, and brings it back to the status it had. One revision each with the reason in its note, an audit event,
 * one notice to the team's coordinators; claims stay, and a dropped paper's deadline no longer counts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { itemActions, paperDrop } from '../src/blueprint/browse.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type S = { cookie: string; csrf: string };
let app: App, base = '', admin: S, P = '', T = '', coord = '';
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
const get = (p: string) => call('GET', p);
const post = (p: string, b: unknown = {}) => call('POST', p, b);
const read = async (key: string) => (await get(`/projects/${P}/items/${key}`)).body;
const notices = () => (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='project_changed' AND body LIKE '%PAP-1%' ORDER BY seq").all(coord) as { body: string }[]).map((n) => n.body);
const DUE = Date.now() + 30 * 864e5;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahdroppaper-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  P = (await post('/projects', { key: 'DRP', name: 'Drop case', kind: 'research' })).body.project.id;
  const a = app.keys.createAgent('drp-coord', null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: 'drp-coord key' }, sys);
  coord = a.id;
  T = app.teams.create({ name: 'Drop One', goal: 'goal', members: [{ agent_id: a.id, role: 'coordinator' }] }, sys).id;
  app.teams.start(T, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, T);
  const op = { kind: 'operator' as const, id: null };
  const w = (ops: unknown[]) => app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops: ops as never }, op);
  w([{ op: 'upsert', kind: 'paper', key: 'PAP-1', title: 'A paper we stop', status: 'drafting', team_id: T, fields: { target_at: DUE, manuscript: 'papers/pap1.md' } },
    { op: 'upsert', kind: 'claim', key: 'PAP-1/C1', parent_key: 'PAP-1', title: 'A claim that stays', status: 'draft' }]);
  w([{ op: 'upsert', kind: 'paper', key: 'PAP-1', status: 'submitted' }]);
});
afterAll(async () => { await app?.close(); });

describe('Drop the paper', () => {
  it('a live paper offers Drop the paper to the admin, from any status, submitted included', async () => {
    const d = await read('PAP-1');
    expect(d.item.status).toBe('submitted');
    expect(d.actions.map((x: { id: string }) => x.id)).toContain('drop_paper');
    expect(d.dropped).toBeUndefined();
    for (const status of ['planned', 'drafting', 'submitted', 'accepted', 'rejected', 'published']) {
      expect(itemActions({ kind: 'paper', status, fields: {}, deleted_at: null, archived: 0 }, [], true).map((x) => x.id)).toContain('drop_paper');
    }
    expect(itemActions({ kind: 'paper', status: 'submitted', fields: {}, deleted_at: null, archived: 0 }, [], false)).toEqual([]);
  });

  it('drops it at once with the reason: history, audit, one coordinator notice; claims and the manuscript stay', async () => {
    const before = (await read('PAP-1')).item;
    const r = await post(`/projects/${P}/items/PAP-1/drop-paper`, { rev: before.rev, reason: 'We decided not to pursue it' });
    expect(r.status).toBe(200);
    expect(r.body.item.status).toBe('dropped');
    const d = await read('PAP-1');
    expect(d.item.fields.manuscript).toBe('papers/pap1.md');
    expect(d.children.map((c: { key: string }) => c.key)).toEqual(['PAP-1/C1']);
    expect(d.history.revisions[0].note).toBe('Dropped the paper: We decided not to pursue it');
    expect(d.dropped).toMatchObject({ from: 'submitted', reason: 'We decided not to pursue it' });
    expect(d.actions).toContainEqual({ id: 'bring_back', to: 'submitted' });
    expect(d.actions.map((x: { id: string }) => x.id)).not.toContain('drop_paper');
    const ev = app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.paper_dropped'").get() as { details: string };
    expect(JSON.parse(ev.details)).toMatchObject({ paper: 'PAP-1', from: 'submitted', to: 'dropped', reason: 'We decided not to pursue it' });
    const n = notices();
    expect(n).toHaveLength(1);
    expect(n[0]).toContain('dropped your team\'s paper PAP-1');
    expect(n[0]).toContain('Reason: We decided not to pursue it');
  });

  it('a dropped paper\'s deadline no longer counts: it leaves the summary, the card and the Research list', async () => {
    const s = (await get(`/projects/${P}/summary`)).body;
    expect(JSON.stringify(s.papers ?? [])).not.toContain('PAP-1');
    expect((await get(`/projects/${P}/research`)).body.papers.map((x: { key: string }) => x.key)).not.toContain('PAP-1');
  });

  it('refuses a stale revision and a second drop', async () => {
    const it0 = (await read('PAP-1')).item;
    expect((await post(`/projects/${P}/items/PAP-1/drop-paper`, { rev: it0.rev })).status).toBe(409);
    expect((await post(`/projects/${P}/items/PAP-1/bring-back-paper`, { rev: it0.rev - 1 })).status).toBe(409);
    expect((await post(`/projects/${P}/items/PAP-1/drop-paper`, { rev: 1, reason: '' })).status).toBe(400);
    expect((await post(`/projects/${P}/items/PAP-1/C1/drop-paper`, { rev: 1 })).status).toBe(404);
  });

  it('Bring it back restores the status it had, and the deadline counts again', async () => {
    const it0 = (await read('PAP-1')).item;
    const r = await post(`/projects/${P}/items/PAP-1/bring-back-paper`, { rev: it0.rev });
    expect(r.status).toBe(200);
    expect(r.body.item.status).toBe('submitted');
    const d = await read('PAP-1');
    expect(d.dropped).toBeUndefined();
    expect(d.actions.map((x: { id: string }) => x.id)).toContain('drop_paper');
    expect(d.history.revisions[0].note).toBe('Brought the paper back to submitted');
    expect(app.db.prepare("SELECT 1 x FROM audit_events WHERE action='blueprint.paper_brought_back'").get()).toBeTruthy();
    expect(notices()).toHaveLength(2);
    expect((await get(`/projects/${P}/summary`)).body.papers.map((x: { key: string }) => x.key)).toContain('PAP-1');
    expect((await post(`/projects/${P}/items/PAP-1/bring-back-paper`, { rev: d.item.rev })).status).toBe(409);
  });

  it('a project-level paper (no team) drops with no notice to anyone', async () => {
    const op = { kind: 'operator' as const, id: null };
    app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops: [{ op: 'upsert', kind: 'paper', key: 'PAP-9', title: 'Nobody owns this one', status: 'planned' }] as never }, op);
    const count = () => (app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='project_changed'").get() as { n: number }).n;
    const before = count(), it0 = (await read('PAP-9')).item;
    expect(it0.team_id).toBeNull();
    expect((await post(`/projects/${P}/items/PAP-9/drop-paper`, { rev: it0.rev, reason: 'No owner' })).status).toBe(200);
    expect(count()).toBe(before);
    expect((await read('PAP-9')).dropped).toMatchObject({ from: 'planned', reason: 'No owner' });
  });

  it('reads the drop from the revisions: the status before, the reason, and planned when nothing came before', () => {
    const rev = (n: number, status: string, note: string | null = null) => ({ rev: n, note, at: n * 10, snapshot: { status } });
    expect(paperDrop([rev(3, 'dropped', 'Dropped the paper: Out of scope'), rev(2, 'drafting'), rev(1, 'planned')])).toEqual({ from: 'drafting', reason: 'Out of scope', at: 30, rev: 3 });
    // An edit after the drop keeps the drop's reason and the status before it.
    expect(paperDrop([rev(4, 'dropped', 'title'), rev(3, 'dropped', 'Dropped the paper'), rev(2, 'accepted')])).toEqual({ from: 'accepted', reason: null, at: 30, rev: 3 });
    expect(paperDrop([rev(1, 'dropped')])?.from).toBe('planned');
    expect(paperDrop([rev(2, 'drafting')])).toBeNull();
  });
});
