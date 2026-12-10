/**
 * Needs you and For awareness (docs/dashboard-ux.md "Attention words"): one server-side list per
 * viewer, filtered entrances that agree, totals counted before paging, actions that recheck version and decider through
 * the source workflow, and dismissals keyed by viewer, record and episode.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Who } from '../src/teams/teams.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { NeedsYou, sourceReply } from '../src/admin/needsYou.js';
import { hubShortSummary } from '../src/teams/shortSummary.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '';
type S = { cookie: string; csrf: string };
let admin: S, dana: S, dana2: S, eve: S;
const PW = 'needs you test password 1234';
const call = async (who: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
const login = (username: string): Promise<S> => adminLogin(base, username, username === 'admin' ? ADMIN_PASSWORD : PW);
type A = { id: string; cred: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  return { id: a.id, cred: k.credential.id };
};
const who = (a: A): Who => ({ agentId: a.id, credId: a.cred, tokenHash: `th_${a.id}`, rules: app.keys.rulesFor(a.cred), cap: [] });
const ver = (p: string) => app.blueprint.project(p)!.version;
const propose = (ops: Op[], agent: A, teamId: string, p: string) => {
  const r = app.blueprint.submit(p, { version: ver(p), ops, reason: 'test', team_id: teamId }, agent.id);
  if (r.status !== 'proposed') throw new Error('expected a proposal');
  return r.proposal.id;
};
const needs = async (s: S, q = '') => (await call(s, 'GET', `/needs-you${q}`)).body;
const ids = (b: any) => b.items.map((i: any) => i.id);

let cnv = '', brz = '', one = '', two = '', other = '', coord: A, worker: A, coord2: A, danaId = '';
const team = (project: string, name: string, members: A[]) => {
  const t = app.teams.create({ name, goal: `${name} goal`, members: members.map((m, i) => ({ agent_id: m.id, role: i ? 'worker' : 'coordinator' })) }, sys);
  app.teams.start(t.id, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project, t.id);
  return t.id;
};
const expireCheckIn = (id: string) => {
  app.db.prepare('UPDATE tasks SET lease_expires_at=? WHERE id=?').run(Date.now() - 60_000, id);
  app.teams.tick(true);
};
const overdueTask = (teamId = one, lead = coord) => {
  const task = app.teams.create_task(who(lead), { team_id: teamId, title: 'Overdue check-in', operator_request: { source: 'test', start_now: true } });
  app.teams.assign(who(lead), { task_id: task.id, agent_id: worker.id });
  app.teams.start_task(who(worker), task.id);
  expireCheckIn(task.id);
  return task.id;
};
const setStallWarnings = async (teamId: string, enabled: boolean) => {
  expect((await call(admin, 'PUT', `/teams/${teamId}/attention`, { stall_warnings: enabled })).status).toBe(200);
};
const setMissedWarnings = async (enabled: boolean) => {
  expect((await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: enabled })).status).toBe(200);
};
const blockedTask = (teamId: string, title: string) => {
  const t = app.teams.create_task(who(teamId === one ? coord : coord2), { operator_request: { source: 'Fixture request', start_now: true }, team_id: teamId, title, description: 'd' });
  app.db.prepare("UPDATE tasks SET status='blocked', blocked_from='open', blocked_reason='waits for a call', version=version+1 WHERE id=?").run(t.id);
  return t.id;
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahneeds-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const config: Config = testConfig(dir);
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await login('admin');
  cnv = (await call(admin, 'POST', '/projects', { key: 'CNV', name: 'Conclave' })).body.project.id;
  brz = (await call(admin, 'POST', '/projects', { key: 'BRZ', name: 'Echo' })).body.project.id;
  coord = mk('cnv-coord'); worker = mk('cnv-worker'); coord2 = mk('cnv2-coord');
  one = team(cnv, 'CNV One', [coord, worker]); two = team(cnv, 'CNV Two', [coord2]); other = team(brz, 'BRZ One', [mk('brz-coord')]);
  const reviewer = mk('cnv-reviewer');
  app.teams.addMember(one, { agent_id: reviewer.id, role: 'reviewer', credential_id: reviewer.cred }, sys);
  expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [
    { op: 'upsert', kind: 'module', key: 'ONE', title: 'Team one module', team_id: one },
    { op: 'upsert', kind: 'fr', key: 'FR-ONE-01', parent_key: 'ONE', title: 'First requirement' },
    { op: 'upsert', kind: 'fr', key: 'FR-ONE-02', parent_key: 'ONE', title: 'Second requirement' },
    { op: 'upsert', kind: 'milestone', key: 'M1', title: 'First release', team_id: one, fields: { target_at: Date.parse('2026-03-03') } },
    { op: 'link', from: 'M1', to: 'FR-ONE-01', rel: 'delivers' },
  ] })).status).toBe(200);
  if (HAS_ACCOUNT_PROVIDER) {
    const mkUser = async (username: string) => {
      const c = await call(admin, 'POST', '/users', { username });
      const first = await adminLogin(base, username, c.body.password);
      expect((await call(first, 'POST', '/me/password', { current: c.body.password, new: PW })).status).toBe(200);
      expect((await call(admin, 'PUT', `/users/${c.body.user.id}/grants`, { grants: [{ project_id: cnv, components: ['tasks', 'blueprint'] }] })).status).toBe(200);
      return c.body.user.id as string;
    };
    danaId = await mkUser('dana'); await mkUser('eve');
    expect((await call(admin, 'PUT', `/teams/${one}/deciders`, { user_ids: [danaId] })).status).toBe(200);
    dana = await login('dana'); dana2 = await login('dana'); eve = await login('eve');
  } else {
    dana = admin;
    dana2 = await adminLogin(base);
  }
});
afterAll(async () => { await app?.close(); });

describe('Needs you: one list per viewer', () => {
  it('routes each decision to the person who may make it, and never lists the agent\'s or the reviewer\'s turn', async () => {
    const q = app.decisions.ask(who(coord), { team_id: one, question: 'Ship it?' }).id;
    const qTwo = app.decisions.ask(who(coord2), { team_id: two, question: 'Theirs?' }).id;
    const waiting = app.decisions.ask(who(coord), { team_id: one, question: 'Waiting for the agent?' }).id;
    app.db.prepare("UPDATE decisions SET status='needs_info' WHERE id=?").run(waiting);
    const review = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: one, title: 'In review', description: 'd' }).id;
    // An agent reviews it: that turn is the reviewer's. (With no agent reviewer a person reviews: decider-review.test.ts.)
    app.db.prepare("UPDATE tasks SET status='in_review', reviewer_agent_id=? WHERE id=?").run(coord.id, review);
    const d = await needs(dana), a = await needs(admin);
    expect(ids(d)).toContain(`question:${q}`);
    if (HAS_ACCOUNT_PROVIDER) expect(ids(d)).not.toContain(`question:${qTwo}`); // team two has no decider: the admin's
    expect(ids(a)).toContain(`question:${qTwo}`);
    if (HAS_ACCOUNT_PROVIDER) expect(ids(a)).not.toContain(`question:${q}`); // routed to Dana, not escalated
    for (const b of [d, a]) expect(ids(b).filter((x: string) => x === `question:${waiting}` || x === `task:${review}` || x === `backlog:${review}`)).toEqual([]);
    if (HAS_ACCOUNT_PROVIDER) expect(await needs(eve)).toMatchObject({ items: [], total: 0 });
    const row = d.items.find((i: any) => i.id === `question:${q}`);
    expect(row).toMatchObject({ kind: 'question', source: { kind: 'decision', id: q }, scope: { project_id: cnv, team_id: one }, actions: [{ id: 'answer', input: true }] });
    // A member never sees the admin's own queues.
    if (HAS_ACCOUNT_PROVIDER) expect(d.items.every((i: any) => ['question', 'relayed_answer', 'access_request', 'checkpoint', 'unblock', 'proposal'].includes(i.kind))).toBe(true);
  });

  it('Home, team, project and Blueprint Review are filtered entrances to the same list, counted before paging', async () => {
    blockedTask(one, 'Blocked in one'); blockedTask(two, 'Blocked in two');
    propose([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-02', status: 'agreed' }], coord, one, cnv);
    for (const s of HAS_ACCOUNT_PROVIDER ? [dana, admin] : [admin]) {
      const all = await needs(s);
      expect(all.total).toBe(all.items.length);
      const t = await needs(s, `?team=${one}`), p = await needs(s, `?project=${cnv}`), r = await needs(s, `?project=${cnv}&review=1`);
      expect(ids(t)).toEqual(all.items.filter((i: any) => i.scope.team_id === one).map((i: any) => i.id));
      expect(ids(p)).toEqual(all.items.filter((i: any) => i.scope.project_id === cnv).map((i: any) => i.id));
      expect(ids(r)).toEqual(all.items.filter((i: any) => i.scope.project_id === cnv && ['proposal', 'unclear'].includes(i.kind)).map((i: any) => i.id));
      expect([t.total, p.total, r.total]).toEqual([t.items.length, p.items.length, r.items.length]);
    }
    expect((await needs(dana, `?project=${cnv}&review=1`)).items.map((i: any) => i.kind)).toEqual(['proposal']);
    // Paging keeps the total of the whole filtered list.
    const all = await needs(admin);
    expect(all.total).toBeGreaterThan(1);
    const p1 = await needs(admin, '?limit=1'), p2 = await needs(admin, `?limit=1&cursor=${p1.next_cursor}`);
    expect([p1.total, p2.total, p1.items.length, p1.next_cursor]).toEqual([all.total, all.total, 1, '1']);
    expect([...ids(p1), ...ids(p2)]).toEqual(ids(all).slice(0, 2));
    expect((await call(admin, 'GET', '/needs-you?bogus=1')).status).toBe(400);
  });

  it('resolves an entry once: the second tab gets a conflict and both see the count drop', async () => {
    const pid = propose([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-01', status: 'agreed' }], coord, one, cnv);
    const id = `proposal:${pid}`;
    const t1 = await needs(dana), t2 = await needs(dana2);
    expect(ids(t1)).toContain(id); expect(t2.total).toBe(t1.total);
    const first = await call(dana, 'POST', '/needs-you/act', { id, version: 'open', action: 'apply' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, total: t1.total - 1 });
    expect(app.blueprint.proposal(pid)!.status).toBe('applied');
    const second = await call(dana2, 'POST', '/needs-you/act', { id, version: 'open', action: 'reject' });
    expect([second.status, second.body.error]).toEqual([409, 'conflict']);
    expect((await needs(dana2)).total).toBe(t1.total - 1);
    const actor = HAS_ACCOUNT_PROVIDER ? danaId : (await call(admin, 'GET', '/me')).body.id;
    const applied = app.db.prepare("SELECT actor_id FROM audit_events WHERE action='blueprint.proposal_applied' AND target_id=?").get(pid);
    expect(applied).toEqual({ actor_id: actor });
    if (HAS_ACCOUNT_PROVIDER) {
      const audit = app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.proposal_decide' AND target_id=? ORDER BY id DESC").get(pid) as { details: string };
      expect(JSON.parse(audit.details)).toMatchObject({ via: 'decider', via_team: one });
    }
  });

  it('rechecks the version and the decider, and leaves one-screen actions to their screen', async () => {
    const k = blockedTask(one, 'Stale one');
    const row = (await needs(dana)).items.find((i: any) => i.id === `task:${k}`);
    expect(row).toMatchObject({ kind: 'unblock', actions: [{ id: 'unblock' }] });
    app.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(k);
    expect((await call(dana, 'POST', '/needs-you/act', { id: row.id, version: row.source.version, action: 'unblock' })).status).toBe(409);
    const fresh = (await needs(dana)).items.find((i: any) => i.id === `task:${k}`);
    expect((await call(dana, 'POST', '/needs-you/act', { id: fresh.id, version: fresh.source.version, action: 'unblock' })).status).toBe(200);
    expect(app.db.prepare('SELECT status FROM tasks WHERE id=?').get(k)).toMatchObject({ status: 'open' });
    // Not Eve's to decide: it reads like something that no longer waits for her.
    const k2 = blockedTask(one, 'Not Eve\'s');
    const r2 = (await needs(dana)).items.find((i: any) => i.id === `task:${k2}`);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(eve, 'POST', '/needs-you/act', { id: r2.id, version: r2.source.version, action: 'unblock' })).status).toBe(409);
    // An answer needs its own screen; an unknown action is refused.
    const q = (await needs(dana)).items.find((i: any) => i.kind === 'question');
    expect((await call(dana, 'POST', '/needs-you/act', { id: q.id, version: q.source.version, action: 'answer' })).body.error).toBe('invalid_argument');
    expect((await call(dana, 'POST', '/needs-you/act', { id: q.id, version: q.source.version, action: 'delete' })).body.error).toBe('invalid_argument');
  });
});

describe('For awareness and dismissal', () => {
  async function missedFixture(key: string, requirement: string) {
    const path = `/projects/${cnv}`;
    const seed = await call(admin, 'POST', path + '/ops', { version: ver(cnv), ops: [
      { op: 'upsert', kind: 'fr', key: requirement, parent_key: 'ONE', title: 'Open requirement for the milestone' },
      { op: 'upsert', kind: 'milestone', key, title: 'Missed release', team_id: one, fields: { target_at: Date.parse('2026-03-03') } },
      { op: 'link', from: key, to: requirement, rel: 'delivers' },
    ] });
    expect(seed.status).toBe(200);
    expect((await call(admin, 'POST', path + '/ops', { version: ver(cnv), ops: [
      { op: 'upsert', kind: 'milestone', key, status: 'missed' },
    ] })).status).toBe(200);
  }

  it('moves the date of an overdue milestone that is under way and keeps it in progress', async () => {
    const path = `/projects/${cnv}`;
    expect((await call(admin, 'POST', path + '/ops', { version: ver(cnv), ops: [
      { op: 'upsert', kind: 'milestone', key: 'M59', title: 'Late release', team_id: one, status: 'in_progress', fields: { target_at: Date.parse('2026-03-03') } },
    ] })).status).toBe(200);
    const target_at = Date.now() + 86_400_000;
    const result = await call(admin, 'POST', `${path}/items/M59/resolve-missed`, { action: 'move', rev: app.blueprint.item(cnv, 'M59')!.rev, target_at });
    expect(result.status).toBe(200);
    expect(result.body.item).toMatchObject({ status: 'in_progress', fields: { target_at } });
  });

  it.each([
    ['move', 'planned', 'M51'], ['reach', 'reached', 'M52'], ['drop', 'dropped', 'M53'],
  ])('resolves a team milestone with %s, checks the revision, and audits the result', async (action, status, key) => {
    await missedFixture(key, 'FR-ONE-' + key.slice(1));
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true });
    const item = app.blueprint.item(cnv, key)!;
    const path = `/projects/${cnv}/items/${key}/resolve-missed`;
    const target_at = Date.now() + 86_400_000;
    const body = { action, rev: item.rev, ...(action === 'move' ? { target_at } : {}), ...(action === 'drop' ? { reason: 'No longer planned' } : {}) };
    const listed = async () => (await needs(admin, `?team=${one}`)).awareness.items.some((r: any) => r.kind === 'missed_milestone' && r.open.id === key);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(dana, 'POST', path, body)).status).toBe(403);
    expect((await call(admin, 'POST', path, { ...body, rev: item.rev + 1 })).status).toBe(409);
    expect(await listed()).toBe(true);
    const result = await call(admin, 'POST', path, body);
    expect(result.status).toBe(200);
    expect(result.body.item).toMatchObject({ status, ...(action === 'move' ? { fields: { target_at } } : {}) });
    expect(await listed()).toBe(false);
    const event = app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.milestone_resolved' AND target_id=?").get(item.id) as { details: string };
    expect(JSON.parse(event.details)).toMatchObject({ milestone: key, from: 'missed', to: status });
    expect((await call(admin, 'POST', path, body)).status).toBe(409);
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: false });
  });

  it('drops a missed milestone only with a reason, keeps the reason in its history and the audit, and tells the coordinator', async () => {
    await missedFixture('M55', 'FR-ONE-55');
    const item = app.blueprint.item(cnv, 'M55')!;
    const path = `/projects/${cnv}/items/M55/resolve-missed`;
    expect((await call(admin, 'POST', path, { action: 'drop', rev: item.rev })).status).toBe(400);
    expect((await call(admin, 'POST', path, { action: 'drop', rev: item.rev, reason: '   ' })).status).toBe(400);
    const notices = () => (app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='project_changed' AND body LIKE '%M55%'").all(coord.id) as { body: string }[]).map((n) => n.body);
    expect(notices()).toEqual([]);
    const result = await call(admin, 'POST', path, { action: 'drop', rev: item.rev, reason: 'Folded into the spring release' });
    expect(result.status).toBe(200);
    expect(result.body.item).toMatchObject({ status: 'dropped' });
    const event = app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.milestone_resolved' AND target_id=?").get(item.id) as { details: string };
    expect(JSON.parse(event.details)).toMatchObject({ milestone: 'M55', from: 'missed', to: 'dropped', reason: 'Folded into the spring release' });
    const history = app.db.prepare('SELECT r.change_note FROM bp_revisions r JOIN bp_items i ON i.id=r.item_id WHERE i.id=? ORDER BY r.rev').all(item.id) as { change_note: string | null }[];
    expect(history.length).toBeGreaterThan(2);
    expect(history.at(-1)!.change_note).toContain('Folded into the spring release');
    expect(notices()).toEqual([expect.stringContaining('dropped your team\'s missed milestone M55 in CNV. Reason: Folded into the spring release')]);
    // The worker is not told: the coordinator owns the team's part.
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND body LIKE '%M55%'").get(worker.id)).toEqual({ n: 0 });
  });

  it('resolves several late milestones at once, all or nothing, with one notice per team', async () => {
    await missedFixture('M56', 'FR-ONE-56');
    await missedFixture('M57', 'FR-ONE-57');
    const path = `/projects/${cnv}/milestones/resolve-missed`;
    const items = () => ['M56', 'M57'].map((key) => ({ key, rev: app.blueprint.item(cnv, key)!.rev }));
    const target_at = Date.now() + 7 * 86_400_000;
    // One stale revision refuses the whole batch, and nothing changes.
    const stale = await call(admin, 'POST', path, { action: 'move', target_at, items: [items()[0], { ...items()[1]!, rev: 99 }] });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('conflict');
    expect(JSON.stringify(stale.body)).toContain('M57');
    expect(['M56', 'M57'].map((key) => app.blueprint.item(cnv, key)!.status)).toEqual(['missed', 'missed']);
    expect((await call(admin, 'POST', path, { action: 'drop', items: items() })).status).toBe(400);
    expect((await call(admin, 'POST', path, { action: 'reach', items: [items()[0], items()[0]] })).status).toBe(400);
    const before = (app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind='project_changed'").get(coord.id) as { n: number }).n;
    const moved = await call(admin, 'POST', path, { action: 'move', target_at, items: items() });
    expect(moved.status).toBe(200);
    expect(moved.body.items).toMatchObject([{ key: 'M56', status: 'planned', fields: { target_at } }, { key: 'M57', status: 'planned', fields: { target_at } }]);
    const after = app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='project_changed' ORDER BY seq DESC LIMIT 1").get(coord.id) as { body: string };
    expect((app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE agent_id=? AND kind='project_changed'").get(coord.id) as { n: number }).n).toBe(before + 1);
    expect(after.body).toContain(`moved to ${new Date(target_at).toISOString().slice(0, 10)} your team's missed milestones M56, M57 in CNV`);
    const events = app.db.prepare("SELECT details FROM audit_events WHERE action='blueprint.milestone_resolved' AND json_extract(details,'$.batch')=2").all() as { details: string }[];
    expect(events.map((e) => JSON.parse(e.details).milestone).sort()).toEqual(['M56', 'M57']);
    // Moved milestones are no longer late, so a second batch is refused.
    expect((await call(admin, 'POST', path, { action: 'reach', items: items() })).status).toBe(409);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(dana, 'POST', path, { action: 'reach', items: items() })).status).toBe(403);
  });

  it('clears missed attention when the last linked requirement closes, and keeps the milestone history', async () => {
    await missedFixture('M54', 'FR-ONE-54');
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true });
    const ops = [{ op: 'upsert', kind: 'fr', key: 'FR-ONE-54', status: 'dropped' }];
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops })).status).toBe(200);
    expect(app.teams.plan(one).milestones.find((m) => m.key === 'M54')).toMatchObject({ status: 'missed', has_open_requirement: false });
    expect((await needs(admin)).awareness.items.some((r: any) => r.kind === 'missed_milestone' && r.open.id === 'M54')).toBe(false);
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: false });
  });

  it('uses the one definition of late: Resolve refuses once the work is closed, and the row says whether work is still open', async () => {
    await missedFixture('M58', 'FR-ONE-58');
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [
      { op: 'upsert', kind: 'milestone', key: 'M59', title: 'Nothing linked yet', team_id: one, fields: { target_at: Date.parse('2026-03-03') } },
    ] })).status).toBe(200);
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op: 'upsert', kind: 'milestone', key: 'M59', status: 'missed' }] })).status).toBe(200);
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true });
    const rows = (await needs(admin)).awareness.items.filter((r: any) => r.kind === 'missed_milestone');
    expect(rows.find((r: any) => r.open.id === 'M58')).toMatchObject({ title: 'Missed release', open_work: true });
    // A milestone that delivers nothing yet is still listed, with an action, and has no open work to warn about.
    expect(rows.find((r: any) => r.open.id === 'M59')).toMatchObject({ title: 'Nothing linked yet', open_work: false });
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op: 'upsert', kind: 'fr', key: 'FR-ONE-58', status: 'verified' }] })).status).toBe(200);
    const item = app.blueprint.item(cnv, 'M58')!;
    expect((await call(admin, 'POST', `/projects/${cnv}/items/M58/resolve-missed`, { action: 'reach', rev: item.rev })).status).toBe(409);
    const m59 = app.blueprint.item(cnv, 'M59')!;
    expect((await call(admin, 'POST', `/projects/${cnv}/items/M59/resolve-missed`, { action: 'reach', rev: m59.rev })).status).toBe(200);
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: false });
  });

  it('a postponed backlog task leaves Needs you, and comes back when restored', async () => {
    const k = app.teams.create_task(who(coord2), { operator_request: { source: 'Fixture request', start_now: true }, team_id: two, title: 'Postpone me', description: 'd' }).id;
    app.db.prepare("UPDATE tasks SET status='backlog', prep_stage='ready', version=version+1 WHERE id=?").run(k);
    const has = async () => ids(await needs(admin)).includes(`backlog:${two}`);
    expect(await has()).toBe(true);
    const ver_ = () => app.teams.task(k)!.version;
    expect((await call(admin, 'POST', `/teams/${two}/tasks/${k}/postpone`, { version: ver_() })).status).toBe(200);
    expect([await has(), ids(await needs(admin, `?team=${two}`)).includes(`backlog:${two}`)]).toEqual([false, false]);
    expect((await call(admin, 'POST', `/teams/${two}/tasks/${k}/restore`, { version: ver_() })).status).toBe(200);
    expect(await has()).toBe(true);
    expect((await call(admin, 'POST', `/teams/${two}/tasks/${k}/discard`, {})).status).toBe(200);
  });

  it('missed milestones and stall warnings are off until switched on, and only the admin switches them', async () => {
    const res = await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op: 'upsert', kind: 'milestone', key: 'M1', status: 'missed' }] });
    expect(res.status).toBe(200);
    // One delivery model: a member stalls only while it holds started work past its check-in time.
    const task = overdueTask();
    const kinds = async (s: S) => (await needs(s)).awareness.items.map((i: any) => i.kind);
    expect(await kinds(admin)).not.toContain('missed_milestone');
    expect(await kinds(admin)).not.toContain('stalled');
    // The team tick raises no stalled-member alert either until the team switches stall warnings on.
    const stallAlerts = () => app.db.prepare("SELECT 1 FROM security_alerts WHERE type='stalled_member' AND subject=?").all(worker.id).length;
    app.teams.tick(true);
    expect(stallAlerts()).toBe(0);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(dana, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true })).status).toBe(403);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(dana, 'PUT', `/teams/${one}/attention`, { stall_warnings: true })).status).toBe(403);
    expect((await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true })).status).toBe(200);
    expect((await call(admin, 'PUT', `/teams/${one}/attention`, { stall_warnings: true })).status).toBe(200);
    expect((await call(admin, 'PUT', `/teams/nope/attention`, { stall_warnings: true })).status).toBe(404);
    expect((await call(admin, 'GET', `/teams/${one}`)).body).toMatchObject({ team: { stall_warnings: true } });
    app.teams.tick(true);
    expect(stallAlerts()).toBe(1);
    for (const s of HAS_ACCOUNT_PROVIDER ? [admin, dana] : [admin]) expect(await kinds(s)).toEqual(expect.arrayContaining(['missed_milestone', 'stalled']));
    if (HAS_ACCOUNT_PROVIDER) expect(await kinds(eve)).toContain('missed_milestone');
    // Echo is outside Eve's grant.
    if (HAS_ACCOUNT_PROVIDER) expect((await needs(eve)).awareness.items.every((i: any) => i.scope.project_id === cnv)).toBe(true);
    await setMissedWarnings(false);
    await setStallWarnings(one, false);
    expect((await call(admin, 'POST', `/teams/${one}/tasks/${task}/cancel`, {})).status).toBe(200);
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)('every item a member\'s For awareness row opens is one that member may read', async () => {
    await missedFixture('M61', 'FR-ONE-61');
    await setMissedWarnings(true);
    for (const s of [dana, eve]) {
      const rows = (await needs(s)).awareness.items.filter((i: any) => i.open?.kind === 'item');
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.open.project_id).toBeTruthy();
        expect((await call(s, 'GET', `/projects/${r.open.project_id}/items/${encodeURIComponent(r.open.id)}`)).status).toBe(200);
      }
    }
    await setMissedWarnings(false);
  });

  it('a dismissal hides one row for one viewer and one episode; a new episode shows it again', async () => {
    const key = 'M60';
    await missedFixture(key, 'FR-ONE-60');
    await setMissedWarnings(true);
    const record = `milestone:${cnv}:${key}`;
    const row = (await needs(dana)).awareness.items.find((i: any) => i.record === record);
    expect(row).toMatchObject({ record, episode: `missed:${Date.parse('2026-03-03')}` });
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: row.record, episode: 'missed:1' })).status).toBe(409);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: 'milestone:nope:M9', episode: 'x' })).status).toBe(404);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: row.record, episode: row.episode })).status).toBe(200);
    const has = async (s: S) => (await needs(s)).awareness.items.some((i: any) => i.record === row.record);
    expect([await has(dana), await has(dana2)]).toEqual([false, false]);
    if (HAS_ACCOUNT_PROVIDER) expect([await has(admin), await has(eve)]).toEqual([true, true]);
    // Nothing else changed: the milestone is still missed.
    expect(app.blueprint.item(cnv, key)!.status).toBe('missed');
    // Re-dated and missed again: a new episode, so the row is back.
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op: 'upsert', kind: 'milestone', key, fields: { target_at: Date.parse('2026-04-01') } }] })).status).toBe(200);
    expect(await has(dana)).toBe(true);
    // A poll leaves the same episode in place. A real check-in clears it.
    const task = overdueTask();
    await setStallWarnings(one, true);
    const stallRecord = `member:${one}:${worker.id}`;
    const currentStall = async () => (await needs(dana)).awareness.items.find((i: any) => i.record === stallRecord);
    const stall = await currentStall();
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: stall.record, episode: stall.episode })).status).toBe(200);
    app.db.prepare('UPDATE team_members SET last_work_next_at=? WHERE team_id=? AND agent_id=?').run(Date.now(), one, worker.id);
    expect(await currentStall()).toBeUndefined();
    app.teams.progress(who(worker), { task_id: task, note: 'Checked in' });
    expect(await currentStall()).toBeUndefined();
    expireCheckIn(task);
    const nextStall = await currentStall();
    expect(nextStall).toMatchObject({ record: stallRecord });
    expect(nextStall.episode).not.toBe(stall.episode);
    await setMissedWarnings(false);
    await setStallWarnings(one, false);
    expect((await call(admin, 'POST', `/teams/${one}/tasks/${task}/cancel`, {})).status).toBe(200);
  });
});

describe('Needs you follow-ups (review of slice 4a)', () => {
  it('stall warnings switched off: no Stalled flag on the team, and its open stalled-member alerts close', async () => {
    const flag = async () => (await call(admin, 'GET', `/teams/${one}`)).body.team.members.find((m: any) => m.agent_id === worker.id).stalled;
    const count = async () => (await call(admin, 'GET', '/teams')).body.teams.find((t: any) => t.id === one).stalled;
    const alert = (teamId = one) => (app.db.prepare("SELECT status FROM security_alerts WHERE type='stalled_member' AND subject=? AND json_extract(details,'$.team_id')=? ORDER BY created_at DESC").get(worker.id, teamId) as { status: string } | undefined)?.status;
    const reviewer = mk('cnv2-reviewer');
    app.teams.addMember(two, { agent_id: worker.id, role: 'worker', credential_id: worker.cred }, sys);
    app.teams.addMember(two, { agent_id: reviewer.id, role: 'reviewer', credential_id: reviewer.cred }, sys);
    await setStallWarnings(one, true);
    await setStallWarnings(two, true);
    const firstTask = overdueTask();
    const secondTask = overdueTask(two, coord2);
    expect(alert(two)).toBe('open');
    expect([await flag(), await count(), alert()]).toEqual([true, 1, 'open']);
    expect((await call(admin, 'PUT', `/teams/${one}/attention`, { stall_warnings: false })).status).toBe(200);
    expect([await flag(), await count(), alert(), alert(two)]).toEqual([false, 0, 'closed', 'open']);
    app.teams.tick(true);
    expect(alert()).toBe('closed'); // and the tick raises no new one
    // Switched back on, the member still stalled is alerted on again: the team check forgot it while the switch was off.
    const open = () => app.db.prepare("SELECT 1 FROM security_alerts WHERE type='stalled_member' AND subject=? AND json_extract(details,'$.team_id')=? AND status='open'").all(worker.id, one).length;
    expect((await call(admin, 'PUT', `/teams/${one}/attention`, { stall_warnings: true })).status).toBe(200);
    app.teams.tick(true);
    expect([await flag(), open()]).toEqual([true, 1]);
    app.teams.tick(true);
    expect(open()).toBe(1); // once per stall, not once per tick
    app.teams.progress(who(worker), { task_id: firstTask, note: 'Checked in' });
    app.teams.tick(true);
    expect([await flag(), open(), alert(two)]).toEqual([false, 0, 'open']);
    await setStallWarnings(one, false);
    await setStallWarnings(two, false);
    expect((await call(admin, 'POST', `/teams/${one}/tasks/${firstTask}/cancel`, {})).status).toBe(200);
    expect((await call(admin, 'POST', `/teams/${two}/tasks/${secondTask}/cancel`, {})).status).toBe(200);
  });

  it('a claim episode only moves forward: weak, unsupported, then weak again shows the row again', async () => {
    expect((await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [
      { op: 'upsert', kind: 'paper', key: 'PAP-1', title: 'The paper' }, { op: 'upsert', kind: 'claim', key: 'PAP-1/C1', parent_key: 'PAP-1', title: 'A claim' },
      { op: 'link', from: 'FR-ONE-02', to: 'PAP-1/C1', rel: 'evidence' }] })).status).toBe(200);
    const claim = async () => (await needs(admin)).awareness.items.find((i: any) => i.record === `claim:${cnv}:PAP-1/C1`);
    const first = await claim();
    expect(first.episode).toMatch(/^weak:/);
    expect((await call(admin, 'POST', '/needs-you/dismiss', { record: first.record, episode: first.episode })).status).toBe(200);
    expect(await claim()).toBeUndefined();
    const link = (op: string) => call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op, from: 'FR-ONE-02', to: 'PAP-1/C1', rel: 'evidence' }] });
    expect((await link('unlink')).status).toBe(200);
    expect((await claim()).episode).toMatch(/^unsupported:/);
    expect((await link('link')).status).toBe(200);
    const again = await claim();
    expect(again.episode).toMatch(/^weak:/);
    expect(again.episode).not.toBe(first.episode);
  });

  it('a dismissed claim stays dismissed when its evidence changes wording, and comes back when the evidence status changes', async () => {
    const claim = async () => (await needs(admin)).awareness.items.find((i: any) => i.record === `claim:${cnv}:PAP-1/C1`);
    const ops = (o: Op[]) => call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: o });
    const row = await claim();
    expect(row.episode).toMatch(/^weak:/);
    expect((await call(admin, 'POST', '/needs-you/dismiss', { record: row.record, episode: row.episode })).status).toBe(200);
    // Wording only: the evidence changes, the claim's support does not, so the dismissal holds.
    expect((await ops([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-02', title: 'Second requirement, reworded' }])).status).toBe(200);
    expect(await claim()).toBeUndefined();
    // The evidence's status changes (still not verified, so still weak): a new episode, and the row is back.
    const was = app.blueprint.item(cnv, 'FR-ONE-02')!.status;
    expect((await ops([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-02', status: was === 'built' ? 'agreed' : 'built' }])).status).toBe(200);
    const back = await claim();
    expect(back.episode).toMatch(/^weak:/);
    expect(back.episode).not.toBe(row.episode);
  });

  it('a claim touched by its evidence records a revision that names who did it', async () => {
    const hist = async () => (await call(admin, 'GET', `/projects/${cnv}/items/${encodeURIComponent('PAP-1/C1')}/history`)).body.revisions as { rev: number; actor: string; note: string | null }[];
    const before = await hist();
    const link = (op: string) => call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: [{ op, from: 'FR-ONE-02', to: 'PAP-1/C1', rel: 'evidence' }] });
    expect((await link('unlink')).status).toBe(200);
    const after = await hist();
    expect(after[0].rev).toBe(before[0].rev + 1);
    expect(after[0].note).toBe('evidence FR-ONE-02 unlinked');
    // The editor is the operator who unlinked, the same actor the evidence's own revisions name.
    const evid = (await call(admin, 'GET', `/projects/${cnv}/items/FR-ONE-02/history`)).body.revisions[0];
    expect(after[0].actor).toBe(evid.actor);
    expect(after[0].actor).not.toBe('system');
    expect(app.blueprint.item(cnv, 'PAP-1/C1')!.rev).toBe(after[0].rev);
    expect((await link('link')).status).toBe(200);
    expect((await hist())[0].note).toBe('evidence FR-ONE-02 linked');
  });

  it('groups Ready cards by their team and never offers an inline accept', async () => {
    const other = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id:one,title:'Outside this filter'});
    const a = app.teams.create_task(who(coord2), { operator_request: { source: 'Fixture request', start_now: true }, team_id:two,title:'First Ready'});
    const b = app.teams.create_task(who(coord2), { operator_request: { source: 'Fixture request', start_now: true }, team_id:two,title:'Second Ready'});
    for (const card of [other,a,b]) app.db.prepare("UPDATE tasks SET status='backlog',prep_stage='ready',version=version+1 WHERE id=?").run(card.id);
    app.db.prepare("UPDATE tasks SET short_summary='Reason to start the first task', prep_size='S' WHERE id=?").run(a.id);
    const visible=(await needs(admin,'?team='+two)).items.filter((item:any)=>item.kind==='backlog');
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({id:'backlog:'+two,open:{kind:'preparation',team_id:two},actions:[]});
    // Home lists several teams' rows side by side and its compact row shows no team, so the title names it.
    const name=(app.db.prepare('SELECT name FROM teams WHERE id=?').get(two) as {name:string}).name;
    expect(visible[0].title).toBe(`Drafts & Backlog · 2 ready in ${name}`);
    // The card's tasks: the first three in the Planning page's order, with what Start sends (id and version).
    const project=(app.db.prepare('SELECT p.name FROM teams t JOIN projects p ON p.id=t.project_id WHERE t.id=?').get(two) as {name:string}|undefined)?.name ?? null;
    const version=(id:string)=>app.teams.task(id)!.version;
    expect(visible[0].detail).toEqual({kind:'ready',total:2,tasks:[
      {id:a.id,title:'First Ready',version:version(a.id),project,found_from:null,summary:'Reason to start the first task',effort:'S',suggested_assignee:null},
      {id:b.id,title:'Second Ready',version:version(b.id),project,found_from:null,summary:null,effort:null,suggested_assignee:null}]});
    app.db.prepare('UPDATE tasks SET prep_rank=-1 WHERE id=?').run(b.id);
    const ranked=(await needs(admin,'?team='+two)).items.find((item:any)=>item.kind==='backlog');
    expect(ranked.detail.tasks.map((k:any)=>k.title)).toEqual(['Second Ready','First Ready']);
    expect((await call(admin,'POST','/needs-you/act',{id:'backlog:x',version:'1',action:'accept',filter:{bogus:1}})).status).toBe(400);
  });

  it('a source reply that is not JSON keeps its status and gets a plain message', () => {
    expect(sourceReply({ statusCode: 502, body: '<html>Bad gateway</html>' })).toMatchObject({ error: 'internal_error', message: expect.stringContaining('HTTP 502') });
    expect(sourceReply({ statusCode: 404, body: '' })).toMatchObject({ error: 'bad_request', message: expect.stringContaining('HTTP 404') });
    expect(sourceReply({ statusCode: 409, body: '{"error":"conflict","message":"Moved on."}' })).toEqual({ error: 'conflict', message: 'Moved on.' });
    expect(sourceReply({ statusCode: 200, body: '' })).toEqual({});
    expect(sourceReply({ statusCode: 200, body: '[1]' })).toEqual({ result: [1] });
  });

  it('counts per project are exact past the first page', async () => {
    const all = await needs(admin, '?limit=1');
    expect(all.items).toHaveLength(1);
    expect(all.projects[cnv]).toBe((await needs(admin, `?project=${cnv}`)).total);
    expect(all.projects[cnv]).toBeGreaterThan(1);
    const d = await needs(dana, '?limit=1');
    expect(d.projects[cnv] ?? 0).toBe((await needs(dana, `?project=${cnv}`)).total);
  });
  it('each row carries what it needs to be decided on the Needs you screen', async () => {
    const opts = [{ key: 'a', label: 'Ship now', effect: 'Goes out today' }, { key: 'b', label: 'Wait a week' }];
    const k = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: one, title: 'Release notes', description: 'd' }).id;
    app.db.prepare("UPDATE tasks SET status='open' WHERE id=?").run(k);
    const q = app.decisions.ask(who(coord), { team_id: one, question: 'Ship the release?', context: 'Two fixes are in.', options: opts, recommended: 'a', task_id: k }).id;
    const b = blockedTask(one, 'Waits on a key');
    app.db.prepare('UPDATE tasks SET assignee_agent_id=? WHERE id=?').run(worker.id, b);
    app.db.prepare("INSERT INTO task_events(task_id,from_status,to_status,actor_kind,actor_id,tool,note,created_at) VALUES (?,?,?,?,?,?,?,?)").run(b, 'open', 'blocked', 'agent', worker.id, 'task_block', 'waits for a call', 1_700_000_000_000);
    const p = propose([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-09', parent_key: 'ONE', title: 'New one' }, { op: 'remove', key: 'FR-ONE-02' }], coord, one, cnv);
    const L = (await needs(dana, `?team=${one}`)).items;
    const qr = L.find((i: any) => i.id === `question:${q}`), br = L.find((i: any) => i.id === `task:${b}`), pr = L.find((i: any) => i.source.id === p);
    expect(qr.detail).toEqual({ kind: 'question', context: 'Two fixes are in.', options: [{ key: 'a', label: 'Ship now', effect: 'Goes out today' }, { key: 'b', label: 'Wait a week', effect: null }],
      recommended: 'a', blocks: { id: k, title: 'Release notes' }, asked_by: 'cnv-coord' });
    expect(br.detail).toEqual({ kind: 'blocked', reason: 'waits for a call', blocked_by: 'cnv-worker', blocked_at: 1_700_000_000_000, assignee: 'cnv-worker' });
    expect(pr.detail).toEqual({ kind: 'proposal', ops: [{ op: 'upsert', kind: 'fr' }, { op: 'remove', kind: 'fr' }] });
    // Who sent each one, by label, and its own text for the card's summary: the question's context, the block's reason.
    expect([qr.by, qr.summary, br.by, br.summary, pr.by, pr.summary]).toEqual(['cnv-coord', 'Two fixes are in.', 'cnv-worker', 'waits for a call', 'cnv-coord', null]);
    // An option answers the question in one click; the note goes in as the answer's text.
    expect((await call(dana, 'POST', '/needs-you/act', { id: qr.id, version: qr.source.version, action: 'opt:zz' })).status).toBe(400);
    expect((await call(dana, 'POST', '/needs-you/act', { id: qr.id, version: qr.source.version, action: 'opt:b', note: 'After the demo.' })).status).toBe(200);
    expect(app.decisions.get(q)).toMatchObject({ status: 'answered', answer_option: 'b', answer_text: 'After the demo.' });
    expect((await needs(dana, `?team=${one}`)).items.some((i: any) => i.id === qr.id)).toBe(false);
  });

  it('a block\'s reason shows its text only: the Records part stays out of the row, its summary and the reason line', async () => {
    const b = blockedTask(one, 'Parked for the squash');
    app.db.prepare('UPDATE tasks SET blocked_reason=? WHERE id=?').run('**Parked until after the history squash.**\n\n## Records\n- branch dev/token-bench', b);
    const r = (await needs(dana, `?team=${one}`)).items.find((i: any) => i.id === `task:${b}`);
    expect(r.summary).toBe('**Parked until after the history squash.**');
    expect(r.reason).toBe('Blocked: **Parked until after the history squash.**');
    expect(`${r.summary} ${r.reason}`).not.toContain('Records');
  });

  it('leaves Request, Design and Review in the team’s hands', async () => {
    const k=app.teams.create_task(who(coord),{team_id:one,title:'New request',operator_request:{source:'chat'}});
    expect(k.prep_stage).toBe('request');
    const row=(await needs(admin,'?team='+one)).items.find((item:any)=>item.kind==='backlog');
    if (row) expect(row.title).not.toContain('New request');
    expect(app.teams.task(k.id)?.status).toBe('backlog');
  });

  it.runIf(HAS_ACCOUNT_PROVIDER)("a summary goes only to whoever decides the item: the team's decider sees it, anyone else never", async () => {
    const qOne = app.decisions.ask(who(coord), { team_id: one, question: 'Order the clamps?', context: 'Secret one: the clamp budget.' }).id;
    const qTwo = app.decisions.ask(who(coord2), { team_id: two, question: 'Order the brackets?', context: 'Secret two: the bracket budget.' }).id;
    const bOne = blockedTask(one, 'Waits on the clamp quote'), bTwo = blockedTask(two, 'Waits on the bracket quote');
    app.db.prepare("UPDATE tasks SET blocked_reason=? WHERE id=?").run('Secret three: the quote is late.', bOne);
    app.db.prepare("UPDATE tasks SET blocked_reason=? WHERE id=?").run('Secret four: the quote is late.', bTwo);
    const sumOf = (b: any, id: string) => b.items.find((i: any) => i.id === id)?.summary;
    // Dana decides for team one: its question and its blocked task carry their summaries.
    const d = await needs(dana, `?team=${one}`);
    expect([sumOf(d, `question:${qOne}`), sumOf(d, `task:${bOne}`)]).toEqual(['Secret one: the clamp budget.', 'Secret three: the quote is late.']);
    // Team two has no decider of hers: neither its rows nor their text reach her, on any entrance.
    const dAll = JSON.stringify(await needs(dana));
    expect(dAll).not.toContain('Secret two');
    expect(dAll).not.toContain('Secret four');
    // Eve reads the same project but decides for no team: no row and no summary, in Needs you or For awareness.
    const e = await needs(eve), eAll = JSON.stringify(e);
    expect(e.items).toEqual([]);
    for (const s of ['Secret one', 'Secret two', 'Secret three', 'Secret four']) expect(eAll).not.toContain(s);
    for (const id of [qOne, qTwo]) app.db.prepare("UPDATE decisions SET status='answered' WHERE id=?").run(id);
    for (const id of [bOne, bTwo]) app.db.prepare("UPDATE tasks SET status='open', blocked_reason=NULL WHERE id=?").run(id);
  });
});

describe('Later: a Needs you row set aside per viewer (SPEC-ATTENTION-05)', () => {
  const DAY = 24 * 3600_000;
  const rowOf = async (s: S, id: string) => (await needs(s)).items.find((i: any) => i.id === id);
  const later = (s: S, r: any, until?: number | null) => call(s, 'POST', '/needs-you/dismiss', { record: r.id, episode: r.source.version, kind: 'later', ...(until === undefined ? {} : { until }) });
  const entry = (record: string) => app.db.prepare("SELECT until, dismissed_at FROM attention_dismissals WHERE kind='later' AND record=?").get(record) as { until: number | null; dismissed_at: number } | undefined;

  it('a decider who is not an admin can pin and unpin a row of their own list (Pin to top is per viewer)', async () => {
    const q = app.decisions.ask(who(coord), { team_id: one, question: 'Pin me?' }).id;
    const r = await rowOf(dana, `question:${q}`);
    expect((await call(dana, 'POST', '/needs-you/pin', { record: r.id, episode: r.source.version })).status).toBe(200);
    expect((await needs(dana)).items[0]).toMatchObject({ id: r.id, pinned: true });
    expect((await call(dana, 'POST', '/needs-you/unpin', { record: r.id })).status).toBe(200);
    expect((await rowOf(dana, r.id)).pinned).toBeUndefined();
  });

  it('leaves the viewer\'s list and counts, lists under later, and stays as it is for everyone else', async () => {
    if (HAS_ACCOUNT_PROVIDER) {
      const eveId = (app.db.prepare("SELECT id FROM admin_users WHERE username='eve'").get() as { id: string }).id;
      expect((await call(admin, 'PUT', `/teams/${one}/deciders`, { user_ids: [danaId, eveId] })).status).toBe(200);
    }
    const id = `task:${blockedTask(one, 'Later: first')}`;
    const before = await needs(dana), r = before.items.find((i: any) => i.id === id);
    expect(r).toBeTruthy();
    const res = await later(dana, r, Date.now() + 3600_000);
    expect(res.status).toBe(200);
    expect(res.body.later).toMatchObject({ changes: false });
    const after = await needs(dana);
    expect(ids(after)).not.toContain(id);
    expect(after.total).toBe(before.total - 1);
    expect(after.later.total).toBe(1);
    expect(after.later.items[0]).toMatchObject({ id, later: { changes: false } });
    expect((await needs(dana, `?team=${one}`)).later.items.map((i: any) => i.id)).toEqual([id]);
    // The same person on another device sees it set aside too; another decider still sees it waiting.
    expect(ids(await needs(dana2))).not.toContain(id);
    if (HAS_ACCOUNT_PROVIDER) expect(ids(await needs(eve))).toContain(id);
    if (HAS_ACCOUNT_PROVIDER) expect((await needs(eve)).later.total).toBe(0);
    // It still waits: the task is unchanged.
    expect((app.db.prepare('SELECT status FROM tasks WHERE id=?').get(id.slice(5)) as { status: string }).status).toBe('blocked');
  });

  it('refuses the wrong kind, an end in the past or past 7 days, a changed version and a row that does not wait', async () => {
    const r = await rowOf(dana, `task:${blockedTask(one, 'Later: refusals')}`);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: r.id, episode: r.source.version })).status).toBe(400);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: r.id, episode: r.source.version, kind: 'dismiss', until: Date.now() + 1000 })).status).toBe(400);
    expect((await later(dana, r, Date.now() - 1000)).status).toBe(400);
    expect((await later(dana, r, Date.now() + 8 * DAY)).status).toBe(400);
    // Next Monday 9:00 from a Monday at 8:00 is 7 days and 1 hour away: refused by the hub, which is why the console cuts it to the week.
    expect((await later(dana, r, Date.now() + 7 * DAY + 3600_000)).body.message).toMatch(/at most 7 days/);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: r.id, episode: 'stale', kind: 'later' })).status).toBe(409);
    expect((await call(dana, 'POST', '/needs-you/dismiss', { record: 'task:nope', episode: '1', kind: 'later' })).status).toBe(404);
    // A For awareness row can be set aside too now (by its record and episode); it is brought back at once here.
    const aw = (await needs(admin)).awareness.items[0];
    expect(aw).toBeTruthy();
    expect((await call(admin, 'POST', '/needs-you/dismiss', { record: aw.record, episode: aw.episode, kind: 'later' })).status).toBe(200);
    expect((await call(admin, 'POST', '/needs-you/bring-back', { record: aw.record })).status).toBe(200);
    // Exactly 7 days is accepted.
    expect((await later(dana, r, Date.now() + 7 * DAY)).status).toBe(200);
  });

  it('comes back marked when its time passes, when its version changes, and after 7 days of "until it changes"', async () => {
    const t1 = blockedTask(one, 'Later: on time'), t2 = blockedTask(one, 'Later: changes'), t3 = blockedTask(one, 'Later: week');
    for (const t of [t1, t2, t3]) expect((await later(dana, await rowOf(dana, `task:${t}`), t === t1 ? Date.now() + 3600_000 : null)).status).toBe(200);
    expect(ids(await needs(dana)).filter((x: string) => [t1, t2, t3].some((t) => x === `task:${t}`))).toEqual([]);
    expect((await needs(dana)).later.items.find((i: any) => i.id === `task:${t2}`).later.changes).toBe(true);
    // The hour passes.
    app.db.prepare("UPDATE attention_dismissals SET until=? WHERE kind='later' AND record=?").run(Date.now() - 1, `task:${t1}`);
    expect(await rowOf(dana, `task:${t1}`)).toMatchObject({ back_from_later: true });
    // The task changes (a new block reason): a new version, so it is back at once.
    app.db.prepare("UPDATE tasks SET blocked_reason='more context', version=version+1 WHERE id=?").run(t2);
    expect(await rowOf(dana, `task:${t2}`)).toMatchObject({ back_from_later: true });
    // "Until it changes" ends 7 days after it was set, even with no change.
    app.db.prepare("UPDATE attention_dismissals SET dismissed_at=? WHERE kind='later' AND record=?").run(Date.now() - 7 * DAY - 1000, `task:${t3}`);
    expect(await rowOf(dana, `task:${t3}`)).toMatchObject({ back_from_later: true });
    // Set aside again: the earlier choice is replaced, and the mark goes with it.
    const back = await rowOf(dana, `task:${t1}`);
    expect((await later(dana, back, Date.now() + 3600_000)).status).toBe(200);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM attention_dismissals WHERE kind='later' AND record=?").get(`task:${t1}`)).toEqual({ n: 1 });
    expect(entry(`task:${t1}`)!.until).toBeGreaterThan(Date.now());
  });

  it('a row back from Later for over a week loses its mark and its entry; a row still set aside is unchanged', async () => {
    const t1 = blockedTask(one, 'Later: back a week'), t2 = blockedTask(one, 'Later: changed a week ago'), t3 = blockedTask(one, 'Later: still aside'), t4 = blockedTask(one, 'Later: old entry');
    for (const t of [t1, t2, t3, t4]) expect((await later(dana, await rowOf(dana, `task:${t}`), t === t1 ? Date.now() + 3600_000 : null)).status).toBe(200);
    // t1: its hour ended more than a week ago.
    app.db.prepare("UPDATE attention_dismissals SET until=? WHERE kind='later' AND record=?").run(Date.now() - 7 * DAY - 1000, `task:${t1}`);
    const r1 = await rowOf(dana, `task:${t1}`);
    expect(r1).toBeTruthy();
    expect(r1.back_from_later).toBeUndefined();
    expect(entry(`task:${t1}`)).toBeUndefined();
    // t2: it changed, so it is back and marked from that moment; the entry records when (its end moves to then).
    app.db.prepare("UPDATE tasks SET blocked_reason='more context', version=version+1 WHERE id=?").run(t2);
    const from = Date.now();
    expect(await rowOf(dana, `task:${t2}`)).toMatchObject({ back_from_later: true });
    const stamped = entry(`task:${t2}`)!.until!;
    expect(stamped).toBeGreaterThanOrEqual(from);
    expect(stamped).toBeLessThanOrEqual(Date.now());
    // Read again within the week: still marked, the moment it came back is kept.
    expect(await rowOf(dana, `task:${t2}`)).toMatchObject({ back_from_later: true });
    expect(entry(`task:${t2}`)!.until).toBe(stamped);
    // A week after it came back: the mark and the entry are gone.
    app.db.prepare("UPDATE attention_dismissals SET until=? WHERE kind='later' AND record=?").run(Date.now() - 7 * DAY - 1000, `task:${t2}`);
    expect((await rowOf(dana, `task:${t2}`)).back_from_later).toBeUndefined();
    expect(entry(`task:${t2}`)).toBeUndefined();
    // t3: set aside six days ago "until it changes", nothing changed: still under Later, its entry as it was.
    app.db.prepare("UPDATE attention_dismissals SET dismissed_at=? WHERE kind='later' AND record=?").run(Date.now() - 6 * DAY, `task:${t3}`);
    const before = entry(`task:${t3}`);
    const list = await needs(dana);
    expect(ids(list)).not.toContain(`task:${t3}`);
    expect(list.later.items.map((i: any) => i.id)).toContain(`task:${t3}`);
    expect(entry(`task:${t3}`)).toEqual(before);
    // t4: an entry written before this rule, set three weeks ago and never set aside again, goes the same way.
    app.db.prepare("UPDATE attention_dismissals SET dismissed_at=? WHERE kind='later' AND record=?").run(Date.now() - 21 * DAY, `task:${t4}`);
    expect((await rowOf(dana, `task:${t4}`)).back_from_later).toBeUndefined();
    expect(entry(`task:${t4}`)).toBeUndefined();
  });

  it('Bring back now lists it again at once, without the mark', async () => {
    const id = `task:${blockedTask(one, 'Later: bring back')}`;
    expect((await later(dana, await rowOf(dana, id))).status).toBe(200);
    expect(entry(id)!.until).toBeNull();
    expect(ids(await needs(dana))).not.toContain(id);
    expect((await call(dana, 'POST', '/needs-you/bring-back', { record: id })).status).toBe(200);
    const r = await rowOf(dana, id);
    expect(r).toBeTruthy();
    expect(r.back_from_later).toBeUndefined();
    expect((await call(dana, 'POST', '/needs-you/bring-back', { record: id })).status).toBe(404);
  });

  it('a row set aside can still be resolved, and the act count leaves it out', async () => {
    const tid = blockedTask(one, 'Later: still resolvable'), id = `task:${tid}`, r = await rowOf(dana, id);
    expect((await later(dana, r, Date.now() + 3600_000)).status).toBe(200);
    const res = await call(dana, 'POST', '/needs-you/act', { id, version: r.source.version, action: 'unblock', note: 'go on' });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe((await needs(dana)).total);
    expect((await needs(dana)).later.items.map((i: any) => i.id)).not.toContain(id);
  });
});

/* Later beyond Needs you (SPEC-ATTENTION-05): a For awareness row, a team page's unclear requirement and an overdue task can be
   set aside per viewer, leave their list for the one Later list, and come back when the item changes. Nothing changes for the team. */
