/** A project's lead team keeps writing the shared items when more teams join (FR-PLAN-12, docs/blueprint.md §3). */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, dir = '', adminId = '', base = '', cookie = '', csrf = '';
const opr = () => ({ kind: 'operator' as const, id: adminId });
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
let seq = 0;
const agent = () => {
  const label = `coord-${++seq}`;
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  return { id: a.id, cred: k.credential.id, secret: k.secret };
};
const newTeam = (name: string) => {
  const c = agent();
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }] }, sys).id;
  app.teams.start(id, sys);
  return { id, c: c.id, secret: c.secret, policy: app.keys.credential(c.cred)!.policy_id };
};
const v = (P: string) => app.blueprint.project(P)!.version;
const put = (P: string, ops: Op[]) => app.blueprint.write(P, { version: v(P), ops }, opr());
const send = (P: string, who: string, ops: Op[]) => app.blueprint.submit(P, { version: v(P), ops }, who);
const decision = (key: string, team_id?: string): Op => ({ op: 'upsert', kind: 'decision', key, title: `Decision ${key}`, ...(team_id ? { team_id } : {}) });
const release = (key: string): Op => ({ op: 'upsert', kind: 'release', key, title: `Release ${key}`, body: 'What changed.' });
const audits = (P: string) => (app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.lead_team' AND target_id=? ORDER BY rowid").all(P) as { details: string }[]).map((r) => JSON.parse(r.details));
const part = (teamId: string) => app.db.prepare("SELECT key FROM bp_items WHERE team_id=? AND kind IN ('module','line') AND deleted_at IS NULL").all(teamId) as { key: string }[];

/** A project whose first team works at project level and whose second team has its own part, the Release notes rule on for both. */
const two = async (name: string) => {
  const first = newTeam(name);
  const P = app.blueprint.ensureTeamProject(first.id).id;
  put(P, [{ op: 'upsert', kind: 'module', key: 'COR', title: 'Core' }]);
  const second = newTeam(`${name} Two`);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, second.id);
  app.blueprint.openTeamPart(second.id, opr());
  for (const t of [first, second]) {
    const r = await api('PUT', `/projects/${P}/rules`, { team_id: t.id, rule: 'release_notes', state: 'on' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
  return { P, first, second };
};
const lead = async (P: string, teamId: string | null) => api('PATCH', `/projects/${P}`, { lead_team_id: teamId });
/** An MCP session of one coordinator. */
const mcp = async (team: { secret: string; policy: string }) => {
  app.keys.setRules(team.policy, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  const pc = (await api('POST', '/pcs', { name: `pc-${++seq}` })).body.pc.id as string;
  const appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 5 }, sys).secret;
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: team.secret } })) as any).structuredContent.session_token;
  return async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as any;
};
const sorted = (l: { key: string }[]) => l.map((i) => i.key).sort();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahbplead-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;
});
afterAll(async () => { await app?.close(); });

