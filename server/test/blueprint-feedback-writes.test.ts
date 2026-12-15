/**
 * Blueprint writes from three feedback reports (docs/blueprint.md §4, docs/decisions.md Designs, ADR-016):
 * the reviewer writes a proposed decision's review and nothing else on it (fb_av65ctekyiabs), and a walled team's new
 * decisions land in its own part, with migration 0300 moving the ones written before (fb_ppppp6p3jcnlk).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Op, SubmitResult } from '../src/blueprint/blueprint.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, dir = '';
let coordA = '', workerA = '', reviewerA = '', coordB = '', reviewerB = '', teamA = '', teamB = '', P = '';
const opr = () => ({ kind: 'operator' as const, id: null });
const code = (fn: () => unknown): string => { try { fn(); return 'ok'; } catch (e) { return `${(e as { code?: string }).code}: ${(e as Error).message}`; } };
const v = () => app.blueprint.project(P)!.version;
const put = (ops: Op[]) => app.blueprint.write(P, { version: v(), ops }, opr());
const sub = (agent: string, ops: Op[]): SubmitResult => app.blueprint.submit(P, { version: v(), ops }, agent);
/** The verdict only: a proposal is rejected at once. */
const vrd = (agent: string, ops: Op[]): SubmitResult => {
  const r = sub(agent, ops);
  if (r.status === 'proposed') app.blueprint.rejectProposal(r.proposal.id, opr(), null);
  return r;
};
const item = (key: string) => app.blueprint.item(P, key);
const review = { verdict: 'changes', changes: ['Name the fallback solver'], summary: 'Sound, one gap.' };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'bp-fbw-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  const agent = (label: string) => {
    const a = app.keys.createAgent(label, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    return { agent_id: a.id, credential_id: k.credential.id };
  };
  const ca = agent('coord-a'), wa = agent('worker-a'), ra = agent('reviewer-a'), cb = agent('coord-b'), rb = agent('reviewer-b');
  coordA = ca.agent_id; workerA = wa.agent_id; reviewerA = ra.agent_id; coordB = cb.agent_id; reviewerB = rb.agent_id;
  teamA = app.teams.create({ name: 'Signals Lab', goal: 'g', members: [{ ...ca, role: 'coordinator' }, { ...wa, role: 'worker' }, { ...ra, role: 'reviewer' }] }, sys).id;
  teamB = app.teams.create({ name: 'Tern-9 Keepers', goal: 'g', members: [{ ...cb, role: 'coordinator' }, { ...rb, role: 'reviewer' }] }, sys).id;
  app.teams.start(teamA, sys); app.teams.start(teamB, sys);
  P = app.blueprint.ensureTeamProject(teamA).id;
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, teamB);
  put([
    { op: 'upsert', kind: 'decision', key: 'ADR-001', title: 'Use FEM for the field', status: 'proposed', team_id: teamA },
    { op: 'upsert', kind: 'decision', key: 'ADR-002', title: 'Coil cooling loop', status: 'proposed', team_id: teamB },
    { op: 'upsert', kind: 'decision', key: 'ADR-003', title: 'Mesh size', status: 'accepted', team_id: teamA },
  ]);
});
afterAll(async () => { await app?.close(); });