describe('Later on For awareness and the team page rows', () => {
  const later = (s: S, record: string, episode: string, until?: number | null) => call(s, 'POST', '/needs-you/dismiss', { record, episode, kind: 'later', ...(until === undefined ? {} : { until }) });
  const audits = (action: string, record: string) => (app.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action=? AND target_id=?').get(action, record) as { n: number }).n;
  const ops = async (o: Op[]) => { const r = await call(admin, 'POST', `/projects/${cnv}/ops`, { version: ver(cnv), ops: o }); expect([r.status, r.status === 200 ? '' : JSON.stringify(r.body)]).toEqual([200, '']); };

  it('a For awareness row leaves the list for Later, per viewer and audited, and comes back marked when its episode changes', async () => {
    expect((await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true })).status).toBe(200);
    await ops([{ op: 'upsert', kind: 'milestone', key: 'M77', title: 'Later milestone', team_id: one, fields: { target_at: Date.parse('2026-01-05') } }]);
    const row = (await needs(admin, `?team=${one}`)).awareness.items.find((i: any) => i.record === `milestone:${cnv}:M77`);
    expect(row).toMatchObject({ kind: 'missed_milestone' });
    expect((await later(admin, row.record, 'stale')).status).toBe(409);
    const item = () => app.db.prepare('SELECT status, rev FROM bp_items WHERE project_id=? AND key=?').get(cnv, 'M77');
    const before = item();
    const res = await later(admin, row.record, row.episode);
    expect(res.status).toBe(200);
    expect(res.body.later).toMatchObject({ changes: true });
    expect(audits('attention.later', row.record)).toBe(1);
    const after = await needs(admin, `?team=${one}`);
    expect(after.awareness.items.map((i: any) => i.record)).not.toContain(row.record);
    expect(after.awareness.total).toBe(after.awareness.items.length);
    expect(after.awareness.later).toBeUndefined(); // the API lists it once, under later
    expect(after.later.items.find((i: any) => i.id === row.record)).toMatchObject({ kind: 'missed_milestone', title: 'Later milestone', scope: { team_id: one }, later: { changes: true } });
    expect(after.later.total).toBe(after.later.items.length);
    // Another viewer who reads the project still sees it; the milestone itself is unchanged.
    if (HAS_ACCOUNT_PROVIDER) expect((await needs(eve)).awareness.items.map((i: any) => i.record)).toContain(row.record);
    expect(item()).toEqual(before);
    // A new date is a new episode: back in For awareness, marked.
    await ops([{ op: 'upsert', kind: 'milestone', key: 'M77', title: 'Later milestone', team_id: one, fields: { target_at: Date.parse('2026-01-12') } }]);
    const back = await needs(admin, `?team=${one}`);
    expect(back.awareness.items.find((i: any) => i.record === row.record)).toMatchObject({ back_from_later: true });
    expect(back.later.items.map((i: any) => i.id)).not.toContain(row.record);
    // Set aside again, then Bring back: listed at once without the mark, and audited.
    const again = back.awareness.items.find((i: any) => i.record === row.record);
    expect((await later(admin, again.record, again.episode, Date.now() + 3600_000)).status).toBe(200);
    expect((await call(admin, 'POST', '/needs-you/bring-back', { record: row.record })).status).toBe(200);
    expect(audits('attention.bring_back', row.record)).toBe(1);
    const now = (await needs(admin, `?team=${one}`)).awareness.items.find((i: any) => i.record === row.record);
    expect(now).toBeTruthy();
    expect(now.back_from_later).toBeUndefined();
    // Dismissing still works on it.
    expect((await call(admin, 'POST', '/needs-you/dismiss', { record: now.record, episode: now.episode })).status).toBe(200);
  });

  it('an unclear requirement of the team page is set aside by its record until its revision changes', async () => {
    await ops([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-09', parent_key: 'ONE', title: 'Moving a team to Codex', fields: { priority: 'could', unclear: true } }]);
    const plan = (await call(admin, 'GET', `/teams/${one}`)).body.team.plan;
    const req = plan.requirements.find((r: any) => r.key === 'FR-ONE-09');
    expect(req).toMatchObject({ status: 'unclear', priority: 'could' });
    expect(typeof req.revision).toBe('number');
    const record = `plan:${one}:FR-ONE-09`;
    expect((await later(admin, record, String(req.revision + 1))).status).toBe(409);
    expect((await later(admin, `plan:${one}:FR-NOPE`, '1')).status).toBe(404);
    expect((await later(admin, record, String(req.revision))).status).toBe(200);
    const list = await needs(admin, `?team=${one}&project=${cnv}&shared=1`);
    expect(list.later.items.find((i: any) => i.id === record)).toMatchObject({ kind: 'requirement', title: 'Moving a team to Codex', reason: 'Could · Unclear', // the row's kind already says Requirement
      open: { kind: 'item', id: 'FR-ONE-09', project_id: cnv, team_id: one }, later: { changes: true } });
    expect(list.later.back).not.toContain(record);
    // Another team's entrance does not hold it, and another viewer has nothing set aside.
    expect((await needs(admin, `?team=${two}`)).later.items.map((i: any) => i.id)).not.toContain(record);
    if (HAS_ACCOUNT_PROVIDER) expect((await needs(eve)).later.items.map((i: any) => i.id)).not.toContain(record);
    expect(audits('attention.later', record)).toBe(1);
    // The requirement is clarified (a new revision): it leaves Later and is reported back for the team page to mark.
    await ops([{ op: 'upsert', kind: 'fr', key: 'FR-ONE-09', parent_key: 'ONE', title: 'Moving a team to Codex with its history', fields: { priority: 'could', unclear: false } }]);
    const back = await needs(admin, `?team=${one}&project=${cnv}&shared=1`);
    expect(back.later.items.map((i: any) => i.id)).not.toContain(record);
    expect(back.later.back).toContain(record);
  });

  it('a task of the team page is set aside until its version or its last update changes', async () => {
    const t = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: one, title: 'Overdue for Later', description: 'd' });
    app.db.prepare('UPDATE tasks SET overdue_at=? WHERE id=?').run(Date.now() - 60_000, t.id);
    const k = (await call(admin, 'GET', `/teams/${one}`)).body.team.board.find((x: any) => x.id === t.id);
    const record = `task:${t.id}`;
    expect((await later(admin, record, `${k.version}:${k.updated_at}`, Date.now() + 3600_000)).status).toBe(200);
    const list = await needs(admin, `?team=${one}`);
    expect(list.later.items.find((i: any) => i.id === record)).toMatchObject({ kind: 'task', title: 'Overdue for Later', reason: 'Past its check-in time', open: { kind: 'task', id: t.id, team_id: one }, later: { changes: false } });
    // The task is unchanged for the team.
    expect(app.db.prepare('SELECT status, version FROM tasks WHERE id=?').get(t.id)).toEqual({ status: k.status, version: k.version });
    // News from its holder (a later update): back.
    app.db.prepare('UPDATE tasks SET updated_at=updated_at+1 WHERE id=?').run(t.id);
    const back = await needs(admin, `?team=${one}`);
    expect(back.later.items.map((i: any) => i.id)).not.toContain(record);
    expect(back.later.back).toContain(record);
  });
});