describe('rights beside a lead team', () => {
  it("the lead team's decision and release note apply at once; another team's become proposals", async () => {
    const { P, first, second } = await two('Harbour');
    expect((await lead(P, first.id)).status).toBe(200);
    expect(send(P, first.c, [decision('ADR-001')]).status).toBe('applied');
    expect(send(P, first.c, [release('REL-1')]).status).toBe('applied');
    const d = send(P, second.c, [decision('ADR-002')]);
    expect(d.status, JSON.stringify(d)).toBe('proposed');
    if (d.status === 'proposed') expect(d.why.join(' ')).toMatch(/the shared decisions are the lead team's/);
    expect(send(P, second.c, [release('REL-2')]).status).toBe('proposed');
    expect(app.blueprint.item(P, 'ADR-002')).toBeUndefined();
  });

  it('another team writes its own part, and neither rewrites nor re-links a shared decision directly', async () => {
    const { P, first, second } = await two('Quarry');
    await lead(P, first.id);
    const track = part(second.id)[0]!.key;
    expect(send(P, second.c, [decision('ADR-001', second.id)]).status).toBe('applied');
    expect(send(P, second.c, [{ op: 'upsert', kind: 'fr', key: `FR-${track}-01`, parent_key: track, title: 'Its own requirement' }]).status).toBe('applied');
    expect(send(P, first.c, [decision('ADR-002')]).status).toBe('applied');
    expect(send(P, second.c, [{ op: 'upsert', kind: 'decision', key: 'ADR-002', title: 'Rewritten' }]).status).toBe('proposed');
    expect(send(P, second.c, [{ op: 'link', from: 'ADR-002', to: `FR-${track}-01`, rel: 'governs' }]).status).toBe('proposed');
    expect(send(P, second.c, [{ op: 'link', from: 'ADR-001', to: `FR-${track}-01`, rel: 'governs' }]).status).toBe('applied');
    // Giving its own decision to the project level is a proposal too.
    expect(send(P, second.c, [{ op: 'upsert', kind: 'decision', key: 'ADR-001', team_id: null }]).status).toBe('proposed');
  });

  it("the lead team has an only team's rights over the project level, and no more", async () => {
    const { P, first, second } = await two('Orchard');
    await lead(P, first.id);
    const fr: Op = { op: 'upsert', kind: 'fr', key: 'FR-COR-01', parent_key: 'COR', title: 'A shared requirement' };
    expect(send(P, first.c, [fr]).status).toBe('applied');
    expect(app.blueprint.setupContent(first.id)).toBe(1);
    // Terms, the summary and agreeing stay proposals, as for an only team.
    expect(send(P, first.c, [{ op: 'upsert', kind: 'term', key: 'G-core', title: 'Core', body: 'The shared part.' }]).status).toBe('proposed');
    expect(send(P, first.c, [{ op: 'upsert', kind: 'fr', key: 'FR-COR-01', status: 'agreed' }]).status).toBe('proposed');
    // The other team's part is not the lead team's.
    const track = part(second.id)[0]!.key;
    const other = send(P, first.c, [{ op: 'upsert', kind: 'fr', key: `FR-${track}-01`, parent_key: track, title: 'Not its own' }]);
    expect(other.status).toBe('proposed');
    expect(send(P, second.c, [{ op: 'upsert', kind: 'fr', key: 'FR-COR-02', parent_key: 'COR', title: 'From outside' }]).status).toBe('proposed');
  });

  it('without a lead team nothing changes: any coordinator adds a proposed decision, shared items are proposals', async () => {
    const { P, first, second } = await two('Meadow');
    expect(send(P, second.c, [decision('ADR-001')]).status).toBe('applied');
    expect(send(P, first.c, [release('REL-1')]).status).toBe('proposed');
    expect(send(P, first.c, [{ op: 'upsert', kind: 'fr', key: 'FR-COR-01', parent_key: 'COR', title: 'A shared requirement' }]).status).toBe('proposed');
    expect(app.blueprint.setupContent(first.id)).toBe(0);
    // Naming one and clearing it again leaves the rules as they were.
    await lead(P, first.id);
    expect((await lead(P, null)).status).toBe(200);
    expect(send(P, second.c, [decision('ADR-002')]).status).toBe('applied');
  });

  it('a team joining a project that has a lead team gets its own part', async () => {
    const { P, first } = await two('Foundry');
    await lead(P, first.id);
    const third = newTeam('Foundry Three');
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, third.id);
    expect(app.blueprint.openTeamPart(third.id, opr())).toMatch(/^[A-Z]{2,6}$/);
    expect(app.blueprint.openTeamPart(first.id, opr())).toBeNull();
  });
});

