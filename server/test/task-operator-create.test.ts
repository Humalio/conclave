/**
 * New task (docs/teams.md): the operator opens a task for a running team at once, as their own request, with no creating agent. The
 * coordinators are woken and the audit records it; a draft team is refused; the console shows the button to the operator only.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': csrf }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const member = (label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  return { id: a.id, cred: k.credential.id };
};
function team(name: string, start: boolean) {
  const c = member(`${name}-coord`), w = member(`${name}-worker`);
  const id = app.teams.create({ name, goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: c.cred }, { agent_id: w.id, role: 'worker', credential_id: w.cred }] }, sys).id;
  if (start) app.teams.start(id, sys);
  return { id, c, w };
}
const notices = (agent: string, kind: string, task: string) => app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? AND ref_task_id=?').all(agent, kind, task) as { body: string }[];
const audits = (action: string, id: string) => app.db.prepare('SELECT actor_kind FROM audit_events WHERE action=? AND target_id=?').all(action, id) as { actor_kind: string }[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahnt-'));
  mkdirSync(join(dir, 'vault'));
  app = await buildApp(testConfig(dir, { pepper: 'p', publicUrl: 'http://127.0.0.1', adminPassword: 'admin-password-long' }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base, 'admin', 'admin-password-long'));
});
afterAll(async () => { await app?.close(); });

describe('operator New task', () => {
  it('creates an open task for the team as the operator, wakes the coordinator, and audits it', async () => {
    const X = team('NT Op', true);
    const r = await api('POST', `/teams/${X.id}/tasks`, { title: '  Add the export page ', description: 'Under Settings.' });
    expect(r.status).toBe(200);
    const k = r.body.task;
    expect(k).toMatchObject({ status: 'open', title: 'Add the export page', description: 'Under Settings.', assignee: null, created_by: null, claimable: false });
    expect(notices(X.c.id, 'task_opened', k.id)).toHaveLength(1);
    expect(notices(X.w.id, 'task_opened', k.id)).toHaveLength(0);
    expect(audits('task.operator_create', k.id)).toMatchObject([{ actor_kind: 'admin' }]);
    // It is the operator's own task: it is not in the backlog and not in the relayed-requests list.
    const bl = (await api('GET', '/tasks/backlog')).body;
    expect((bl.relayed || []).some((x: any) => x.id === k.id)).toBe(false);
    expect((bl.tasks || []).some((x: any) => x.id === k.id)).toBe(false);
  });

  it('needs a title and refuses unknown fields and a draft team', async () => {
    const X = team('NT Bad', true), D = team('NT Draft', false);
    expect((await api('POST', `/teams/${X.id}/tasks`, { title: '   ' })).status).toBe(400);
    expect((await api('POST', `/teams/${X.id}/tasks`, { title: 'x', extra: 1 })).status).toBe(400);
    expect((await api('POST', `/teams/${D.id}/tasks`, { title: 'x' })).status).toBe(409);
  });

  it('the console offers Ask to the operator only, on a team and on Home; New task has no entry point left', () => {
    const js = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'), html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    expect(js).toContain("S.me?.role === 'admin' && ['running', 'paused'].includes(t0.status)");
    // Home's button is in the Work bar, not in the Needs you card, so it stays when that card is hidden.
    const bar = html.slice(html.indexOf('id="agentsBar"'), html.indexOf('id="securityBar"'));
    expect(bar).toMatch(/<button type="button" class="btn sm ws-grant" id="homeNew" hidden><svg class="i"><use href="#i-chat"\/><\/svg>Ask<\/button>/);
    expect(js).not.toContain('newTaskSheet');
    expect(js).not.toContain('homeNewTask');
    expect(html).not.toContain('blNew');
    expect(js).toContain("function renderHomeNew() { const b = $('#homeNew'); if (b) b.hidden = S.me?.role !== 'admin' || !NT_TEAMS().length; }");
    expect(js).toContain('if (ov) { renderKpis(); renderHomeNew(); for (const c of HOME_CARDS) c.render?.(); }');
    expect(js).toContain("e.target.closest?.('#homeNew'); if (b) homeAsk(b);");
    // Only Home shows it; on a phone it moves to the app bar's overflow, on Home only.
    const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
    expect(css).toContain('#agentsBar:has(~#overview[hidden])>#homeNew{display:none}');
    expect(css).toContain('.section-bar>.ws-grant{display:none}');
    expect(js).toContain("askHome = me.role === 'admin' && !$('#overview').hidden && NT_TEAMS().length;");
    expect(js).toContain("askHome ? item('ask', 'chat', 'Ask')");
    expect(js).toContain("else if (t === 'ask') homeAsk(null);");
  });
});
