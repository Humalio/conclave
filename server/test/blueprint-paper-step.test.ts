/**
 * A paper's steps after submission (docs/blueprint.md, Paper): the operator marks a submitted paper accepted, rejected or
 * published, an accepted one published and a rejected one back to drafting, each with an optional note, and undoes the
 * last step. One revision each with the note in its change note, an audit event and one notice to the team's coordinators;
 * a published paper leaves the card's papers and their deadline, and Research lists it apart.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { itemActions, paperStep } from '../src/blueprint/browse.js';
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
const ids = (d: { actions: { id: string }[] }) => d.actions.map((x) => x.id);
const notices = (key: string) => (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='project_changed' AND body LIKE ? ORDER BY seq").all(coord, `%${key} %`) as { body: string }[]).map((n) => n.body);
const audits = (action: string) => (app.db.prepare('SELECT details FROM audit_events WHERE action=? ORDER BY rowid').all(action) as { details: string }[]).map((r) => JSON.parse(r.details));
const step = async (key: string, to: string, note?: string) => post(`/projects/${P}/items/${key}/paper-step`, { rev: (await read(key)).item.rev, to, ...(note ? { note } : {}) });
const undo = async (key: string) => post(`/projects/${P}/items/${key}/undo-paper-step`, { rev: (await read(key)).item.rev });
const DUE = Date.now() + 30 * 864e5, DOI = 'https://doi.org/10.1000/xyz';

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahpaperstep-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  P = (await post('/projects', { key: 'STP', name: 'Step case', kind: 'research' })).body.project.id;
  const a = app.keys.createAgent('stp-coord', null, sys);
  app.keys.createSessionKey({ agentId: a.id, label: 'stp-coord key' }, sys);
  coord = a.id;
  T = app.teams.create({ name: 'Step One', goal: 'goal', members: [{ agent_id: a.id, role: 'coordinator' }] }, sys).id;
  app.teams.start(T, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, T);
  const op = { kind: 'operator' as const, id: null };
  const w = (ops: unknown[]) => app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops: ops as never }, op);
  for (const [key, title] of [['PAP-1', 'A paper that gets published'], ['PAP-2', 'A paper that gets accepted first'], ['PAP-3', 'A paper that gets rejected']]) {
    w([{ op: 'upsert', kind: 'paper', key, title, status: 'drafting', team_id: T, fields: { target_at: DUE } },
      { op: 'upsert', kind: 'claim', key: `${key}/C1`, parent_key: key, title: 'A claim not yet supported', status: 'draft' }]);
    w([{ op: 'upsert', kind: 'paper', key, status: 'submitted' }]);
  }
});
afterAll(async () => { await app?.close(); });

describe('a paper\'s steps after submission', () => {
  it('offers each status its next steps, to the admin only', async () => {
    const a = (status: string, admin = true) => itemActions({ kind: 'paper', status, fields: {}, deleted_at: null, archived: 0 }, [], admin).filter((x) => x.id === 'paper_step').map((x) => (x as { to: string }).to);
    expect(a('submitted')).toEqual(['accepted', 'rejected', 'published']);
    expect(a('accepted')).toEqual(['published']);
    expect(a('rejected')).toEqual(['drafting']);
    for (const s of ['planned', 'drafting', 'published', 'dropped']) expect(a(s)).toEqual([]);
    expect(a('submitted', false)).toEqual([]);
    const d = await read('PAP-1');
    expect(d.actions.filter((x: { id: string }) => x.id === 'paper_step')).toEqual([{ id: 'paper_step', to: 'accepted' }, { id: 'paper_step', to: 'rejected' }, { id: 'paper_step', to: 'published' }]);
    expect(d.step).toBeUndefined();
  });

  it('marks a submitted paper published at once with its note: history, audit, one coordinator notice, Undo offered', async () => {
    const r = await step('PAP-1', 'published', DOI);
    expect(r.status).toBe(200);
    expect(r.body.item.status).toBe('published');
    const d = await read('PAP-1');
    expect(d.history.revisions[0].note).toBe(`Marked the paper published: ${DOI}`);
    expect(d.step).toMatchObject({ to: 'published', from: 'submitted', note: DOI });
    expect(typeof d.step.at).toBe('number');
    expect(d.actions).toContainEqual({ id: 'undo_step', to: 'submitted' });
    expect(ids(d)).not.toContain('paper_step');
    expect(d.children.map((c: { key: string }) => c.key)).toEqual(['PAP-1/C1']);
    expect(audits('blueprint.paper_step').at(-1)).toMatchObject({ paper: 'PAP-1', from: 'submitted', to: 'published', note: DOI });
    const n = notices('PAP-1');
    expect(n).toHaveLength(1);
    expect(n[0]).toContain('marked your team\'s paper PAP-1 in STP published');
    expect(n[0]).toContain(`Note: ${DOI}`);
  });

  it('a published paper stays on the card after the open ones, with the time it was published, but leaves the nearest deadline', async () => {
    const s = (await get(`/projects/${P}/summary`)).body;
    const keys = s.papers.map((x: { key: string }) => x.key);
    expect(keys).toEqual(['PAP-2', 'PAP-3', 'PAP-1']);
    const pub = s.papers.find((x: { key: string }) => x.key === 'PAP-1');
    expect(pub).toMatchObject({ status: 'published', supported: 0, total: 1 });
    expect(pub.published_at).toBeGreaterThan(Date.now() - 60_000);
    expect(s.papers.find((x: { key: string }) => x.key === 'PAP-2').published_at).toBeUndefined();
    expect(s.published_papers).toBe(1);
    expect(s.nearest_paper?.key).not.toBe('PAP-1');
    const ts = (await get(`/projects/${P}/summary?team=${T}`)).body;
    expect(ts.papers.map((x: { key: string }) => x.key)).toEqual(['PAP-2', 'PAP-3', 'PAP-1']);
    expect(ts.published_papers).toBe(1);
    expect(s.parts[0].papers.map((x: { key: string; status: string }) => x.key + ' ' + x.status)).toEqual(['PAP-2 submitted', 'PAP-3 submitted', 'PAP-1 published']);
    const r = (await get(`/projects/${P}/research`)).body.papers;
    expect(r.find((x: { key: string }) => x.key === 'PAP-1')?.status).toBe('published');
  });

  it('refuses a step the status does not offer, a stale revision, an empty note and an unknown step', async () => {
    const it1 = (await read('PAP-1')).item;
    expect((await post(`/projects/${P}/items/PAP-1/paper-step`, { rev: it1.rev, to: 'accepted' })).status).toBe(409);
    expect((await post(`/projects/${P}/items/PAP-1/paper-step`, { rev: it1.rev - 1, to: 'published' })).status).toBe(409);
    const it2 = (await read('PAP-2')).item;
    expect((await post(`/projects/${P}/items/PAP-2/paper-step`, { rev: it2.rev, to: 'drafting' })).status).toBe(409);
    expect((await post(`/projects/${P}/items/PAP-2/paper-step`, { rev: it2.rev, to: 'published', note: '' })).status).toBe(400);
    expect((await post(`/projects/${P}/items/PAP-2/paper-step`, { rev: it2.rev, to: 'dropped' })).status).toBe(400);
    expect((await post(`/projects/${P}/items/PAP-2/C1/paper-step`, { rev: 1, to: 'published' })).status).toBe(404);
    expect((await post(`/projects/${P}/items/PAP-2/undo-paper-step`, { rev: it2.rev })).status).toBe(409);
  });

  it('Undo returns the paper to the status it had, and its deadline counts again', async () => {
    const r = await undo('PAP-1');
    expect(r.status).toBe(200);
    expect(r.body.item.status).toBe('submitted');
    const d = await read('PAP-1');
    expect(d.history.revisions[0].note).toBe('Undid the last step: back to submitted');
    expect(d.step).toBeUndefined();
    expect(ids(d)).not.toContain('undo_step');
    expect(ids(d)).toContain('paper_step');
    expect(audits('blueprint.paper_step_undone').at(-1)).toMatchObject({ paper: 'PAP-1', from: 'published', to: 'submitted' });
    expect(notices('PAP-1')).toHaveLength(2);
    expect(notices('PAP-1')[1]).toContain('undid the last step on your team\'s paper PAP-1');
    const s = (await get(`/projects/${P}/summary`)).body;
    expect(s.papers.map((x: { key: string }) => x.key)).toContain('PAP-1');
    expect(s.published_papers).toBe(0);
    expect((await undo('PAP-1')).status).toBe(409);
  });

  it('an accepted paper is finished and offers Mark published; Undo goes back one step at a time', async () => {
    expect((await step('PAP-2', 'accepted', 'NeurIPS 2027')).status).toBe(200);
    let d = await read('PAP-2');
    expect(d.step).toMatchObject({ to: 'accepted', from: 'submitted', note: 'NeurIPS 2027' });
    expect(d.actions.filter((x: { id: string }) => x.id === 'paper_step')).toEqual([{ id: 'paper_step', to: 'published' }]);
    const s = (await get(`/projects/${P}/summary`)).body;
    expect(s.papers.map((x: { key: string; status: string }) => x.key + ' ' + x.status)).toEqual(['PAP-1 submitted', 'PAP-3 submitted', 'PAP-2 accepted']);
    expect(s.nearest_paper?.key).not.toBe('PAP-2');
    expect((await step('PAP-2', 'published')).status).toBe(200);
    const after = (await get(`/projects/${P}/summary`)).body;
    expect(after.papers.map((x: { key: string; status: string }) => x.key + ' ' + x.status)).toEqual(['PAP-1 submitted', 'PAP-3 submitted', 'PAP-2 published']);
    expect(after.papers.at(-1).published_at).toBeGreaterThan(Date.now() - 60_000);
    d = await read('PAP-2');
    expect(d.step).toMatchObject({ to: 'published', from: 'accepted', note: null });
    expect(d.history.revisions[0].note).toBe('Marked the paper published');
    expect(d.actions).toContainEqual({ id: 'undo_step', to: 'accepted' });
    expect(notices('PAP-2').at(-1)).toContain('It leaves the live paper list');
  });

  it('a rejected paper offers Back to drafting and Drop the paper; back in drafting it can be submitted again', async () => {
    expect((await step('PAP-3', 'rejected')).status).toBe(200);
    let d = await read('PAP-3');
    expect(d.actions.filter((x: { id: string }) => x.id === 'paper_step')).toEqual([{ id: 'paper_step', to: 'drafting' }]);
    expect(ids(d)).toContain('drop_paper');
    expect(notices('PAP-3').at(-1)).toContain('marked your team\'s paper PAP-3 in STP rejected');
    expect((await step('PAP-3', 'drafting', 'Resubmitting to another venue')).status).toBe(200);
    d = await read('PAP-3');
    expect(d.item.status).toBe('drafting');
    expect(d.step).toMatchObject({ to: 'drafting', from: 'rejected', note: 'Resubmitting to another venue' });
    expect(ids(d)).toContain('mark_submitted');
    expect(d.actions).toContainEqual({ id: 'undo_step', to: 'rejected' });
    expect(notices('PAP-3').at(-1)).toContain('moved your team\'s paper PAP-3 in STP back to drafting');
  });

  it('a project-level paper (no team) takes a step with no notice to anyone', async () => {
    const op = { kind: 'operator' as const, id: null };
    app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops: [{ op: 'upsert', kind: 'paper', key: 'PAP-9', title: 'Nobody owns this one', status: 'submitted' }] as never }, op);
    const count = () => (app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='project_changed'").get() as { n: number }).n;
    const before = count();
    expect((await step('PAP-9', 'published')).status).toBe(200);
    expect(count()).toBe(before);
  });

  it('reads the last step from the revisions, and nothing when the status was not set by a step', () => {
    const rev = (n: number, status: string, note: string | null = null) => ({ rev: n, note, at: n * 10, snapshot: { status } });
    expect(paperStep([rev(3, 'published', `Marked the paper published: ${DOI}`), rev(2, 'submitted'), rev(1, 'drafting')])).toEqual({ to: 'published', from: 'submitted', note: DOI, at: 30, rev: 3 });
    // An edit after the step keeps the step, its note and the status before it.
    expect(paperStep([rev(4, 'accepted', 'title'), rev(3, 'accepted', 'Marked the paper accepted'), rev(2, 'submitted')])).toEqual({ to: 'accepted', from: 'submitted', note: null, at: 30, rev: 3 });
    expect(paperStep([rev(2, 'published', 'Written by an agent'), rev(1, 'submitted')])).toBeNull();
    expect(paperStep([rev(2, 'submitted', 'Marked the paper published'), rev(1, 'drafting')])).toBeNull();
    expect(paperStep([rev(1, 'published', 'Marked the paper published')])).toBeNull();
  });
});
