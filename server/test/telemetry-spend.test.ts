/**
 * Telemetry spend and context (design "telemetry insights", part 2): real tokens, cache share, context fill, compactions and resets
 * per team and agent from the connector's own numbers; an agent whose PC shares no usage says "not shared" and adds nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { taskCallTotals } from '../src/admin/telemetryApi.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const newPc = async (name: string, optIn: boolean) => {
  const id = (await api('POST', '/pcs', { name })).body.pc.id as string;
  app.db.prepare('INSERT INTO connector_reports(machine_id,first_check_in_at,last_check_in_at,usage_opt_in) VALUES (?,?,?,?)').run(id, Date.now(), Date.now(), optIn ? 1 : 0);
  return id;
};
const agentOn = (pcId: string, label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pcId }, sys);
  return { id: a.id, cred: k.credential.id };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahtsp-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

it('counts both edges of an overlapping task window without counting other agents', () => {
  const call = (agent_id: string, created_at: number, tool: string, result_bytes: number | null) => ({ agent_id, created_at, tool, result_bytes, result: 'ok' });
  const totals = taskCallTotals([call('a', 1, 'files_read', 100), call('b', 2, 'task_start', null), call('other', 2, 'files_read', 999),
    call('a', 3, 'task_submit', 0), call('a', 3, 'files_read', 12), call('b', 4, 'session_ack', 4)]);
  expect(totals(new Set(['a', 'b']), 2, 3)).toEqual({ calls: 3, bookkeeping_calls: 2, measured_calls: 2, bytes: 12 });
  expect(totals(new Set(['a']), 3, 4)).toEqual({ calls: 2, bookkeeping_calls: 1, measured_calls: 2, bytes: 12 });
  expect(totals(new Set(['a']), 4, 3)).toEqual({ calls: 0, bookkeeping_calls: 0, measured_calls: 0, bytes: 0 });
});

describe('telemetry spend and context', () => {
  it('shows real numbers for opted-in agents and "not shared" for the rest, per team', async () => {
    const on = await newPc('ts-on', true), off = await newPc('ts-off', false), a = agentOn(on, 'ts-a'), b = agentOn(off, 'ts-b');
    const now = Date.now(), day = new Date(now - 3600_000).toISOString().slice(0, 10), t = db();
    t.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES ('tm_ts','Spend team','g','running',?,?)").run(now, now);
    for (const x of [a, b]) t.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES ('tm_ts',?,?,'worker',?)").run(x.id, x.cred, now);
    const use = t.prepare("INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,reported_at) VALUES (?,?,?,'claude_code','m',?,?,?,?,1,?)");
    use.run(on, day, a.id, 1000, 500, 8000, 1000, now); use.run(off, day, b.id, 9999, 9999, 9999, 9999, now);
    const h = t.prepare('INSERT INTO agent_context_history(agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model,compacts) VALUES (?,?,?,?,?,?,?,?)');
    h.run(a.id, on, now - 3000_000, 40_000, 200_000, 100, 'm', 1); h.run(a.id, on, now - 2000_000, 80_000, 200_000, 100, 'm', 3);
    t.prepare("INSERT INTO pc_actions(id,machine_id,kind,agent_id,order_reason,state,created_at,expires_at) VALUES ('act_ts',?,'deliver',?,'reset','done',?,?)").run(on, a.id, now - 1000_000, now + 1000_000);

    const r = (await api('GET', '/telemetry?days=7&team=tm_ts')).body;
    expect(r.spend).toMatchObject({ agents_shared: 1, agents_not_shared: 1, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 8000, cache_write_tokens: 1000, total_tokens: 10_500, cache_read_pct: 80 });
    expect(r.context).toEqual({ fill_pct: 30, compacts: 2, resets: 1 });
    const ua = r.usage.find((u: any) => u.agent_id === a.id), ub = r.usage.find((u: any) => u.agent_id === b.id);
    expect(ua).toMatchObject({ shared: true, total_tokens: 10_500, cache_read_pct: 80, fill_pct: 30, compacts: 2, resets: 1, tasks_done: 0, est_tokens_per_task: null });
    expect(ub).toEqual({ agent_id: b.id, label: 'ts-b', shared: false, why: 'not_shared', tasks_done: 0 });
  });

  it('reconciles every reporting PC and excludes empty events and earlier UTC days from the selected day', async () => {
    const current = await newPc('ts-current', true), previous = await newPc('ts-previous', true);
    const a = agentOn(current, 'fixture moved worker'), noUsage = agentOn(current, 'fixture worker without measurements');
    const t = db(), now = Date.now(), today = new Date(now).toISOString().slice(0, 10), yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
    t.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES ('tm_cross_pc','Fixture team','g','running',?,?)").run(now, now);
    for (const worker of [a, noUsage]) t.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES ('tm_cross_pc',?,?,'worker',?)").run(worker.id, worker.cred, now);
    const use = t.prepare("INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,reported_at) VALUES (?,?,?,'claude_code',?,?,?,?,?,1,?)");
    use.run(current, today, a.id, 'sample', 9, 8, 7, 6, now);
    use.run(previous, today, a.id, 'sample', 1, 2, 300, 40, now);
    use.run(previous, yesterday, a.id, 'sample', 100, 0, 0, 0, now);
    use.run(previous, yesterday, noUsage.id, 'claude-sonnet-4-5', 1_000_000, 0, 0, 0, now);
    use.run(current, today, noUsage.id, 'unknown', 0, 0, 0, 0, now);
    const spend = (await api('GET', '/telemetry?days=1&team=tm_cross_pc')).body;
    const source = (await api('GET', `/agents/${a.id}/usage?days=1`)).body.total;
    expect(spend.spend).toMatchObject({ agents_reported: 1, input_tokens: 10, output_tokens: 10, cache_read_tokens: 307, cache_write_tokens: 46, total_tokens: 373 });
    expect(spend.usage.find((u: any) => u.agent_id === a.id)).toMatchObject({ reported: true, input_tokens: source.input_tokens, cache_read_tokens: source.cache_read_tokens });
    expect(spend.since).toBe(Date.parse(today));
    expect(spend.usage.find((u: any) => u.agent_id === noUsage.id)).toMatchObject({ shared: true, reported: false, eur: null });
    const week = (await api('GET', '/telemetry?days=7&team=tm_cross_pc')).body;
    expect(week.usage.find((u: any) => u.agent_id === noUsage.id)).toMatchObject({ reported: true, total_tokens: 1_000_000, eur: expect.any(Number) });
  });

  it('Tasks done counts a task its assignee finished, closed or approved, and each client reports its own tokens', async () => {
    const pc = await newPc('ts-done', true), now = Date.now(), t = db(), day = new Date(now).toISOString().slice(0, 10);
    const cl = agentOn(pc, 'ts-claude'), cx = agentOn(pc, 'ts-codex'), hm = agentOn(pc, 'ts-hermes');
    t.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES ('tm_td','Done team','g','running',?,?)").run(now, now);
    for (const x of [cl, cx, hm]) t.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES ('tm_td',?,?,'worker',?)").run(x.id, x.cred, now);
    const task = t.prepare("INSERT INTO tasks(id,team_id,title,description,status,assignee_agent_id,created_by_agent,created_at,updated_at) VALUES (?,'tm_td','T','d',?,?,?,?,?)");
    task.run('task_td1', 'done', cl.id, cl.id, now, now); task.run('task_td2', 'approved', hm.id, cl.id, now, now); task.run('task_td3', 'in_progress', cx.id, cl.id, now, now);
    const use = t.prepare("INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,reported_at) VALUES (?,?,?,?,?,?,?,?,?,1,?)");
    use.run(pc, day, cl.id, 'claude_code', 'm', 100, 10, 0, 0, now); use.run(pc, day, cx.id, 'codex', 'm', 200, 20, 0, 0, now); use.run(pc, day, hm.id, 'hermes', 'm', 300, 30, 0, 0, now);
    const r = (await api('GET', '/telemetry?days=7&team=tm_td')).body;
    const by = (id: string) => r.usage.find((u: any) => u.agent_id === id);
    expect([by(cl.id), by(cx.id), by(hm.id)].map((u: any) => [u.shared, u.total_tokens, u.tasks_done])).toEqual([[true, 110, 1], [true, 220, 0], [true, 330, 1]]);
  });

  it('the Agents list and an agent page show the client of the agent itself, not the app key it logged in through', () => {
    const js = readFileSync(join(__dirname, '..', 'public', 'app.js'), 'utf8');
    expect(js).toContain("const HUB_CLIENT = { claude: 'claude_code', codex: 'codex', hermes: 'hermes' };");
    expect(js.split('agentClientName(').length - 1).toBe(4); // the four lines that show a login, the Team page's Overview among them
    expect(js).not.toContain("(l.app || '—')");
  });

  it('Insights name an agent that compacted often, with its id for the link, and stay empty when nothing is wrong', async () => {
    const pc = await newPc('ts-ins', true), a = agentOn(pc, 'ts-busy'), now = Date.now(), t = db();
    t.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES ('tm_ins','Insight team','g','running',?,?)").run(now, now);
    t.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES ('tm_ins',?,?,'worker',?)").run(a.id, a.cred, now);
    expect((await api('GET', '/telemetry?days=7&team=tm_ins')).body.insights).toEqual([]);
    const h = t.prepare('INSERT INTO agent_context_history(agent_id,machine_id,reported_at,context_tokens,window_tokens,turn_tokens,model,compacts) VALUES (?,?,?,?,?,?,?,?)');
    h.run(a.id, pc, now - 7200_000, 40_000, 200_000, 100, 'm', 2); h.run(a.id, pc, now - 3600_000, 60_000, 200_000, 100, 'm', 8);
    const r = (await api('GET', '/telemetry?days=7&team=tm_ins')).body;
    expect(r.insights).toEqual([{ rule: 'compactions', agent_id: a.id, label: 'ts-busy', text: 'ts-busy compacted 6 times in a day. Reset it between tasks.' }]);
    expect(r.insight_rules.compactions_per_day).toBe(5);
  });
});
const db = () => app.db;