describe.runIf(HAS_ACCOUNT_PROVIDER)('a Decider beside a lead team', () => {
  /** A person who decides for one team, signed in. */
  const decider = async (P: string, username: string, teamId: string) => {
    const c = await api('POST', '/users', { username, display_name: username, role: 'member' });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const pw = 'lead team test password 1234';
    const first = await adminLogin(base, username, c.body.password);
    const as = async (s: { cookie: string; csrf: string }, path: string, body: unknown) => {
      const r = await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: s.cookie, 'x-csrf-token': s.csrf }, body: JSON.stringify(body) });
      return { status: r.status, body: (await r.json()) as any };
    };
    expect((await as(first, '/me/password', { current: c.body.password, new: pw })).status).toBe(200);
    const g = await api('PUT', `/users/${c.body.user.id}/grants`, { grants: [{ project_id: P, collab: 'teammate', collab_role: 'decider', contribute: { teams: [teamId] }, may_export: true }] });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    const session = await adminLogin(base, username, pw);
    return {
      write: (ops: Op[]) => as(session, `/projects/${P}/member-ops`, { version: v(P), ops }),
      apply: (id: string) => as(session, `/proposals/${id}/apply`, {}),
    };
  };
  const owner = (P: string, key: string) => app.blueprint.item(P, key)!.team_id ?? null;

  it("moves a decision of their part to the shared level or the lead team's part only by proposal", async () => {
    const { P, first, second } = await two('Trellis');
    await lead(P, first.id);
    const { write, apply } = await decider(P, 'trellis-second', second.id);
    const made = await write([decision('ADR-001', second.id)]);
    expect([made.status, made.body.status], JSON.stringify(made.body)).toEqual([200, 'applied']);
    for (const team_id of [null, first.id]) {
      const r = await write([{ op: 'upsert', kind: 'decision', key: 'ADR-001', team_id }]);
      expect([r.status, r.body.status], JSON.stringify(r.body)).toEqual([200, 'proposed']);
      expect(r.body.why.join(' ')).toMatch(/the shared decisions are the lead team's/);
      expect(owner(P, 'ADR-001')).toBe(second.id);
    }
    // Created in the part and moved out in one write: the move still waits.
    const both = await write([decision('ADR-002', second.id), { op: 'upsert', kind: 'decision', key: 'ADR-002', team_id: null }]);
    expect([both.status, both.body.status], JSON.stringify(both.body)).toEqual([200, 'mixed']);
    expect(owner(P, 'ADR-002')).toBe(second.id);
    // Each of those waits for the administrator: their own team's Decider cannot apply it.
    const open = app.blueprint.proposals(P, { status: 'open' });
    expect(open).toHaveLength(3);
    for (const pr of open) expect((await apply(pr.id)).status).toBe(404);
    expect(owner(P, 'ADR-001')).toBe(second.id);
  });

  it('accepts or agrees an item of their part at once only while it stays there', async () => {
    const { P, first, second } = await two('Gazebo');
    await lead(P, first.id);
    const { write } = await decider(P, 'gazebo-second', second.id);
    const track = part(second.id)[0]!.key, fr = `FR-${track}-01`;
    await write([decision('ADR-001', second.id), decision('ADR-002', second.id), { op: 'upsert', kind: 'fr', key: fr, parent_key: track, title: 'Its own requirement' }]);
    const status = (key: string) => app.blueprint.item(P, key)!.status;
    for (const team_id of [null, first.id]) {
      const r = await write([{ op: 'upsert', kind: 'decision', key: 'ADR-001', status: 'accepted', team_id }]);
      expect([r.status, r.body.status], JSON.stringify(r.body)).toEqual([200, 'proposed']);
    }
    const agreed = await write([{ op: 'upsert', kind: 'fr', key: fr, status: 'agreed', parent_key: 'COR' }]);
    expect([agreed.status, agreed.body.status], JSON.stringify(agreed.body)).toEqual([200, 'proposed']);
    expect([status('ADR-001'), owner(P, 'ADR-001'), status(fr), owner(P, fr)]).toEqual(['proposed', second.id, 'draft', second.id]);
    // Without leaving the part, both are the Decider's to do, also when the write names the team it is already in.
    expect((await write([{ op: 'upsert', kind: 'decision', key: 'ADR-002', status: 'accepted', team_id: second.id }])).body.status).toBe('applied');
    expect((await write([{ op: 'upsert', kind: 'fr', key: fr, status: 'agreed', parent_key: track }])).body.status).toBe('applied');
    expect([status('ADR-002'), owner(P, 'ADR-002'), status(fr), owner(P, fr)]).toEqual(['accepted', second.id, 'agreed', second.id]);
  });

  it("leaves the lead team's Decider, and a project with no lead team, as before", async () => {
    const led = await two('Pergola');
    await lead(led.P, led.first.id);
    const { write: writeLead } = await decider(led.P, 'pergola-first', led.first.id);
    expect((await writeLead([decision('ADR-001', led.first.id)])).body.status).toBe('applied');
    const moved = await writeLead([{ op: 'upsert', kind: 'decision', key: 'ADR-001', team_id: null }]);
    expect([moved.status, moved.body.status], JSON.stringify(moved.body)).toEqual([200, 'applied']);
    const free = await two('Arbour');
    const { write } = await decider(free.P, 'arbour-second', free.second.id);
    expect((await write([decision('ADR-001', free.second.id)])).body.status).toBe('applied');
    expect((await write([{ op: 'upsert', kind: 'decision', key: 'ADR-001', team_id: null }])).body.status).toBe('applied');
  });
});

