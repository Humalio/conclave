/**
 * Coordinators keep the operator's open questions current on every wake (docs/decisions.md, "When a question goes stale").
 * A coordinator once closed three outdated questions only when the operator asked. Now the coordinator playbook says to
 * withdraw stale ones on every wake, existing teams get that rule on upgrade (migration 0244), and a coordinator's
 * task_list counts its team's open questions, only when there are some, so the check costs nothing otherwise.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Who } from '../src/teams/teams.js';
import { STALE_QUESTIONS_LINE, ON_DEMAND_PLAYBOOKS } from '../src/teams/teams.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const MIGRATION = readFileSync(new URL('../src/db/migrations/0244_coordinator_stale_questions.sql', import.meta.url), 'utf8');
let app: App, n = 0, base = '', appKey = '';
type A = { id: string; cred: string; secret: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(`${label} ${++n}`, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
  return { id: a.id, cred: k.credential.id, secret: k.secret };
};
const who = (a: A): Who => ({ agentId: a.id, credId: a.cred, tokenHash: `th_${a.id}`, rules: app.keys.rulesFor(a.cred), cap: [] });
function team(): { id: string; coord: A; worker: A } {
  const coord = mk('coord'), worker = mk('worker');
  const t = app.teams.create({ name: `Stale ${++n}`, goal: 'g', members: [{ agent_id: coord.id, role: 'coordinator' }, { agent_id: worker.id, role: 'worker' }] }, sys);
  app.teams.start(t.id, sys);
  return { id: t.id, coord, worker };
}
/** The coordinator playbook as it was before this change: the same text without the stale-questions rule. */
const withoutRule = (p: string) => p.replace(` ${STALE_QUESTIONS_LINE}`, '');
const stored = (teamId: string) => (app.db.prepare("SELECT playbook FROM team_roles WHERE team_id=? AND role='coordinator'").get(teamId) as { playbook: string }).playbook;
/** task_list as an agent calls it, over MCP: { text, data }. */
async function taskList(a: A, args: Record<string, unknown> = {}): Promise<{ text: string; data: any }> {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  try {
    const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: a.secret } })) as any).structuredContent.session_token as string;
    const r = (await c.callTool({ name: 'task_list', arguments: { session_token: token, ...args } })) as any;
    return { text: (r.content as { text: string }[]).map((x) => x.text).join(' '), data: r.structuredContent };
  } finally { await c.close(); }
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahstaleq-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const pc = await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) });
  appKey = app.keys.createAppKey({ machineId: ((await pc.json()) as { pc: { id: string } }).pc.id, appName: 'claude-code', maxLiveSessions: 500 }, sys).secret;
});
afterAll(async () => { await app?.close(); });

describe('the coordinator playbook says to withdraw stale questions on every wake', () => {
  it('in a new team, right after checking task_list and message_read', () => {
    const t = team();
    expect(ON_DEMAND_PLAYBOOKS.coordinator).toContain(STALE_QUESTIONS_LINE);
    const p = app.teams.playbook(t.id, 'coordinator', t.coord.id);
    expect(p).toContain(`message_read for the room, act, and stop when nothing needs you. ${STALE_QUESTIONS_LINE}`);
    expect(STALE_QUESTIONS_LINE).toMatch(/team_decisions/);
    expect(STALE_QUESTIONS_LINE).toMatch(/team_ask_update \{withdraw: true, reason\}/);
  });

  it('reaches an existing team on upgrade, once, and leaves a copy without the wake sentence alone', () => {
    const t = team(), edited = team();
    // Before the upgrade: the default and this team's copy are the old text; another team's copy was rewritten by hand.
    app.db.prepare("UPDATE team_role_defaults SET playbook=? WHERE role='coordinator'").run(withoutRule(ON_DEMAND_PLAYBOOKS.coordinator!));
    app.db.prepare("UPDATE team_roles SET playbook=? WHERE team_id=? AND role='coordinator'").run(withoutRule(stored(t.id)), t.id);
    app.db.prepare("UPDATE team_roles SET playbook='Our own coordinator text.' WHERE team_id=? AND role='coordinator'").run(edited.id);
    expect(app.teams.playbook(t.id, 'coordinator', t.coord.id)).not.toContain(STALE_QUESTIONS_LINE);

    app.db.exec(MIGRATION);
    const p = app.teams.playbook(t.id, 'coordinator', t.coord.id);
    expect(p).toContain(STALE_QUESTIONS_LINE);
    expect((app.db.prepare("SELECT playbook FROM team_role_defaults WHERE role='coordinator'").get() as { playbook: string }).playbook).toBe(ON_DEMAND_PLAYBOOKS.coordinator);
    expect(stored(edited.id)).toBe('Our own coordinator text.');

    app.db.exec(MIGRATION);
    expect(stored(t.id).split(STALE_QUESTIONS_LINE)).toHaveLength(2);
  });
});

describe('a coordinator task_list counts the open questions, only when there are some', () => {
  it('names the team and how many, for the coordinator only, and drops the line once they are settled', async () => {
    const t = team();
    expect((await taskList(t.coord)).text).not.toContain('Open questions for the operator');
    const id = app.decisions.ask(who(t.worker), { team_id: t.id, question: 'Still needed?' }).id;
    const r = await taskList(t.coord);
    expect(r.text).toContain(`Open questions for the operator in ${app.teams.team(t.id)!.name}: 1. Read them with team_decisions {team_id: "${t.id}"}`);
    expect(r.data.open_questions).toEqual([{ team_id: t.id, team: expect.any(String), open: 1 }]);
    expect((await taskList(t.worker)).text).not.toContain('Open questions for the operator');
    app.decisions.update(who(t.coord), { decision_id: id, withdraw: true, reason: 'Settled by the last task.' });
    expect((await taskList(t.coord)).data.open_questions).toBeUndefined();
  });
});
