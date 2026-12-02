/** A team's view of the Blueprint (docs/blueprint.md §9): `shared=1` beside `team=` lists the team's items and the project-level ones, marked. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, dir = '', adminId = '', base = '', cookie = '', csrf = '';
const opr = () => ({ kind: 'operator' as const, id: adminId });
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch { /* the export is Markdown */ }
  return { status: r.status, body: json, text };
};
const get = async (path: string) => { const r = await api('GET', path); expect(r.status, `${path}: ${r.text}`).toBe(200); return r.body; };
let seq = 0;
/** A started team of one coordinator; with `project`, it joins that project. */
const mkTeam = (project?: string) => {
  const label = `coord-${++seq}`, a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const id = app.teams.create({ name: `Team ${seq}`, goal: 'g', members: [{ agent_id: a.id, role: 'coordinator', credential_id: k.credential.id }] }, sys).id;
  app.teams.start(id, sys);
  if (!project) return { id, project: app.blueprint.ensureTeamProject(id).id };
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project, id);
  return { id, project };
};
const put = (P: string, ops: Op[]) => { try { return app.blueprint.write(P, { version: app.blueprint.project(P)!.version, ops }, opr()); } catch (e) { throw new Error(JSON.stringify((e as { details?: unknown }).details ?? String(e))); } };
const keys = (L: { key: string }[]) => L.map((x) => x.key).sort();
const marked = (L: { key: string; project_level?: boolean }[]) => keys(L.filter((x) => x.project_level));

/** Two teams, A and B, and items at project level, in A's part and in B's. */
let P = '', A = '', B = '', R = '', RA = '';
/** One team, and a project with none. */
let SOLO = '', soloTeam = '', EMPTY = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahbptv-'));
  mkdirSync(join(dir, 'vault', 'Meetings'), { recursive: true });
  writeFileSync(join(dir, 'vault', 'Meetings', 'Kickoff.md'), '# Kickoff\n');
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;

  ({ id: A, project: P } = mkTeam());
  B = mkTeam(P).id;
  const own = (team: string | null, n: string, mod: string): Op[] => [
    { op: 'upsert', kind: 'module', key: mod, title: `Module ${mod}`, team_id: team },
    { op: 'upsert', kind: 'fr', key: `FR-${mod}-01`, parent_key: mod, title: `Requirement of ${mod}`, fields: { source: 'Meetings/Kickoff.md' } },
    { op: 'upsert', kind: 'decision', key: `ADR-00${n}`, title: `Design ${n}`, team_id: team },
    // A team's question sits under its module; one with no module is the project's.
    { op: 'upsert', kind: 'question', key: team ? `Q-${mod}-01` : 'Q-01', parent_key: team ? mod : undefined, title: `Question ${n}`, team_id: team },
  ];
  put(P, [...own(null, '1', 'PLT'), ...own(A, '2', 'AAA'), ...own(B, '3', 'BBB')]);

  const research = mkTeam();
  R = research.project; RA = research.id;
  mkTeam(R);
  expect((await api('PATCH', `/projects/${R}`, { kind: 'research' })).status).toBe(200);
  put(R, [{ op: 'upsert', kind: 'line', key: 'L1', title: 'Field shape', fields: { mode: 'validate' } },
    { op: 'upsert', kind: 'hypothesis', key: 'H-L1-01', parent_key: 'L1', title: 'Axisymmetric' },
    { op: 'upsert', kind: 'line', key: 'L2', title: 'Coils', fields: { mode: 'validate' }, team_id: RA },
    { op: 'upsert', kind: 'hypothesis', key: 'H-L2-01', parent_key: 'L2', title: 'The coils hold' },
    { op: 'upsert', kind: 'paper', key: 'PAP-1', title: 'A field model', status: 'planned' },
    { op: 'upsert', kind: 'claim', key: 'PAP-1/C1', parent_key: 'PAP-1', title: 'The model holds' }]);

  const solo = mkTeam();
  SOLO = solo.project; soloTeam = solo.id;
  put(SOLO, [{ op: 'upsert', kind: 'module', key: 'ONE', title: 'Only module' }, { op: 'upsert', kind: 'fr', key: 'FR-ONE-01', parent_key: 'ONE', title: 'The only requirement' }]);

  const made = await api('POST', '/projects', { name: 'Nobody yet', key: 'NOB', kind: 'implementation' });
  expect(made.status, made.text).toBe(200);
  EMPTY = made.body.project.id;
  put(EMPTY, [{ op: 'upsert', kind: 'module', key: 'LATER', title: 'Later' }, { op: 'upsert', kind: 'fr', key: 'FR-LATER-01', parent_key: 'LATER', title: 'Waits for a team' }]);
});
afterAll(async () => { await app?.close(); });