describe("what the lead team's views count", () => {
  it("count the project-level items it writes; the other teams' count their own part only", async () => {
    const { P, first, second } = await two('Atrium');
    const third = newTeam('Atrium Three');
    app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, third.id);
    app.blueprint.openTeamPart(third.id, opr());
    app.blueprint.openTeamPart(first.id, opr(), { moreTeams: true });
    await lead(P, first.id);
    const [a, b, c] = [first, second, third].map((t) => part(t.id)[0]!.key) as [string, string, string];
    const own = (track: string): Op => ({ op: 'upsert', kind: 'fr', key: `FR-${track}-01`, parent_key: track, title: `Requirement of ${track}` });
    put(P, [own(a), own(b), own(c),
      { op: 'upsert', kind: 'fr', key: 'FR-COR-01', parent_key: 'COR', title: 'Agreed and shared', status: 'agreed' },
      { op: 'upsert', kind: 'ac', key: 'FR-COR-01/AC1', parent_key: 'FR-COR-01', title: 'It works', status: 'passing', fields: { given: 'a hub', when: 'used', then: 'it works' } },
      { op: 'upsert', kind: 'fr', key: 'FR-COR-02', parent_key: 'COR', title: 'Draft and shared' },
      { op: 'upsert', kind: 'milestone', key: 'M1', title: 'Shared milestone' },
      { op: 'upsert', kind: 'decision', key: 'ADR-001', title: 'Shared decision', status: 'accepted' },
      { op: 'upsert', kind: 'question', key: 'Q-COR-01', parent_key: 'COR', title: 'A shared question?' },
    ] as Op[]);
    app.db.prepare("UPDATE bp_items SET created_at=? WHERE project_id=? AND key='Q-COR-01'").run(Date.now() - 15 * 86_400_000, P);

    const plan = (id: string) => { const x = app.teams.plan(id); return [sorted(x.requirements), sorted(x.milestones)]; };
    expect(plan(first.id)).toEqual([[`FR-${a}-01`, 'FR-COR-01', 'FR-COR-02'].sort(), ['M1']]);
    expect(plan(second.id)).toEqual([[`FR-${b}-01`], []]);
    expect(plan(third.id)).toEqual([[`FR-${c}-01`], []]);
    // The team page reads the same plan.
    expect(sorted((await api('GET', `/teams/${first.id}`)).body.team.plan.milestones)).toEqual(['M1']);

    const gaps = async (team: typeof first) => {
      const call = await mcp(team);
      const r = await call('bp_read', { team_id: team.id, plain: 'coverage' });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      const g = r.structuredContent.coverage as Record<string, { items: { key: string }[] }>;
      return { call, text: r.content[0].text as string, keys: Object.fromEntries(Object.entries(g).map(([k, l]) => [k, sorted(l.items)])) };
    };
    const led = await gaps(first);
    expect(led.keys).toEqual({ no_ac: [`FR-${a}-01`, 'FR-COR-02'].sort(), no_milestone: ['FR-COR-01'], no_task: ['FR-COR-01'], passing_no_evidence: ['FR-COR-01/AC1'], decisions_govern_nothing: ['ADR-001'], old_questions: ['Q-COR-01'] });
    expect(led.text).toContain('coverage of your part and the project level');
    for (const [team, track] of [[second, b], [third, c]] as const) {
      const other = await gaps(team);
      expect(other.keys).toEqual({ no_ac: [`FR-${track}-01`], no_milestone: [], no_task: [], passing_no_evidence: [], decisions_govern_nothing: [], old_questions: [] });
      expect(other.text).toContain('coverage of your part (');
    }
    // The status report's counts read the same coverage.
    const report = await led.call('bp_report', { team_id: first.id, health: 'on_track', done: ['Shared items kept'] });
    expect(report.isError, JSON.stringify(report.content)).toBeFalsy();
    expect(report.structuredContent.facts.coverage).toEqual({ no_ac: 2, no_milestone: 1, no_task: 1, passing_no_evidence: 1, decisions_govern_nothing: 1, old_questions: 1 });

    // With the setting cleared, the first team counts its own part like the others.
    await lead(P, null);
    expect(plan(first.id)).toEqual([[`FR-${a}-01`], []]);
    expect(app.blueprint.coverageOf(P, first.id, null).no_ac.items.map((i) => i.key)).toEqual([`FR-${a}-01`]);
  });

  it("count the shared questions and blockers in its Questions view, report and summary; the other team's count its own", async () => {
    const { P, first, second } = await two('Viaduct');
    app.blueprint.openTeamPart(first.id, opr(), { moreTeams: true });
    await lead(P, first.id);
    const [a, b] = [first, second].map((t) => part(t.id)[0]!.key) as [string, string];
    // In each part, and at project level, a question that blocks a requirement; an open issue blocks the shared one too.
    const own = (track: string): Op[] => [
      { op: 'upsert', kind: 'fr', key: `FR-${track}-01`, parent_key: track, title: `Requirement of ${track}` },
      { op: 'upsert', kind: 'question', key: `Q-${track}-01`, parent_key: track, title: `A question of ${track}?` },
      { op: 'link', from: `Q-${track}-01`, to: `FR-${track}-01`, rel: 'blocks' },
    ] as Op[];
    put(P, [...own(a), ...own(b), ...own('COR'),
      { op: 'upsert', kind: 'issue', key: 'I1', title: 'A shared blocker', status: 'open' },
      { op: 'link', from: 'I1', to: 'FR-COR-01', rel: 'blocks' },
      { op: 'upsert', kind: 'milestone', key: 'M1', title: 'Shared milestone' },
    ] as Op[]);

    const get = async (path: string) => { const r = await api('GET', `/projects/${P}/${path}`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body; };
    const asked = await get(`questions?team=${first.id}`);
    expect(sorted(asked.items)).toEqual([`Q-${a}-01`, 'Q-COR-01'].sort());
    expect(sorted(asked.blocking)).toEqual(['I1']);
    expect([...asked.items, ...asked.blocking].filter((r: any) => r.project_level).map((r: any) => r.key).sort()).toEqual(['I1', 'Q-COR-01']);
    const others = await get(`questions?team=${second.id}`);
    expect([sorted(others.items), sorted(others.blocking)]).toEqual([[`Q-${b}-01`], []]);

    const led = await get(`summary?team=${first.id}`);
    expect(led.questions).toEqual({ open: 2, blocking: 3 });
    expect(led.next_milestone.key).toBe('M1');
    expect(led.shared_by_kind).toBeNull();
    expect(led.health).toBeNull();
    const other = await get(`summary?team=${second.id}`);
    expect(other.questions).toEqual({ open: 1, blocking: 1 });
    expect(other.next_milestone).toBeNull();
    expect(other.by_kind.issue).toBeUndefined();
    expect(other.shared_by_kind).toMatchObject({ question: 1, issue: 1, milestone: 1 });

    for (const [team, blocking] of [[first, 3], [second, 1]] as const) {
      const call = await mcp(team);
      const report = await call('bp_report', { team_id: team.id, health: 'on_track', done: ['Questions read'] });
      expect(report.isError, JSON.stringify(report.content)).toBeFalsy();
      expect(report.structuredContent.facts.blocking).toBe(blocking);
    }

    // With the setting cleared, the first team's views take its own part only.
    await lead(P, null);
    expect(sorted((await get(`questions?team=${first.id}`)).items)).toEqual([`Q-${a}-01`]);
    expect((await get(`summary?team=${first.id}`)).questions).toEqual({ open: 1, blocking: 1 });
    expect(app.blueprint.questionsOf(P, first.id).items.map((i) => i.key)).toEqual([`Q-${a}-01`]);
  });
});

