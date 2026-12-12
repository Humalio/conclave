/**
 * See as one agent and clash hints (docs/directives.md, Operator): the agent view is the agent's own list (forAgent, as
 * directives_read numbers it), and a clash is either the same title on rules that share an agent, or an Overrides link
 * from a strictly more specific rule. Links are hints only: no version, no notice, and a link that stops being true is
 * kept with its hint hidden.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { DirectiveRow } from '../src/directives/directives.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: 'test' };

describe('see as one agent and clash hints', () => {
  let app: App, root = '', base = '', cookie = '', csrf = '';
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'conclave-dclash-'));
    mkdirSync(join(root, 'vault'), { recursive: true });
    app = await buildApp(testConfig(root, { vaultDir: join(root, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
    await app.fastify.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
    ({ cookie, csrf } = await adminLogin(base));
  });
  afterAll(async () => { await app?.close(); rmSync(root, { recursive: true, force: true }); });

  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  let n = 0;
  const agent = (label: string) => {
    const a = app.keys.createAgent(`${label}${++n}`, null, sys);
    return { id: a.id, key: () => app.keys.createSessionKey({ agentId: a.id, label: `${label} key ${++n}` }, sys).credential.id as string };
  };
  const team = (name: string, ...m: ReturnType<typeof agent>[]) =>
    app.teams.create({ name: `${name}${++n}`, goal: 'clash', members: m.map((x, i) => ({ agent_id: x.id, role: i ? 'worker' : 'coordinator', credential_id: x.key() })) }, sys).id;
  const dir = (title: string, kind: 'hub' | 'team' | 'agent', ref: string | null = null) =>
    app.directives.create({ title, body: `${title} text.`, scope: { kind, ref } }, sys);
  const retire = (...L: DirectiveRow[]) => { for (const d of L) app.directives.retire(d.id, null, sys); };
  const hintIds = (h: { id: string }[] | undefined) => (h ?? []).map((x) => x.id);
  const row = (id: string) => app.directives.list().find((d) => d.id === id)!;

  it('the agent view is the agent\'s own list: same order and precedence as directives_read, read state, kept-off rows named', () => {
    const a = agent('alpha'), b = agent('beta');
    const t = team('view', a, b);
    const hub = dir('View hub rule', 'hub'), tm = dir('View team rule', 'team', t), own = dir('View own rule', 'agent', a.id), off = dir('View kept off', 'hub');
    app.directives.exempt(off.id, { kind: 'team', ref: t }, sys);
    app.directives.read(a.id, tm.id, { ack: true });
    const v = app.directives.agentView(a.id), read = app.directives.read(a.id);
    const mine = v.directives.filter((d) => [hub.id, tm.id, own.id].includes(d.id));
    expect(mine.map((d) => d.id)).toEqual([own.id, tm.id, hub.id]);
    // The numbers are exactly the ones the agent gets.
    for (const d of v.directives) expect(d.precedence).toBe(read.find((r) => r.id === d.id)!.precedence);
    expect(v.directives.find((d) => d.id === own.id)).toMatchObject({ scope_kind: 'agent', read: 'unread' });
    expect(v.directives.find((d) => d.id === tm.id)).toMatchObject({ scope_kind: 'team', read: 'current' });
    // The kept-off rule is not in the list and names the exemption's target.
    expect(v.directives.some((d) => d.id === off.id)).toBe(false);
    expect(v.exempted.find((x) => x.id === off.id)!.exemption.label).toMatch(/^team view/);
    retire(hub, tm, own, off);
  });

  it('the same title on two levels: the more specific rule overrides, only where both reach an agent', () => {
    const a = agent('gamma'), o = agent('outside');
    const t = team('title', a);
    const hub = dir('Short replies', 'hub'), tm = dir('short replies.', 'team', t);
    expect(hintIds(app.directives.agentView(a.id).directives.find((d) => d.id === tm.id)!.overrides)).toEqual([hub.id]);
    expect(app.directives.agentView(a.id).directives.find((d) => d.id === hub.id)!.overridden_by).toEqual([expect.objectContaining({ id: tm.id, how: 'title', scope_kind: 'team' })]);
    // An agent outside the team gets only the hub rule: nothing clashes for it.
    expect(app.directives.agentView(o.id).directives.find((d) => d.id === hub.id)!.overridden_by).toEqual([]);
    // The whole list shows the pair, since one agent gets both.
    expect(hintIds(row(hub.id).overridden_by)).toEqual([tm.id]);
    expect(hintIds(row(tm.id).overrides)).toEqual([hub.id]);
    // A retired rule shows and causes no hint.
    retire(tm);
    expect(row(hub.id).overridden_by).toEqual([]);
    retire(hub);
  });

  it('the same title on the same level: the older rule wins for an agent in both teams, and no hint without a shared agent', () => {
    const both = agent('both'), one = agent('one'), two = agent('two');
    const t1 = team('first', both, one), t2 = team('second', both, two);
    const older = dir('Review every change', 'team', t1), newer = dir('Review every change', 'team', t2);
    app.db.prepare('UPDATE directives SET created_at=? WHERE id=?').run(older.created_at + 1, newer.id);
    const v = app.directives.agentView(both.id).directives;
    expect(v.findIndex((d) => d.id === older.id)).toBeLessThan(v.findIndex((d) => d.id === newer.id));
    expect(hintIds(v.find((d) => d.id === older.id)!.overrides)).toEqual([newer.id]);
    expect(hintIds(v.find((d) => d.id === newer.id)!.overridden_by)).toEqual([older.id]);
    // An agent in one team gets one rule: no hint in its view, nor in that team's directives when no member gets both.
    expect(app.directives.agentView(one.id).directives.find((d) => d.id === older.id)!.overrides).toEqual([]);
    // Once the agent leaves the second team, no agent gets both: the pair shows nowhere.
    app.teams.removeMember(t2, both.id, sys);
    expect(row(older.id).overrides).toEqual([]);
    expect(row(newer.id).overridden_by).toEqual([]);
    retire(older, newer);
  });

  it('breaks timestamp ties by ID across reads and console hints, and lets an exemption change the result', () => {
    const a = agent('tie');
    const t = team('same time', a);
    const rules = [dir('Run checks', 'team', t), dir('Run checks', 'team', t)].sort((x, y) => x.id < y.id ? -1 : 1);
    const winner = rules[0]!, other = rules[1]!;
    app.db.prepare('UPDATE directives SET created_at=1 WHERE id IN (?,?)').run(winner.id, other.id);
    const order = () => app.directives.read(a.id).filter((d) => rules.some((r) => r.id === d.id)).map((d) => d.id);
    expect(order()).toEqual([winner.id, other.id]);
    expect(hintIds(row(winner.id).overrides)).toEqual([other.id]);
    app.directives.exempt(winner.id, { kind: 'agent', ref: a.id }, sys);
    expect(order()).toEqual([other.id]);
    expect(row(other.id).overridden_by).toEqual([]);
    retire(winner, other);
  });

  it('keeps reports and repeats separate for an agent in two teams', () => {
    const a = agent('shared');
    const t = team('one', a), u = team('two', a);
    const rule = dir('Review policy', 'team', t);
    const report = { title: rule.title, summary: 'Allow exceptions.' };
    expect(() => app.directives.report(a.id, report)).toThrow(/Choose team_id/);
    expect(() => app.directives.report(a.id, { ...report, team_id: team('other', agent('outsider')) })).toThrow(/belong/);
    const first = app.directives.report(a.id, { ...report, team_id: t });
    const second = app.directives.report(a.id, { ...report, team_id: u, summary: rule.body });
    expect(second).toMatchObject({ status: 'open', team_id: u });
    expect(first.id).not.toBe(second.id);
    const inbox = app.directives.reports();
    expect(inbox.find((r) => r.id === first.id)?.revision_id).toBe(rule.id);
    expect(inbox.find((r) => r.id === second.id)?.revision_id).toBeNull();
    expect(app.directives.report(a.id, { ...report, team_id: u }).id).toBe(second.id);
    retire(rule);
  });

  it('team directives count only clashes among the team\'s members', () => {
    const a = agent('member'), x = agent('elsewhere');
    const t = team('mine', a), u = team('theirs', x);
    const hub = dir('Cite sources', 'hub'), theirs = dir('Cite sources', 'team', u);
    // In team u the hub rule is overridden; in team t nobody gets both.
    expect(hintIds(app.directives.teamView(u).directives.find((d) => d.id === hub.id)!.overridden_by)).toEqual([theirs.id]);
    expect(app.directives.teamView(t).directives.find((d) => d.id === hub.id)!.overridden_by).toEqual([]);
    retire(hub, theirs);
  });

  it('an Overrides link: more specific only, shared agents only, no version and no notice; a scope edit hides it, never refuses', async () => {
    const a = agent('linked'), lone = agent('lone');
    const t = team('link', a), l = team('lonely', lone);
    const hub = dir('Keep replies short', 'hub'), tm = dir('Explain every step', 'team', t), other = dir('Only lonely', 'team', l);
    const notices = () => (app.db.prepare('SELECT COUNT(*) n FROM agent_notices WHERE agent_id=?').get(a.id) as { n: number }).n;
    const before = notices();
    // Refusals: the wrong direction and no shared agent (a retired rule is refused at the end).
    expect((await api('POST', `/directives/${hub.id}/overrides`, { overrides_id: tm.id })).status).toBe(400);
    expect((await api('POST', `/directives/${tm.id}/overrides`, { overrides_id: other.id })).status).toBe(400);
    const set = await api('POST', `/directives/${tm.id}/overrides`, { overrides_id: hub.id, note: 'Steps matter more here' });
    expect(set.status).toBe(200);
    expect(set.json.link).toMatchObject({ directive_id: tm.id, overrides_id: hub.id, note: 'Steps matter more here' });
    expect((await api('POST', `/directives/${tm.id}/overrides`, { overrides_id: hub.id })).status).toBe(409);
    // A hint only: no new version, no notice.
    expect(app.directives.detail(tm.id).directive.version).toBe(1);
    expect(notices()).toBe(before);
    expect(row(tm.id).overrides).toEqual([expect.objectContaining({ id: hub.id, how: 'link' })]);
    expect(app.directives.agentView(a.id).directives.find((d) => d.id === hub.id)!.overridden_by).toEqual([expect.objectContaining({ id: tm.id, how: 'link' })]);
    let d = (await api('GET', `/directives/${tm.id}`)).json;
    expect(d.override_links).toEqual([expect.objectContaining({ overrides_id: hub.id, shown: true, title: 'Keep replies short' })]);
    // Widening the team rule to the hub makes the link false: the edit goes through, the link stays, its hint hides.
    app.directives.update(tm.id, { scope: { kind: 'hub', ref: null } }, sys);
    d = (await api('GET', `/directives/${tm.id}`)).json;
    expect(d.override_links).toEqual([expect.objectContaining({ overrides_id: hub.id, shown: false })]);
    expect(d.overrides).toEqual([]);
    app.directives.update(tm.id, { scope: { kind: 'team', ref: t } }, sys);
    expect((await api('GET', `/directives/${tm.id}`)).json.override_links[0].shown).toBe(true);
    // Removing it keeps the row as history, audited.
    expect((await api('DELETE', `/directives/${tm.id}/overrides/${hub.id}`)).status).toBe(200);
    expect((await api('DELETE', `/directives/${tm.id}/overrides/${hub.id}`)).status).toBe(404);
    expect(app.db.prepare('SELECT removed_at FROM directive_overrides WHERE directive_id=?').get(tm.id)).toMatchObject({ removed_at: expect.any(Number) });
    const audits = (app.db.prepare("SELECT action FROM audit_events WHERE action LIKE 'directive.%override' ORDER BY id").all() as { action: string }[]).map((r) => r.action);
    expect(audits).toEqual(['directive.override', 'directive.unoverride']);
    expect(row(tm.id).overrides).toEqual([]);
    retire(tm);
    expect((await api('POST', `/directives/${tm.id}/overrides`, { overrides_id: hub.id })).status).toBe(409);
    retire(hub, other);
  });
});