describe('two teams', () => {
  it('a section lists the team and the project level, the latter marked; without shared=1 the part alone', async () => {
    const mine = await get(`/projects/${P}/blueprint?section=2&team=${A}&shared=1`);
    expect(keys(mine.items)).toEqual(['AAA', 'FR-AAA-01', 'FR-PLT-01', 'PLT', 'Q-01', 'Q-AAA-01']);
    expect(marked(mine.items)).toEqual(['FR-PLT-01', 'PLT', 'Q-01']);
    expect(mine.browse.counts.all).toBe(mine.items.length); // the list's count is the rows'
    const part = await get(`/projects/${P}/blueprint?section=2&team=${A}`);
    expect(keys(part.items)).toEqual(['AAA', 'FR-AAA-01', 'Q-AAA-01']);
    expect(marked(part.items)).toEqual([]);
    const level = await get(`/projects/${P}/blueprint?section=2&team=project&shared=1`);
    expect(keys(level.items)).toEqual(['FR-PLT-01', 'PLT', 'Q-01']);
    expect(marked(level.items)).toEqual([]);
  });

  it('the paged list answers the same rows and says it took shared', async () => {
    const r = await get(`/projects/${P}/browse?section=2&team=${A}&shared=1`);
    expect(r.items.map((x: any) => x.key)).not.toContain('FR-BBB-01');
    expect(marked(r.items)).toContain('FR-PLT-01');
    expect(marked(r.items)).not.toContain('FR-AAA-01');
    expect(r.filters.shared).toBe(true);
    const part = await get(`/projects/${P}/browse?section=2&team=${A}`);
    expect(part.items.map((x: any) => x.key)).not.toContain('FR-PLT-01');
    expect(part.filters.shared).toBeUndefined();
  });

  it('the summary counts what the lists show, once, and marks the coverage rows', async () => {
    const s = await get(`/projects/${P}/summary?team=${A}&shared=1`);
    expect(s.by_kind).toMatchObject({ fr: 2, question: 2, decision: 2 });
    expect(s.shared_by_kind).toBeNull();
    const gaps = s.plain.coverage.no_ac.items;
    expect(keys(gaps)).toEqual(['FR-AAA-01', 'FR-PLT-01']);
    expect(marked(gaps)).toEqual(['FR-PLT-01']);
    const part = await get(`/projects/${P}/summary?team=${A}`);
    expect(part.by_kind).toMatchObject({ fr: 1, question: 1, decision: 1 });
    expect(part.shared_by_kind).toMatchObject({ fr: 1, question: 1, decision: 1 });
  });

  it('counts how many of a section are the team\'s own, whatever the filters', async () => {
    const own = async (q: string) => (await get(`/projects/${P}/browse?${q}`)).counts.own;
    expect(await own(`section=2&team=${A}&shared=1`)).toBe(3);
    expect(await own(`section=2&team=${A}&shared=1&q=nothing-like-this`)).toBe(3);
    expect(await own(`section=4&team=${A}&shared=1`)).toBe(0);
    expect(await own(`section=2&team=${A}`)).toBeUndefined();
    expect((await get(`/projects/${P}/blueprint?section=4&team=${A}&shared=1`)).browse.counts.own).toBe(0);
  });

  it('questions, meetings and designs hold the same two scopes', async () => {
    const q = await get(`/projects/${P}/questions?team=${A}&shared=1`);
    expect(keys(q.items)).toEqual(['Q-01', 'Q-AAA-01']);
    expect(marked(q.items)).toEqual(['Q-01']);
    const m = await get(`/projects/${P}/meetings?team=${A}&shared=1`);
    expect(keys(m.notes[0].items)).toEqual(['FR-AAA-01', 'FR-PLT-01']);
    expect(marked(m.notes[0].items)).toEqual(['FR-PLT-01']);
    const d = await get(`/projects/${P}/designs?team=${A}&shared=1`);
    expect(keys(d.designs)).toEqual(['ADR-001', 'ADR-002']);
    expect(marked(d.designs)).toEqual(['ADR-001']);
    expect(keys((await get(`/projects/${P}/designs?team=${A}`)).designs)).toEqual(['ADR-002']);
    expect(keys((await get(`/projects/${P}/designs?team=project`)).designs)).toEqual(['ADR-001']);
    expect(keys((await get(`/projects/${P}/designs`)).designs)).toEqual(['ADR-001', 'ADR-002', 'ADR-003']);
    expect((await api('GET', `/projects/${P}/designs?bogus=1`)).status).toBe(400);
    for (const other of [soloTeam, 'team_gone']) {
      const r = await api('GET', `/projects/${P}/designs?team=${other}&shared=1`);
      expect(r.status, r.text).toBe(400);
      expect(r.text).toContain('is not part of project');
    }
  });

  it('the research workspace marks the project-level papers', async () => {
    const r = await get(`/projects/${R}/research?team=${RA}&shared=1`);
    expect(marked(r.papers)).toEqual(['PAP-1']);
    expect(keys(r.hypotheses)).toEqual(['H-L1-01', 'H-L2-01']);
    expect(marked(r.hypotheses)).toEqual(['H-L1-01']);
    const part = await get(`/projects/${R}/research?team=${RA}`);
    expect(part.papers).toEqual([]);
    expect(keys(part.hypotheses)).toEqual(['H-L2-01']);
  });

  it('Blueprint Review adds the project-level rows to the team, and acting takes the same filter', async () => {
    const ids = async (query: string) => (await get(`/needs-you?project=${R}&review=1&team=${RA}${query}`)).awareness.items.map((x: any) => x.record);
    expect(await ids('&shared=1')).toContain(`claim:${R}:PAP-1/C1`);
    expect(await ids('')).not.toContain(`claim:${R}:PAP-1/C1`);
    const act = await api('POST', '/needs-you/act', { id: 'proposal:none', version: 'open', action: 'apply', filter: { project: R, team: RA, review: true, shared: true } });
    expect(act.status, act.text).toBe(409);
  });

  // Last in this block: it decides two designs.
  it('counts the open designs for the Delivery card\'s Design button as the Design page\'s Open filter does', async () => {
    const open = (L: { status: string; archived: boolean }[]) => L.filter((x) => x.status === 'proposed' && !x.archived).length;
    const check = async (q: string) => {
      const n = (await get(`/projects/${P}/summary${q}`)).open_designs;
      expect(n, q).toBe(open((await get(`/projects/${P}/designs${q}`)).designs));
      return n;
    };
    expect(await check(`?team=${A}&shared=1`)).toBe(2);
    expect(await check(`?team=${A}`)).toBe(1);
    expect(await check('')).toBe(3);
    // A decided design leaves the count; the Accepted and Rejected filters list it instead.
    put(P, [{ op: 'upsert', kind: 'decision', key: 'ADR-002', title: 'Design 2', status: 'accepted' }, { op: 'upsert', kind: 'decision', key: 'ADR-003', title: 'Design 3', status: 'rejected' }]);
    expect(await check(`?team=${A}&shared=1`)).toBe(1);
    expect(await check(`?team=${A}`)).toBe(0);
    expect(await check('')).toBe(1);
  });
});

describe('one team', () => {
  it('reads the whole project, with nothing marked', async () => {
    const s = await get(`/projects/${SOLO}/summary?team=${soloTeam}&shared=1`);
    expect(s.scope).toBe('project');
    expect(s.by_kind).toMatchObject({ module: 1, fr: 1 });
    expect(marked(s.plain.coverage.no_ac.items)).toEqual([]);
    const all = await get(`/projects/${SOLO}/blueprint?section=2`);
    expect(keys(all.items)).toEqual(['FR-ONE-01', 'ONE']);
    expect(marked(all.items)).toEqual([]);
  });
});

describe('no team', () => {
  it('its items are read as an index and exported', async () => {
    const r = await get(`/projects/${EMPTY}/blueprint?detail=index`);
    expect(keys(r.items)).toEqual(['FR-LATER-01', 'LATER']);
    expect(r.total).toBe(2);
    const x = await api('GET', `/projects/${EMPTY}/export.md`);
    expect(x.status).toBe(200);
    expect(x.text).toContain('FR-LATER-01');
  });
});