/* The console reads every page (docs/dashboard-ux.md, Needs you screen, "Every row, every page"): row 201 and a project's
   lone row behind 200 of another project's are reachable by following next_cursor, and each scope keeps its own total. */
describe('past the first page of 200', () => {
  it('row 201 is on the next page, and a project filter finds its one row behind 200 others', async () => {
    const bc = mk('brz-c2'), t3 = team(brz, 'BRZ Paging', [bc]);
    // An agent may have five questions open, so forty members of one Conclave team ask five each.
    const askers = Array.from({ length: 40 }, (_, i) => mk(`cnv-pager-${i}`)), pg = team(cnv, 'CNV Paging', askers);
    for (let i = 0; i < 200; i++) app.decisions.ask(who(askers[i % 40]!), { team_id: pg, question: `Page question ${i + 1}?` });
    const lone = app.decisions.ask(who(bc), { team_id: t3, question: 'The one Echo question?' }).id;
    const p1 = await needs(admin, '?limit=200');
    expect(p1.total).toBeGreaterThan(200);
    expect(p1.items).toHaveLength(200);
    const rest: any[] = []; let c = p1.next_cursor;
    while (c) { const p = await needs(admin, `?limit=200&cursor=${c}`); rest.push(...p.items); c = p.next_cursor; }
    const every = [...ids(p1), ...rest.map((i) => i.id)];
    expect(every).toHaveLength(p1.total);
    expect(new Set(every).size).toBe(p1.total);
    expect(every).toContain(`question:${lone}`);
    // The project's own list has it on its first page, and its count is per scope.
    const b = await needs(admin, `?project=${brz}&limit=200`);
    expect(ids(b)).toContain(`question:${lone}`);
    expect(b.total).toBe(b.items.length);
    expect(p1.projects[brz]).toBe(b.total);
    expect(p1.projects[cnv]).toBe((await needs(admin, `?project=${cnv}&limit=1`)).total);
  });
});

