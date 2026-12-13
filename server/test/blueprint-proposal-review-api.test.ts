/**
 * The review diff through the proposals API on a real database (task_cv534zmx4vixhio2): a worker proposes a change to a requirement's
 * text, a Roadmap chart and the removal of a risk that a requirement depends on. The open proposal is compared with the items now;
 * once applied, the same proposal is read as it was made (read only, against the base).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';
let P = '', teamA = '', workerA = '', coordA = '';
type R = { status: number; body: any };
const call = async (method: string, path: string, body?: unknown): Promise<R> => {
  const headers: Record<string, string> = { 'content-type': 'application/json', cookie };
  if (method !== 'GET') headers['x-csrf-token'] = csrf;
  const r = await fetch(`${base}/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahbpreview-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
  const agent = (label: string) => { const a = app.keys.createAgent(label, null, sys); const k = app.keys.createSessionKey({ agentId: a.id, label }, sys); return { id: a.id, cred: k.credential.id }; };
  const ca = agent('Dana'), wa = agent('Wynn');
  workerA = wa.id;
  coordA = ca.id;
  teamA = app.teams.create({ name: 'Signals Lab', goal: 'g', members: [{ agent_id: ca.id, role: 'coordinator', credential_id: ca.cred }, { agent_id: wa.id, role: 'worker', credential_id: wa.cred }] }, sys).id;
  app.teams.start(teamA, sys);
  const own = app.blueprint.projectOfTeam(teamA)!;
  P = own.id;
  app.blueprint.write(P, { version: own.version, ops: [
    { op: 'upsert', kind: 'module', key: 'FP', title: 'Field Physics', team_id: teamA },
    { op: 'upsert', kind: 'fr', key: 'FR-FP-01', parent_key: 'FP', title: 'Field model fits run 46', body: 'The reader checks every reference before the submission goes out.' },
    { op: 'upsert', kind: 'ac', key: 'FR-FP-01/AC1', parent_key: 'FR-FP-01', title: 'Acceptance', team_id: teamA, fields: { then: 'Residual under 2 %' } },
  ] }, { kind: 'operator', id: null });
});
afterAll(async () => { await app?.close(); });

describe('the review diff through the proposals API', () => {
  let proposalId = '';

  it('a worker\'s proposal comes back with its diff against the items now', async () => {
    const v = app.blueprint.project(P)!.version;
    const s = app.blueprint.submit(P, { version: v, team_id: teamA, ops: [
      { op: 'upsert', kind: 'fr', key: 'FR-FP-01', body: 'The reader checks every citation before the submission goes out.' },
      { op: 'remove', key: 'FR-FP-01/AC1', reason: 'Covered by the new check' },
    ] }, coordA);
    expect(s.status).toBe('proposed');
    proposalId = s.status === 'proposed' ? s.proposal.id : '';

    const l = await call('GET', `/projects/${P}/proposals?status=open`);
    const pr = l.body.proposals.find((x: any) => x.id === proposalId);
    expect(pr.diff).toMatchObject({ against: 'current', stale: false, counts: { items: { changed: 1, removed: 1 } } });
    expect(pr.diff.counts.charts).toBeNull();
    expect(pr.diff.tracks).toEqual([{ id: teamA, name: 'Signals Lab', ops: 2 }]);
    const removed = pr.diff.ops.find((o: any) => o.status === 'removed');
    expect(removed.rows[0]).toMatchObject({ kind: 'remove', from: 'Acceptance' });
    expect(removed.takes_with).toEqual([]);
  });

  it('once applied it is read as it was made: read only, against the base, the removed item still shown', async () => {
    const ap = await call('POST', `/proposals/${proposalId}/apply`, { note: 'agreed' });
    expect(ap.status).toBe(200);
    const l = await call('GET', `/projects/${P}/proposals?status=applied`);
    const pr = l.body.proposals.find((x: any) => x.id === proposalId);
    expect(pr.diff).toMatchObject({ against: 'base', stale: false });
    const fr = pr.diff.ops.find((o: any) => o.key === 'FR-FP-01');
    expect(fr.rows.find((r: any) => r.field === 'body')).toMatchObject({ from: 'The reader checks every reference before the submission goes out.' });
    const removed = pr.diff.ops.find((o: any) => o.status === 'removed');
    expect(removed.rows[0]).toMatchObject({ from: 'Acceptance' });
  });
});

describe('what a removed item takes with it, after it is applied', () => {
  it('a removed requirement still lists the criterion under it, even when the same proposal removed that criterion too', async () => {
    const own = app.blueprint.project(P)!;
    app.blueprint.write(P, { version: own.version, ops: [
      { op: 'upsert', kind: 'fr', key: 'FR-FP-02', parent_key: 'FP', title: 'Second requirement' },
      { op: 'upsert', kind: 'ac', key: 'FR-FP-02/AC1', parent_key: 'FR-FP-02', title: 'Second criterion', team_id: teamA, fields: { then: 'Within tolerance' } },
    ] }, { kind: 'operator', id: null });
    const s = app.blueprint.submit(P, { version: app.blueprint.project(P)!.version, team_id: teamA, ops: [
      { op: 'remove', key: 'FR-FP-02/AC1', reason: 'Moves to the next release' },
      { op: 'remove', key: 'FR-FP-02', reason: 'Dropped with its criterion' },
    ] }, coordA);
    expect(s.status).toBe('proposed');
    const id = s.status === 'proposed' ? s.proposal.id : '';
    const open = (await call('GET', `/projects/${P}/proposals?status=open`)).body.proposals.find((x: any) => x.id === id);
    expect(open.diff.ops.find((o: any) => o.key === 'FR-FP-02').takes_with.map((t: any) => t.key)).toEqual(['FR-FP-02/AC1']);
    expect((await call('POST', `/proposals/${id}/apply`, { note: 'agreed' })).status).toBe(200);
    const applied = (await call('GET', `/projects/${P}/proposals?status=applied`)).body.proposals.find((x: any) => x.id === id);
    expect(applied.diff.against).toBe('base');
    const parent = applied.diff.ops.find((o: any) => o.key === 'FR-FP-02');
    expect(parent.takes_with.map((t: any) => t.key)).toEqual(['FR-FP-02/AC1']);
    expect(parent.rows.find((r: any) => r.field === 'title')).toMatchObject({ from: 'Second requirement' });
  });
});
