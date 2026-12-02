/**
 * Transfer members to another PC or app, Soul only (docs/checkout.md §2.1, §5, §8): the same agents (no new agent row), no
 * agent-written handout, a render to the chosen PC with new keys; only the moving members are away; each member's old key
 * is suspended at confirm and revoked at its own accepted checkout_resume; cancel returns only the members that haven't
 * resumed; the only coordinator moves only with the whole team; the old PC gets a release order that waits while it is
 * offline and is cancelled by a later move back; old agents with no PC are listed and archived. Teams are onboarded the
 * real way over HTTP, as in checkout-keys.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import type { Config } from '../src/config.js';
import type { Credential } from '../src/keys/keys.js';
import type { Who } from '../src/teams/teams.js';
import { RESTORE_TEMPLATE, scanClean } from './restoreTemplate.js';
import { testConfig, adminLogin } from './hub.js';

let app: App, base: string, cookie = '', csrf = '', dir = '';
const sys = { kind: 'system' as const, id: null };
const REPO = { url: 'git@git.example.org:team/core.git', branch: 'develop' };

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const ob = async (method: string, path: string, o: { key?: string; body?: unknown; from?: string } = {}) => {
  if (method === 'POST' && path === '/pickup') scanClean(app.db, (o.body as { request_id?: unknown } | undefined)?.request_id);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (o.key) headers.authorization = `Bearer ${o.key}`;
  if (o.from) { headers['x-forwarded-for'] = o.from; headers['x-forwarded-proto'] = 'https'; }
  const r = await fetch(`${base}/onboard${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const text = await r.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};
const cn = async (method: string, path: string, key: string, body?: unknown) => {
  const r = await fetch(`${base}/connector/v1${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const nonce = () => `n${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(0, 24).padEnd(20, 'x');
let ipSeq = 1;
const freshIp = () => `10.9.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;
const enrol = async (code: string) => {
  const n = nonce(), from = freshIp();
  const e = await ob('POST', '/enrol', { body: { code, nonce: n }, from });
  if (e.status === 200) await ob('POST', '/enrol/confirm', { body: { nonce: n }, from });
  return e.body.app_key as string;
};
let seq = 0;
const pcOf = async () => {
  const add = await api('POST', '/pcs/add', { name: `move-pc-${++seq}` });
  expect(add.status, JSON.stringify(add.body)).toBe(200);
  return { pc: add.body.pc.id as string, key: await enrol(add.body.code) };
};
/** A PC, and a team of a coordinator and two workers onboarded from it (running, keys confirmed). */
const onboarded = async () => {
  const a = await pcOf();
  const n = ++seq;
  const f = await ob('POST', '/requests', { key: a.key, body: {
    kind: 'new_team', project: { name: `Moving ${n}`, existing: false }, team: { name: `Movers ${n}`, goal: 'Move the work.' },
    roles: [{ name: 'lead', team_role: 'coordinator', count: 1, job: 'Plans.' }, { name: 'dev', team_role: 'worker', count: 2, job: 'Builds.' }],
    prompt: 'a small team', client: { app: 'claude-code', os: 'linux' },
  } });
  expect(f.status, JSON.stringify(f.body)).toBe(200);
  expect((await api('POST', `/onboarding/${f.body.request_id}/approve`, { version: f.body.version })).status).toBe(200);
  const got = await collect(a.key, f.body.request_id);
  const teamId = (app.db.prepare('SELECT team_id FROM team_members WHERE agent_id=?').get(got[0]!.agent_id) as { team_id: string }).team_id;
  const role = (id: string) => app.teams.members(teamId).find((m) => m.agent_id === id)!.role;
  const lead = got.find((x) => role(x.agent_id) === 'coordinator')!;
  const devs = got.filter((x) => x !== lead);
  return { ...a, teamId, agents: got, lead, devs };
};
const collect = async (key: string, requestId: string) => {
  const p = await ob('POST', '/pickup', { key, body: { request_id: requestId } });
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const c = await ob('POST', '/pickup/confirm', { key, body: { pickup_id: p.body.pickup_id, written: p.body.agents.map((x: { session_var: string }) => x.session_var) } });
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  return p.body.agents as { agent_id: string; secret: string; session_var: string; folder: string }[];
};
const appCred = (secret: string): Credential => app.keys.verifyKey(secret, 'app_key');
const who = (agentId: string, teamId: string): Who => {
  const credId = app.teams.members(teamId).find((x) => x.agent_id === agentId)!.credential_id!;
  return { agentId, credId, tokenHash: 'test', rules: app.keys.rules(app.keys.credential(credId)!.policy_id), cap: [] };
};
/** A task the coordinator creates and assigns. */
const taskFor = (teamId: string, leadId: string, assignee: string, reviewer?: string) => {
  const lead = who(leadId, teamId);
  const t = app.teams.create_task(lead, { team_id: teamId, title: `Task ${++seq}`, operator_request: { source: 'test', start_now: true } });
  return app.teams.assign(lead, { task_id: t.id, agent_id: assignee, ...(reviewer ? { reviewer } : {}) });
};
const credOf = (secret: string) => app.db.prepare('SELECT id FROM credentials WHERE key_id=?').get(/^ah_ses_([a-z2-7]{12})_/.exec(secret)![1]!) as { id: string };
const err = (fn: () => unknown): string => { try { fn(); } catch (e) { return (e as { code: string }).code; } return 'ok'; };
const agentRows = () => (app.db.prepare('SELECT COUNT(*) n FROM agents').get() as { n: number }).n;
/** Every moved agent logs in on the target and resumes there, so the checkout is restored (the gate is not what this is about). */
const resumeAll = (targetKey: string, teamId: string, moved: { agent_id: string; secret: string }[]) => {
  const gate = app.teams.checkoutGate;
  app.teams.checkoutGate = () => app.teams.mustTeam(teamId);
  try {
    for (const a of moved) {
      app.keys.login(appCred(targetKey), a.secret);
      const credId = credOf(a.secret).id;
      const tok = app.db.prepare('SELECT token_hash FROM session_tokens WHERE session_credential_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(credId) as { token_hash: string };
      app.checkouts.resume({ agentId: a.agent_id, credId, tokenHash: tok.token_hash, rules: [], cap: [] });
    }
  } finally { app.teams.checkoutGate = gate; }
};
const releases = (pc: string) => app.db.prepare("SELECT id, state, payload, result FROM pc_actions WHERE machine_id=? AND kind='release' ORDER BY created_at").all(pc) as { id: string; state: string; payload: string; result: string | null }[];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahmove-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  const client = join(dir, 'client');
  mkdirSync(client);
  writeFileSync(join(client, 'agent-hub-headers.mjs'), 'export const helper = 1;\n');
  writeFileSync(join(client, 'setup.mjs'), 'export const setup = 1;\n');
  writeFileSync(join(client, 'onboarding-prompt.md'), 'Hub {{HUB_URL}} code {{ENROL_CODE}}\n');
  writeFileSync(join(client, 'restore-prompt.md'), RESTORE_TEMPLATE);
  const config: Config = testConfig(dir, { publicUrl: 'https://hub.test', clientDir: client, repoHosts: ['git.example.org'] });
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
const clients: Client[] = [];
type Res = { isError?: boolean; structuredContent?: any; content: { text: string }[] };
/** One MCP login with a session key through an app key, as an agent on that PC. */
async function mcpAs(appKey: string, secret: string) {
  const c = new Client({ name: 'claude-code', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  clients.push(c);
  const r = (await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as any;
  expect(r.isError, JSON.stringify(r.structuredContent)).toBeFalsy();
  const token = r.structuredContent.session_token as string;
  return async (name: string) => (await c.callTool({ name, arguments: { session_token: token } })) as unknown as Res;
}
afterAll(async () => { for (const c of clients) await c.close().catch(() => {}); await app.close(); rmSync(dir, { recursive: true, force: true }); });

const soul = (agentId: string, o: { provider?: string; profile?: string | null } = {}) => ({ agent_id: agentId, mode: 'soul', provider: o.provider ?? 'claude_code', ...(o.profile !== undefined ? { profile: o.profile } : {}) });
const away = (agentId: string) => (app.db.prepare('SELECT away_until FROM team_members WHERE agent_id=? AND removed_at IS NULL').get(agentId) as { away_until: number | null }).away_until;
const status = (secret: string) => app.keys.credential(credOf(secret).id)!.status;

describe('Transfer members, Soul only', () => {
  it('moves two of three members to PC B with their tasks, the rest keeps working, and each old key goes at its own resume', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const task = taskFor(s.teamId, s.lead.agent_id, d1!.agent_id);
    const before = agentRows();
    const notices = () => (app.db.prepare("SELECT COUNT(*) n FROM agent_notices WHERE kind='checkout_requested' AND agent_id IN (?,?)").get(d1!.agent_id, d2!.agent_id) as { n: number }).n;

    const sheet = await api('GET', `/teams/${s.teamId}/transfer`);
    expect(sheet.status, JSON.stringify(sheet.body)).toBe(200);
    expect(sheet.body.source).toMatchObject({ id: s.pc });
    expect(sheet.body.only_coordinator).toBe(s.lead.agent_id);
    expect(sheet.body.members).toHaveLength(3);
    expect(sheet.body.pcs).toEqual(expect.arrayContaining([expect.objectContaining({ id: s.pc, same_pc: true }), expect.objectContaining({ id: b.pc, same_pc: false })]));

    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id), soul(d2!.agent_id, { profile: 'work' })], repo: REPO });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const id = m.body.checkout.id as string;
    expect(app.checkouts.checkout(id)).toMatchObject({ status: 'rendered', mode: 'transfer', target_machine_id: b.pc, paused_team: 0 });
    expect(app.checkouts.handouts(id).map((h) => h.agent_id).sort()).toEqual([d1!.agent_id, d2!.agent_id].sort());
    expect(notices()).toBe(0); // nothing asked of the agents: no notice, no write_handout order
    expect(app.db.prepare("SELECT COUNT(*) n FROM pc_actions WHERE kind='deliver' AND order_reason='write_handout'").get()).toEqual({ n: 0 });
    const body = JSON.parse(app.checkouts.handouts(id)[0]!.body!);
    expect(body).toMatchObject({ built_by: 'hub', fresh: true, repo: { remote_name: 'origin', url: REPO.url }, checkpoint: { integration_branch: 'develop', fresh: true }, unmerged_work_on_source: true,
      provider_was: { provider: 'claude_code', permissions: 'default' } });
    // Only the moving members are away; the team keeps running.
    expect(app.teams.team(s.teamId)!.status).toBe('running');
    expect(away(d1!.agent_id)).toBeGreaterThan(Date.now());
    expect(away(s.lead.agent_id)).toBeNull();
    // The connector reads each member's account profile from the restore view.
    const view = await ob('GET', `/requests/${m.body.checkout.request_id}`, { key: b.key });
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    const agentsView = (view.body.checkout?.agents ?? []) as { agent_id: string; profile: string | null }[];
    expect(agentsView.find((a) => a.agent_id === d2!.agent_id)?.profile).toBe('work');
    expect(agentsView.find((a) => a.agent_id === d1!.agent_id)?.profile).toBeNull();

    const moved = await collect(b.key, m.body.checkout.request_id);
    expect(moved.map((x) => x.agent_id).sort()).toEqual([d1!.agent_id, d2!.agent_id].sort()); // the same ids
    expect(app.checkouts.checkout(id)!.status).toBe('restoring');
    // Restoring: a moving member's old key cannot log in, whether or not A is online (§5, suspended at confirm); the lead's can.
    expect(err(() => app.keys.login(appCred(s.key), d1!.secret))).toBe('suspended');
    expect(app.keys.login(appCred(s.key), s.lead.secret).token).toMatch(/^ah_tok_/);

    // The first member resumes: its old key goes now, the other's waits for its own resume (F3).
    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d1!.agent_id));
    expect(status(d1!.secret)).toBe('revoked');
    expect(status(d2!.secret)).toBe('active');
    expect(away(d1!.agent_id)).toBeNull();
    expect(app.checkouts.checkout(id)!.status).toBe('restoring');
    const r1 = releases(s.pc);
    expect(r1).toHaveLength(1);
    expect(JSON.parse(r1[0]!.payload).entries).toEqual([{ agent_id: d1!.agent_id, credential_id: credOf(d1!.secret).id, key_id: expect.any(String) }]);

    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d2!.agent_id));
    expect(app.checkouts.checkout(id)!.status).toBe('restored');
    expect(status(d2!.secret)).toBe('revoked');
    expect(status(s.lead.secret)).toBe('active');
    expect(agentRows()).toBe(before); // no new agent row
    expect(app.teams.task(task.id)).toMatchObject({ assignee_agent_id: d1!.agent_id, status: 'assigned' });
    // One release order on the old PC, with the second member added while it waited.
    const r2 = releases(s.pc);
    expect(r2).toHaveLength(1);
    expect(JSON.parse(r2[0]!.payload).entries.map((e: { agent_id: string }) => e.agent_id)).toEqual([d1!.agent_id, d2!.agent_id]);
  });

  it('during a transfer no member gets the checkpoint steps: a stayer, a member waiting to move and a resumed one', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id), soul(d2!.agent_id)], repo: REPO });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const id = m.body.checkout.id as string;
    const noSteps = (r: Res) => {
      const text = r.content.map((x) => x.text).join('\n');
      expect(text).not.toMatch(/Checkpoint steps|checkout_handout|Stop taking new work|is moving this team/);
      return text;
    };
    const lead = await mcpAs(s.key, s.lead.secret);
    const info = await lead('team_info');
    expect(info.isError).toBeFalsy();
    expect(noSteps(info)).toContain(`Transfer ${id}: the administrator is moving`);
    expect(info.structuredContent.teams[0].checkout).toMatch(/Nothing is asked of you: carry on with your work\.$/);
    expect((await lead('checkout_status')).content[0]!.text).toMatch(/No checkout for your team/);

    const moved = await collect(b.key, m.body.checkout.request_id);
    resumeAll(b.key, s.teamId, moved.filter((x) => x.agent_id === d1!.agent_id));
    expect(app.checkouts.checkout(id)!.status).toBe('restoring'); // d2 has not resumed yet
    const one = await mcpAs(b.key, moved.find((x) => x.agent_id === d1!.agent_id)!.secret);
    expect(noSteps(await one('team_info'))).toContain('Nothing is asked of you');
    const st = await one('checkout_status');
    expect(st.isError, JSON.stringify(st.structuredContent)).toBeFalsy();
    expect(st.structuredContent.steps).toBeNull();
    expect(noSteps(st)).not.toContain('null');
    expect(st.structuredContent.next).toMatch(/^You resumed on the target/);
    // The member still waiting to move is told nothing is asked of it here.
    expect(app.checkouts.transferLine(app.checkouts.checkout(id)!, d2!.agent_id)).toMatch(/moving you to another PC or app\. Nothing is asked of you here/);
    // A team checkout keeps its checkpoint steps (checkout-tools.test.ts covers them).
  });

  it('a second transfer takes each member\'s own PC: the one left on A joins B and A is cleaned; members on two PCs are refused together', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    const m1 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id)], repo: REPO });
    expect(m1.status, JSON.stringify(m1.body)).toBe(200);
    resumeAll(b.key, s.teamId, await collect(b.key, m1.body.checkout.request_id));
    expect(app.checkouts.checkout(m1.body.checkout.id)!.status).toBe('restored');
    // The sheet names each member's PC, and offers the repo as the POST takes it back.
    const sheet = await api('GET', `/teams/${s.teamId}/transfer`);
    const pcOfM = (id: string) => sheet.body.members.find((x: { agent_id: string }) => x.agent_id === id).pc?.id;
    expect([pcOfM(d1!.agent_id), pcOfM(d2!.agent_id), pcOfM(s.lead.agent_id)]).toEqual([b.pc, s.pc, s.pc]);
    expect(sheet.body.repo).toEqual({ url: REPO.url, branch: REPO.branch });
    // Members on A and B together: refused with who runs where.
    const mixed = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id, { provider: 'codex' }), soul(d2!.agent_id)] });
    expect(mixed.status).toBe(409);
    expect(mixed.body.error).toBe('mixed_sources');
    // The member still on A goes to B with the same app and account, and the repo exactly as the sheet sent it: not "same place".
    const m2 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d2!.agent_id)], repo: sheet.body.repo });
    expect(m2.status, JSON.stringify(m2.body)).toBe(200);
    expect(app.checkouts.checkout(m2.body.checkout.id)).toMatchObject({ source_machine_id: s.pc, target_machine_id: b.pc });
    resumeAll(b.key, s.teamId, await collect(b.key, m2.body.checkout.request_id));
    // Both clean-ups are on A, where the two members came from; none on B.
    expect(releases(s.pc).flatMap((r) => JSON.parse(r.payload).entries.map((e: { agent_id: string }) => e.agent_id)).sort()).toEqual([d1!.agent_id, d2!.agent_id].sort());
    expect(releases(b.pc)).toHaveLength(0);
    // A member on B with only a new app stays on B: a folder beside the old one, same OS user.
    const m3 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id, { provider: 'codex' })] });
    expect(m3.status, JSON.stringify(m3.body)).toBe(200);
    expect(JSON.parse(app.checkouts.checkout(m3.body.checkout.id)!.choices!)).toMatchObject({ target: 'same_user', machine_id: b.pc });
    // Its same app and account on B again is "same place".
    expect((await api('POST', `/checkouts/${m3.body.checkout.id}/cancel`, { force: true })).status).toBe(200);
    expect((await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id)] })).body.error).toBe('same_place');
  });

  it('every coordinator ticked while others stay is refused', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d2 = s.devs[1]!;
    app.db.prepare("UPDATE team_members SET role='coordinator' WHERE team_id=? AND agent_id=?").run(s.teamId, s.devs[0]!.agent_id);
    const r = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(s.lead.agent_id), soul(s.devs[0]!.agent_id)] });
    expect(r.body.error).toBe('only_coordinator');
    expect((await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(s.lead.agent_id), soul(d2.agent_id)] })).status).toBe(200);
  });

  it('a team spread over two PCs: the only coordinator moves with everyone on its PC, the team pauses, and its old PC is cleaned', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    // d1 goes to B first; the coordinator alone is still refused while d2 stays beside it on A, naming d2.
    const m1 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id)] });
    expect(m1.status, JSON.stringify(m1.body)).toBe(200);
    resumeAll(b.key, s.teamId, await collect(b.key, m1.body.checkout.request_id));
    const alone = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(s.lead.agent_id)] });
    expect(alone.body.error).toBe('only_coordinator');
    expect(alone.body.message).toContain(d2!.label);
    // d2 follows; now the coordinator, the last one on A, moves: the team pauses for it instead of marking it away.
    const m2 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d2!.agent_id)] });
    expect(m2.status, JSON.stringify(m2.body)).toBe(200);
    resumeAll(b.key, s.teamId, await collect(b.key, m2.body.checkout.request_id));
    const m3 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(s.lead.agent_id)] });
    expect(m3.status, JSON.stringify(m3.body)).toBe(200);
    expect(app.checkouts.checkout(m3.body.checkout.id)).toMatchObject({ source_machine_id: s.pc, target_machine_id: b.pc });
    expect(app.teams.team(s.teamId)!.status).toBe('paused');
    expect(app.teams.members(s.teamId).find((m) => m.agent_id === s.lead.agent_id)!.away_until ?? null).toBeNull();
    resumeAll(b.key, s.teamId, await collect(b.key, m3.body.checkout.request_id));
    expect(app.checkouts.checkout(m3.body.checkout.id)!.status).toBe('restored');
    expect(app.teams.team(s.teamId)!.status).toBe('running');
    // A is cleaned of all three; B of none.
    expect(releases(s.pc).flatMap((r) => JSON.parse(r.payload).entries.map((e: { agent_id: string }) => e.agent_id)).sort()).toEqual([d1!.agent_id, d2!.agent_id, s.lead.agent_id].sort());
    expect(releases(b.pc)).toHaveLength(0);
  });

  it('cancel after one of three resumed returns the other two with their old tokens; the resumed one stays moved', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const toks = s.agents.map((a) => app.keys.login(appCred(s.key), a.secret).token);
    // Every member ticked: the whole team moves and pauses (F5), the coordinator with it.
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: s.agents.map((a) => soul(a.agent_id)) });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(app.teams.team(s.teamId)!.status).toBe('paused');
    expect(JSON.parse(app.checkouts.handouts(m.body.checkout.id)[0]!.body!).repo).toBeUndefined(); // no repo named: empty folders
    const moved = await collect(b.key, m.body.checkout.request_id);
    for (const t of toks) expect(err(() => app.keys.resolveToken(appCred(s.key), t))).toBe('key_inactive');
    const first = moved.find((x) => x.agent_id === s.devs[0]!.agent_id)!;
    resumeAll(b.key, s.teamId, [first]);
    const keysBefore = (app.db.prepare('SELECT COUNT(*) n FROM credentials').get() as { n: number }).n;
    expect((await api('POST', `/checkouts/${m.body.checkout.id}/cancel`, { force: true })).status).toBe(200);
    // The two that hadn't resumed are back on A with their old tokens; the resumed one stays on B.
    s.agents.forEach((a, i) => {
      if (a.agent_id === first.agent_id) { expect(status(a.secret)).toBe('revoked'); expect(err(() => app.keys.resolveToken(appCred(s.key), toks[i]!))).not.toBe('ok'); }
      else expect(err(() => app.keys.resolveToken(appCred(s.key), toks[i]!))).toBe('ok');
    });
    expect(app.keys.credential(credOf(first.secret).id)!.status).toBe('active');
    expect((app.db.prepare('SELECT COUNT(*) n FROM credentials').get() as { n: number }).n).toBe(keysBefore);
    expect(app.teams.team(s.teamId)!.status).toBe('running');
    // Those back on A are told in a transfer's words (no checkpoint was made); the resumed one is told nothing.
    const ended = (id: string) => app.db.prepare("SELECT body FROM agent_notices WHERE agent_id=? AND kind='checkout_ended'").all(id) as { body: string }[];
    expect(ended(first.agent_id)).toHaveLength(0);
    for (const a of s.agents.filter((x) => x.agent_id !== first.agent_id)) {
      expect(ended(a.agent_id).map((n) => n.body)).toEqual([expect.stringContaining('You stay on this PC with your old key. Carry on in this folder.')]);
      expect(ended(a.agent_id)[0]!.body).not.toContain('checkpoint');
    }
    // Only the resumed one's old PC entry is queued.
    expect(releases(s.pc).flatMap((r) => JSON.parse(r.payload).entries.map((e: { agent_id: string }) => e.agent_id))).toEqual([first.agent_id]);
  });

  it('to the same PC with another app: a new key and a folder beside the old one, and no release order', async () => {
    const s = await onboarded();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: s.pc, members: [soul(d1.agent_id, { provider: 'codex' })] });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    const c = app.checkouts.checkout(m.body.checkout.id)!;
    expect(JSON.parse(c.choices!)).toMatchObject({ target: 'same_user', rotate_agent_keys: true, agents: { [d1.agent_id]: { provider: 'codex' } } });
    const slot = app.db.prepare("SELECT folder FROM onboarding_slots WHERE request_id=? AND agent_id=?").get(c.request_id, d1.agent_id) as { folder: string };
    expect(slot.folder).toBe(`${d1.folder}-codex`);
    const moved = await collect(s.key, c.request_id!);
    resumeAll(s.key, s.teamId, moved);
    expect(app.checkouts.checkout(c.id)!.status).toBe('restored');
    expect(status(d1.secret)).toBe('revoked');
    expect(releases(s.pc)).toHaveLength(0);
    // The notes the restore reported (an account the PC lacks) show on the checkout, as plain lines.
    app.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,result,created_at,created_by,expires_at) VALUES ('pca_note1',?,'restore','done',?,?,?,'test',?)")
      .run(s.pc, JSON.stringify({ checkout_id: c.id }), JSON.stringify({ start_lines: [], notes: ["Dev: work isn't an account for that app on this PC, so it uses the default account."] }), Date.now(), Date.now() + 60_000);
    expect((await api('GET', `/checkouts/${c.id}`)).body.checkout).toMatchObject({ mode: 'transfer', restore_notes: ["Dev: work isn't an account for that app on this PC, so it uses the default account."] });
    // Database clean-up: Remove PC and the Finished items rule reach the transfer's member rows and may remove them.
    const h = app.maintenance.health!, sys = { kind: 'system' as const, id: null };
    expect(h.pcPreview(s.pc).refusals.join(' ')).not.toMatch(/checkout_members/);
    app.db.prepare('UPDATE checkouts SET updated_at=? WHERE id=?').run(Date.now() - 400 * 86_400_000, c.id);
    h.setRule('finished', { enabled: true }, sys);
    const p = h.preview('finished');
    expect(p.refused).toBeNull();
    expect(p.tables).toEqual(expect.arrayContaining([{ table: 'checkout_members', rows: 1 }]));
    await h.run('finished', sys, { previewTotal: p.total });
    expect(app.db.prepare('SELECT COUNT(*) n FROM checkout_members WHERE checkout_id=?').get(c.id)).toEqual({ n: 0 });
  });

  it('refuses the only coordinator alone, the same app and account on the same PC, Soul and data, a non-member and an off-list host', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const post = (body: unknown) => api('POST', `/teams/${s.teamId}/transfer`, body);
    expect((await post({ machine_id: b.pc, members: [soul(s.lead.agent_id), soul(s.devs[0]!.agent_id)] })).body.error).toBe('only_coordinator');
    expect((await post({ machine_id: s.pc, members: [soul(s.devs[0]!.agent_id)] })).body.error).toBe('same_place');
    expect((await post({ machine_id: b.pc, members: [{ ...soul(s.devs[0]!.agent_id), mode: 'soul_data' }] })).body.error).toBe('source_offline');
    expect((await post({ machine_id: b.pc, members: [soul('agent_not_here')] })).body.error).toBe('invalid_argument');
    expect((await post({ machine_id: b.pc, members: [soul(s.devs[0]!.agent_id)], repo: { url: 'https://evil.example/x.git', branch: 'main' } })).body.error).toBe('repo_host_not_allowed');
    expect(app.checkouts.openFor(s.teamId)).toBeNull();
    expect(app.teams.team(s.teamId)!.status).toBe('running');
    expect(away(s.devs[0]!.agent_id)).toBeNull();
    expect(app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='checkout.start_refused' AND target_id=?").get(s.teamId)).toEqual({ n: 5 });
  });

  it('runs with PC A offline; the release waits on A until it comes back, never expires, and only a connector that takes it is handed it', async () => {
    const s = await onboarded();
    const b = await pcOf();
    // A checked in once, long ago, on a connector too old for release.
    expect((await cn('POST', '/check-in', s.key, { version: '1.0.5' })).status).toBe(200);
    app.db.prepare('UPDATE connector_reports SET last_check_in_at=? WHERE machine_id=?').run(Date.now() - 86_400_000, s.pc);
    expect((await api('GET', `/teams/${s.teamId}/transfer`)).body.source).toMatchObject({ online: false });
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: s.devs.map((d) => soul(d.agent_id)), repo: REPO });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    resumeAll(b.key, s.teamId, await collect(b.key, m.body.checkout.request_id));
    expect(app.checkouts.checkout(m.body.checkout.id)!.status).toBe('restored');
    // Days later: still queued, not expired.
    const realNow = Date.now;
    Date.now = () => realNow() + 30 * 86_400_000;
    try { app.connector.tick(); } finally { Date.now = realNow; }
    expect(releases(s.pc)[0]!.state).toBe('queued');
    expect((await cn('GET', '/orders', s.key)).body.orders?.some((o: { kind: string }) => o.kind === 'release') ?? false).toBe(false); // 1.0.5 is too old
    // A comes back on a connector that takes it: fetched, then the typed result is stored.
    expect((await cn('POST', '/check-in', s.key, { version: '1.0.6' })).status).toBe(200);
    const o = (await cn('GET', '/orders', s.key)).body.orders.find((x: { kind: string }) => x.kind === 'release');
    expect(o.payload.entries).toHaveLength(2);
    const [x, y] = o.payload.entries as { agent_id: string }[];
    const rep = await cn('POST', `/orders/${o.id}/result`, s.key, { state: 'done', result: { removed: [x!.agent_id, 'agent-someone-else'], kept: [{ agent_id: y!.agent_id, reason: 'unmerged_work' }, { agent_id: y!.agent_id, reason: 'made up' }] } });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const done = releases(s.pc)[0]!;
    expect(done.state).toBe('done');
    expect(JSON.parse(done.result!)).toEqual({ removed: [x!.agent_id], kept: [{ agent_id: y!.agent_id, reason: 'unmerged_work' }] });
    expect((await api('GET', `/checkouts/${m.body.checkout.id}`)).body.checkout.releases[0]).toMatchObject({ kind: 'release', state: 'done' });
  });

  it('a transfer back to A before A came online cancels the old release, so the new folders on A survive', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const d1 = s.devs[0]!;
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1.agent_id)], repo: REPO });
    resumeAll(b.key, s.teamId, await collect(b.key, m.body.checkout.request_id));
    expect(releases(s.pc)[0]!.state).toBe('queued');
    const back = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: s.pc, members: [soul(d1.agent_id)], repo: REPO });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(releases(s.pc)[0]).toMatchObject({ state: 'expired' });
    expect(JSON.parse(releases(s.pc)[0]!.result!).reason).toMatch(/later move to this PC/);
  });

  it('a member whose key is tied to no PC shows "PC unknown", is never put on the team\'s PC, and moves Soul only', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const [d1, d2] = s.devs;
    app.db.prepare('UPDATE credentials SET bound_machine_id=NULL WHERE agent_id=?').run(d1!.agent_id);
    expect(app.checkouts.memberMachine(s.teamId, d1!.agent_id)).toBeNull();
    // The sheet: no PC for it (the console shows "PC unknown"), and Soul and data greyed with the reason.
    const sheet = await api('GET', `/teams/${s.teamId}/transfer`);
    const row = sheet.body.members.find((x: { agent_id: string }) => x.agent_id === d1!.agent_id);
    expect(row.pc).toBeNull();
    expect(row.data).toMatch(/^PC unknown: .*Soul only moves it\.$/);
    expect(sheet.body.members.find((x: { agent_id: string }) => x.agent_id === d2!.agent_id).pc.id).toBe(s.pc);
    // With a member of a known PC: refused, naming the unknown PC. Soul and data: refused with the same reason.
    const mixed = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id), soul(d2!.agent_id)] });
    expect(mixed.body.error).toBe('mixed_sources');
    expect(mixed.body.message).toContain('an unknown PC');
    const data = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [{ ...soul(d1!.agent_id), mode: 'soul_data' }] });
    expect(data.status).toBe(409);
    expect(data.body.error).toBe('pc_unknown');
    expect(data.body.message).toContain(d1!.label);
    // Soul only moves it, with no source PC recorded and nothing cleaned up on the team's PC.
    const m = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id)] });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(app.checkouts.checkout(m.body.checkout.id)!.source_machine_id).toBeNull();
    resumeAll(b.key, s.teamId, await collect(b.key, m.body.checkout.request_id));
    expect(app.checkouts.checkout(m.body.checkout.id)!.status).toBe('restored');
    expect(releases(s.pc)).toHaveLength(0);
    expect(app.checkouts.memberMachine(s.teamId, d1!.agent_id)).toBe(b.pc);
  });

  it('Check out team on a team spread over two PCs records each member\'s own PC and cleans each old copy up where it ran', async () => {
    const s = await onboarded();
    const b = await pcOf();
    const c = await pcOf();
    const [d1, d2] = s.devs;
    const m1 = await api('POST', `/teams/${s.teamId}/transfer`, { machine_id: b.pc, members: [soul(d1!.agent_id)] });
    expect(m1.status, JSON.stringify(m1.body)).toBe(200);
    resumeAll(b.key, s.teamId, await collect(b.key, m1.body.checkout.request_id));
    // d1 runs on B, the coordinator and d2 on A: each handout records its member's PC.
    const co = await api('POST', `/teams/${s.teamId}/checkout`);
    expect(co.status, JSON.stringify(co.body)).toBe(200);
    const id = co.body.checkout.id as string;
    expect(Object.fromEntries(app.checkouts.handouts(id).map((h) => [h.agent_id, h.source_machine_id]))).toEqual({ [d1!.agent_id]: b.pc, [d2!.agent_id]: s.pc, [s.lead.agent_id]: s.pc });
    const none = { worktrees: [], unmerged_branches: [], uncommitted_files: [], build_output: [], scratch: [], processes: [] };
    const clean = { integration_branch: 'integration/core', integration_head: 'a'.repeat(40), merge_commits: [], worktrees_left: 0, clean: true, leftover_check: none };
    for (const [i, a] of [s.lead, d1!, d2!].entries()) {
      app.checkouts.checkpointing(a.agent_id);
      app.checkouts.merged(a.agent_id, clean);
      app.checkouts.write(a.agent_id, { folder: `core-${i}`, repo: { remote_name: 'origin', url: REPO.url } });
    }
    const r = await api('POST', `/checkouts/${id}/render`, { target: 'other_pc', machine_id: c.pc, rotate_agent_keys: true, accept_unmerged_work: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    resumeAll(c.key, s.teamId, await collect(c.key, app.checkouts.checkout(id)!.request_id!));
    // One clean-up per old PC, each naming only the members that ran there.
    const on = (pc: string) => releases(pc).filter((x) => JSON.parse(x.payload).checkout_id === id).flatMap((x) => JSON.parse(x.payload).entries.map((e: { agent_id: string }) => e.agent_id)).sort();
    expect(on(b.pc)).toEqual([d1!.agent_id]);
    expect(on(s.pc)).toEqual([d2!.agent_id, s.lead.agent_id].sort());
    expect(on(c.pc)).toEqual([]);
  });

  it('Check out team with a member whose PC is unknown queues no clean-up for it on the team’s PC', async () => {
    const s = await onboarded();
    const c = await pcOf();
    const [d1, d2] = s.devs;
    app.db.prepare('UPDATE credentials SET bound_machine_id=NULL WHERE agent_id=?').run(d1!.agent_id);
    const co = await api('POST', `/teams/${s.teamId}/checkout`);
    expect(co.status, JSON.stringify(co.body)).toBe(200);
    const id = co.body.checkout.id as string;
    expect(app.checkouts.checkout(id)!.source_machine_id).toBe(s.pc);
    expect(Object.fromEntries(app.checkouts.handouts(id).map((h) => [h.agent_id, h.source_machine_id]))).toEqual({ [d1!.agent_id]: null, [d2!.agent_id]: s.pc, [s.lead.agent_id]: s.pc });
    const none = { worktrees: [], unmerged_branches: [], uncommitted_files: [], build_output: [], scratch: [], processes: [] };
    const clean = { integration_branch: 'integration/core', integration_head: 'a'.repeat(40), merge_commits: [], worktrees_left: 0, clean: true, leftover_check: none };
    for (const [i, a] of [s.lead, d1!, d2!].entries()) {
      app.checkouts.checkpointing(a.agent_id);
      app.checkouts.merged(a.agent_id, clean);
      app.checkouts.write(a.agent_id, { folder: `core-${i}`, repo: { remote_name: 'origin', url: REPO.url } });
    }
    const r = await api('POST', `/checkouts/${id}/render`, { target: 'other_pc', machine_id: c.pc, rotate_agent_keys: true, accept_unmerged_work: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    resumeAll(c.key, s.teamId, await collect(c.key, app.checkouts.checkout(id)!.request_id!));
    // The team's PC cleans up only the members that ran there; the one whose PC is unknown is never cleaned up there.
    const on = (pc: string) => releases(pc).filter((x) => JSON.parse(x.payload).checkout_id === id).flatMap((x) => JSON.parse(x.payload).entries.map((e: { agent_id: string }) => e.agent_id)).sort();
    expect(on(s.pc)).toEqual([d2!.agent_id, s.lead.agent_id].sort());
    expect(on(c.pc)).toEqual([]);
  });
});

describe('old agents with no PC', () => {
  it('lists only the operator\'s agents with no live key, no open work and nothing waiting, and archives them after a re-check', async () => {
    const s = await onboarded();
    const member = (label: string, o: { revoke?: boolean; role?: string } = {}) => {
      const a = app.keys.createAgent(label, null, sys);
      const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
      app.teams.addMember(s.teamId, { agent_id: a.id, role: o.role ?? 'worker', credential_id: k.credential.id }, sys);
      if (o.revoke !== false) app.keys.setStatus(k.credential.id, 'revoked', 'test', sys);
      return a.id;
    };
    const old1 = member('Old dev 1'), old2 = member('Old dev 2');
    const live = member('Unbound live key', { revoke: false });
    const busy = member('Busy reviewer', { role: 'reviewer' });
    taskFor(s.teamId, s.agents[0]!.agent_id, s.agents[1]!.agent_id, busy);
    const waiting = member('Recruit waiting');
    const r = app.db.prepare("SELECT * FROM onboarding_requests WHERE team_id=? LIMIT 1").get(s.teamId) as { app_credential_id: string; machine_id: string };
    app.db.prepare("INSERT INTO onboarding_requests(id,app_credential_id,machine_id,kind,state,body,team_id,filed_at,updated_at,waiting_since,handover) VALUES ('obr_recruitwait',?,?,'add_agents','approved','{}',?,?,?,?,'recruit')")
      .run(r.app_credential_id, r.machine_id, s.teamId, Date.now(), Date.now(), Date.now());
    app.db.prepare("INSERT INTO onboarding_slots(id,request_id,slot,agent_id,role,team_role,label,session_var,folder,ceiling,status,created_at) VALUES ('obs_recruitwait','obr_recruitwait','dev',?,'dev','worker','Recruit waiting','CNV_X_SESSION_KEY','recruit','[]','waiting',?)")
      .run(waiting, Date.now());
    const other = member('Someone else\'s');
    const u = app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string };
    app.db.prepare("INSERT INTO admin_users(id,username,status,created_at,password_hash) SELECT 'usr_other','other','active',?,password_hash FROM admin_users WHERE id=?").run(Date.now(), u.id);
    // Only an account module keeps agent owners: on core alone the other person's agent is the operator's, and so stale.
    if (HAS_ACCOUNT_PROVIDER) { app.db.prepare("INSERT INTO user_accounts(user_id,role) VALUES ('usr_other','member')").run(); app.users.setAgentOwner(other, 'usr_other'); }

    const list = await api('GET', `/teams/${s.teamId}/stale-agents`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.agents.map((a: { id: string }) => a.id).sort()).toEqual([old1, old2, ...(HAS_ACCOUNT_PROVIDER ? [] : [other])].sort());
    expect([live, busy, waiting, ...(HAS_ACCOUNT_PROVIDER ? [other] : []), ...s.agents.map((a) => a.agent_id)].some((x) => list.body.agents.some((a: { id: string }) => a.id === x))).toBe(false);

    // One that stopped being stale refuses the whole call.
    const ref = await api('POST', `/teams/${s.teamId}/stale-agents/remove`, { agent_ids: [old1, live] });
    expect(ref.status).toBe(409);
    expect(ref.body).toMatchObject({ error: 'not_stale', agents: [live] });
    expect(app.keys.agent(old1)!.status).not.toBe('archived');

    const ok = await api('POST', `/teams/${s.teamId}/stale-agents/remove`, { agent_ids: [old1, old2] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.removed.map((a: { label: string }) => a.label).sort()).toEqual(['Old dev 1', 'Old dev 2']);
    for (const id of [old1, old2]) expect(app.keys.agent(id)!.status).toBe('archived');
    expect(app.teams.members(s.teamId).some((m) => m.agent_id === old1)).toBe(false);
    expect((await api('GET', `/teams/${s.teamId}/stale-agents`)).body.agents.map((a: { id: string }) => a.id)).toEqual(HAS_ACCOUNT_PROVIDER ? [] : [other]);
    expect(app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='team.stale_removed' AND target_id=?").get(s.teamId)).toEqual({ n: 1 });
  });
});