describe('checkpoint wording', () => {
  // A checkpoint (approved, waiting for the decider) says how its task got there, from its last move into approved.
  const checkpoint = (title: string, tool: string, actor: string | null) => {
    const t = app.teams.create_task(who(coord), { operator_request: { source: 'Fixture request', start_now: true }, team_id: one, title, description: 'd' });
    app.db.prepare("UPDATE tasks SET status='approved', approval_requested=1, version=version+1 WHERE id=?").run(t.id);
    app.db.prepare("INSERT INTO task_events(task_id,from_status,to_status,actor_kind,actor_id,tool,note,created_at) VALUES (?,'in_review','approved','agent',?,?,'x',?)").run(t.id, actor, tool, Date.now());
    app.db.prepare("INSERT INTO task_events(task_id,from_status,to_status,actor_kind,actor_id,tool,note,created_at) VALUES (?,'approved','approved','agent',?,?,'awaiting administrator approval',?)").run(t.id, actor, tool, Date.now());
    return `task:${t.id}`;
  };
  it('a reviewed checkpoint names its reviewer; one that skipped review says "Submitted without review"', async () => {
    const reviewed = checkpoint('Checkpoint: reviewed', 'task_review', worker.id), skipped = checkpoint('Checkpoint: no review', 'no_review', worker.id);
    const rows = (await needs(dana, `?team=${one}&limit=200`)).items as any[];
    expect(rows.find((r) => r.id === reviewed)).toMatchObject({ kind: 'checkpoint', reason: 'Approved by cnv-worker · waits for your approval' });
    expect(rows.find((r) => r.id === skipped)).toMatchObject({ kind: 'checkpoint', reason: 'Submitted without review · waits for your approval' });
  });
});