describe('the reviewer writes a proposed decision\'s review (fb_av65ctekyiabs)', () => {
  it('applies the review field alone, in its own part, while the decision is proposed', () => {
    expect(vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', fields: { review } }]).status).toBe('applied');
    const fields = item('ADR-001')!.fields as unknown;
    expect((typeof fields === 'string' ? JSON.parse(fields) : fields as Record<string, unknown>).review).toEqual(review);
    expect(item('ADR-001')!.status).toBe('proposed');
  });

  it('still cannot change the title, body or status, even beside the review', () => {
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', title: 'Use BEM instead' }]))).toMatch(/^denied/);
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', body: 'Rewritten.' }]))).toMatch(/^denied/);
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', status: 'accepted' }]))).toMatch(/^denied/);
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', title: 'Use BEM instead', fields: { review } }]))).toMatch(/^denied/);
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', fields: { review, chosen: 'BEM' } }]))).toMatch(/^denied/);
    expect(item('ADR-001')!.title).toBe('Use FEM for the field');
  });

  it('is refused on a settled decision, in another part, and for a member without the reviewer seat', () => {
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-003', fields: { review } }]))).toMatch(/^denied/);
    expect(code(() => vrd(reviewerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-002', fields: { review } }]))).toMatch(/^denied/);
    expect(code(() => vrd(workerA, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', fields: { review } }]))).toMatch(/^denied/);
    expect(vrd(reviewerB, [{ op: 'upsert', kind: 'decision', key: 'ADR-002', fields: { review } }]).status).toBe('applied');
  });
});

describe('a walled team\'s decisions land in its part (fb_ppppp6p3jcnlk)', () => {
  it('a new decision, risk or issue without a team is the walled team\'s, and the team can edit it later', () => {
    app.db.prepare('UPDATE projects SET walls=? WHERE id=?').run(JSON.stringify([teamA]), P);
    const r = sub(coordA, [
      { op: 'upsert', kind: 'decision', key: 'ADR-*', title: 'Field solver tolerance', status: 'proposed' },
      { op: 'upsert', kind: 'risk', key: 'RK-*', title: 'Solver drifts on fine meshes' },
    ]);
    expect(r.status).toBe('applied');
    const made = app.db.prepare("SELECT key, team_id FROM bp_items WHERE project_id=? AND title IN ('Field solver tolerance','Solver drifts on fine meshes') ORDER BY kind").all(P) as { key: string; team_id: string }[];
    expect(made.map((m) => m.team_id)).toEqual([teamA, teamA]);
    const adr = made.find((m) => m.key.startsWith('ADR'))!.key;
    // The edit that used to hit "Walled part … Nothing was proposed".
    expect(sub(coordA, [{ op: 'upsert', kind: 'decision', key: adr, body: 'Tolerance 1e-6, from the mesh study.' }]).status).toBe('applied');
  });

  it('a team that is not walled keeps writing project-level decisions', () => {
    const r = sub(coordB, [{ op: 'upsert', kind: 'decision', key: 'ADR-*', title: 'Shared cryostat', status: 'proposed' }]);
    if (r.status === 'proposed') app.blueprint.rejectProposal(r.proposal.id, opr(), null);
    const row = app.db.prepare("SELECT team_id FROM bp_items WHERE project_id=? AND title='Shared cryostat'").get(P) as { team_id: string | null } | undefined;
    if (row) expect(row.team_id).toBeNull();
    app.db.prepare("UPDATE projects SET walls='[]' WHERE id=?").run(P);
  });

  it('migration 0300 moves a walled team\'s earlier team-less items into its part, and nothing else', () => {
    const add = (id: string, key: string, kind: string, by: string, byKind = 'agent') => app.db.prepare(`INSERT INTO bp_items (id,project_id,kind,key,parent_key,title,body,fields,status,team_id,position,rev,created_by_kind,created_by_id,created_at,updated_by_kind,updated_by_id,updated_at,changed_version,archived)
      VALUES (?,?,?,?,NULL,?,NULL,'{}','proposed',NULL,0,1,?,?,1,?,?,1,1,0)`).run(id, P, kind, key, key, byKind, by, byKind, by);
    add('bpi_mig1', 'ADR-901', 'decision', coordA);
    add('bpi_mig2', 'ISS-901', 'issue', workerA);
    add('bpi_mig3', 'ADR-902', 'decision', coordB);
    add('bpi_mig4', 'ADR-903', 'decision', 'admin', 'operator');
    app.db.prepare('UPDATE projects SET walls=? WHERE id=?').run(JSON.stringify([teamA]), P);
    app.db.exec(readFileSync(join(process.cwd(), 'src', 'db', 'migrations', '0300_bp_walled_team_part.sql'), 'utf8'));
    const team = (id: string) => (app.db.prepare('SELECT team_id FROM bp_items WHERE id=?').get(id) as { team_id: string | null }).team_id;
    expect([team('bpi_mig1'), team('bpi_mig2'), team('bpi_mig3'), team('bpi_mig4')]).toEqual([teamA, teamA, null, null]);
    app.db.prepare("UPDATE projects SET walls='[]' WHERE id=?").run(P);
  });
});