describe('the setting', () => {
  it('is saved by the admin, listed with the project, audited and told to the coordinators', async () => {
    const { P, first } = await two('Lantern');
    const r = await lead(P, first.id);
    expect(r.body.project.lead_team_id).toBe(first.id);
    const list = (await api('GET', '/projects?limit=100')).body.projects as { id: string; lead_team_id: string | null }[];
    expect(list.find((p) => p.id === P)!.lead_team_id).toBe(first.id);
    expect(audits(P)).toEqual([expect.objectContaining({ from: null, to: first.id })]);
    const told = app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind='project_changed' AND body LIKE '%lead team%'").get(first.c) as { n: number };
    expect(told.n).toBe(1);
    // The same value again changes and audits nothing.
    expect((await lead(P, first.id)).status).toBe(200);
    expect(audits(P)).toHaveLength(1);
  });

  it("refuses a team of another project and one that has ended", async () => {
    const { P, second } = await two('Signal');
    const stranger = newTeam('Elsewhere');
    app.blueprint.ensureTeamProject(stranger.id);
    const wrong = await lead(P, stranger.id);
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).toMatch(/one of the teams of Signal/);
    app.teams.stop(second.id, sys);
    const ended = await lead(P, second.id);
    expect(ended.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(ended.body)).toMatch(/stopped, so it cannot be the lead team/);
    expect(app.blueprint.project(P)!.lead_team_id).toBeNull();
    expect(audits(P)).toEqual([]);
  });

  it('clears when the lead team is stopped, and the audit says so', async () => {
    const { P, first } = await two('Beacon');
    await lead(P, first.id);
    app.teams.stop(first.id, sys);
    expect(app.blueprint.project(P)!.lead_team_id).toBeNull();
    expect(audits(P)[1]).toMatchObject({ from: first.id, to: null, reason: 'stopped' });
  });

  it('clears when the lead team moves to another project, and the audit says so', async () => {
    const { P, second } = await two('Compass');
    await lead(P, second.id);
    const host = newTeam('Compass Host');
    const Q = app.blueprint.ensureTeamProject(host.id).id;
    const moved = await api('PUT', `/teams/${second.id}/project`, { project_id: Q, owns: [] });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(app.blueprint.project(P)!.lead_team_id).toBeNull();
    expect(app.blueprint.leadTeam(Q)).toBeNull();
    expect(audits(P)[1]).toMatchObject({ from: second.id, to: null, reason: 'moved' });
  });

  it('is offered in Project settings with one line about what the lead team keeps', () => {
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(js).toContain("selField('admPl', 'Lead team', [['', 'None'], ...leads.map((t) => [t.id, t.name])], p.lead_team_id || '')");
    expect(js).toContain('Its coordinator keeps the shared items: decisions, milestones, releases.');
    expect(js).toContain("b.lead_team_id = pl.value || null;");
    expect(js).toContain("lead_team_id: 'Lead team'");
  });
});