describe('every option a row shows works', () => {
  it('Later works on every row of the list, including an undelivered task', async () => {
    const task = app.teams.create_task(who(coord), { team_id: one, title: 'Undelivered task for Later', operator_request: { source: 'test', start_now: true } });
    const restoreReview = !!app.teams.team(one)!.coordinator_reviews;
    app.teams.update(one, { coordinator_reviews: true }, sys);
    try {
      app.teams.assign(who(coord), { task_id: task.id, agent_id: worker.id });
    } finally {
      app.teams.update(one, { coordinator_reviews: restoreReview }, sys);
    }
    const { pickup_minutes, lease_minutes } = app.teams.team(one)!;
    const openedAt = Date.now() - (2 * Math.max(pickup_minutes, lease_minutes) + 1) * 60_000;
    app.db.prepare('UPDATE task_turns SET opened_at=?, seen_at=NULL, delivered_at=NULL WHERE task_id=? AND closed_at IS NULL').run(openedAt, task.id);
    const setCoordinator = app.db.prepare('UPDATE team_members SET removed_at=? WHERE team_id=? AND agent_id=?');
    setCoordinator.run(Date.now(), one, coord.id);
    try {
      const rows = (await needs(admin)).items as any[];
      expect(rows.some((r) => r.kind === 'undelivered' && (r.open.id === task.id || r.group?.some((entry: { id: string }) => entry.id === task.id)))).toBe(true);
      for (const r of rows) {
        const x = await call(admin, 'POST', '/needs-you/dismiss', { record: r.id, episode: r.source.version, kind: 'later', until: Date.now() + 3600_000 });
        expect([r.id, x.status, x.body?.message]).toEqual([r.id, 200, undefined]);
      }
    } finally {
      setCoordinator.run(null, one, coord.id);
    }
  });
  it('a dismissal accepts a long episode (the blocking rows list every blocker in theirs) and refuses a wrong one with a plain conflict, not a validation error', async () => {
    await call(admin, 'PUT', `/projects/${cnv}/attention`, { missed_warnings: true });
    const row = (await needs(admin)).awareness.items.find((i: any) => i.kind === 'missed_milestone');
    expect((await call(admin, 'POST', '/needs-you/dismiss', { record: row.record, episode: 'x'.repeat(500) })).status).toBe(409);
  });
});

it('audit links an old task alert to its current team by task ID', async () => {
  const task = blockedTask(one, 'Check the release evidence');
  app.audit.alert('warning', 'task_blocked', task, { team: 'Old name', task: 'Check the release evidence', reason: 'Waiting for the result' });
  const result = await call(admin, 'GET', '/alerts');
  expect(result.status).toBe(200);
  expect(result.body.alerts.find((alert: { subject: string }) => alert.subject === task)).toMatchObject({ task_team_id: one });
});
