/** bp_issue_act (the agent tool): the owning team's coordinator answers, names who an item waits on, or closes an open issue. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
type Res = { isError?: boolean; structuredContent?: any; content?: { text: string }[] };
type Call = (name: string, args?: Record<string, unknown>) => Promise<Res>;
let app: App, dir = '', adminId = '', base = '', appKey = '', pcId = '', operatorCookie = '';
let coordA = '', coordA2 = '', teamA = '', P = '';
let CA: Call, CA2: Call, WA: Call, CB: Call;
const opr = () => ({ kind: 'operator' as const, id: adminId });
const v = () => app.blueprint.project(P)!.version;
const put = (ops: Op[]) => app.blueprint.write(P, { version: v(), ops }, opr());
const text = (r: Res) => (r.content ?? []).map((c) => c.text).join('\n');
const errCode = (r: Res) => (r.isError ? /^(\w+)/.exec(text(r))?.[1] ?? 'error' : 'ok');
const ok = (r: Res) => { if (r.isError) throw new Error(text(r)); return r.structuredContent; };
const notices = (agent: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY seq').all(agent, kind) as { body: string }[]).map((r) => r.body);
const rev = (key: string) => app.blueprint.item(P, key)!.rev;
const status = (key: string) => app.blueprint.item(P, key)!.status;

async function session(secret: string): Promise<Call> {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const token = ((await c.callTool({ name: 'session_login', arguments: { session_key: secret } })) as Res).structuredContent.session_token;
  return async (name, args = {}) => (await c.callTool({ name, arguments: { session_token: token, ...args } })) as Res;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ahbp-iact-'));
  mkdirSync(join(dir, 'vault'));
  const config: Config = testConfig(dir);
  app = await buildApp(config);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  operatorCookie = cookie;
  adminId = (app.db.prepare('SELECT id FROM admin_users LIMIT 1').get() as { id: string }).id;
  pcId = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id;
  appKey = app.keys.createAppKey({ machineId: pcId, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
  const agent = (label: string, open = true) => {
    const a = app.keys.createAgent(label, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label }, sys);
    if (open) app.keys.setRules(k.credential.policy_id, [{ effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }], 'test', sys);
    return { id: a.id, cred: k.credential.id, secret: k.secret };
  };
  const ca = agent('coord-a'), ca2 = agent('coord-a2'), wa = agent('worker-a'), cb = agent('coord-b');
  coordA = ca.id; coordA2 = ca2.id;
  teamA = app.teams.create({ name: 'Signals Lab', goal: 'g', members: [
    { agent_id: ca.id, role: 'coordinator', credential_id: ca.cred },
    { agent_id: ca2.id, role: 'coordinator', credential_id: ca2.cred },
    { agent_id: wa.id, role: 'worker', credential_id: wa.cred }] }, sys).id;
  const teamB = app.teams.create({ name: 'Tern-9 Keepers', goal: 'g', members: [{ agent_id: cb.id, role: 'coordinator', credential_id: cb.cred }] }, sys).id;
  app.teams.start(teamA, sys); app.teams.start(teamB, sys);
  P = app.blueprint.ensureTeamProject(teamA).id;
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(P, teamB);
  put([
    { op: 'upsert', kind: 'module', key: 'FLD', title: 'Field model', team_id: teamA },
    { op: 'upsert', kind: 'issue', key: 'I1', title: 'Echo model v2 needs the raw extract', team_id: teamA },
    { op: 'upsert', kind: 'issue', key: 'I2', title: 'Coil heat drifts', team_id: teamA },
    { op: 'upsert', kind: 'issue', key: 'I3', title: 'Power supply noise', team_id: teamB },
    { op: 'upsert', kind: 'issue', key: 'I4', title: 'Duplicate of the heat item', team_id: teamA },
  ]);
  [CA, CA2, WA, CB] = await Promise.all([ca, ca2, wa, cb].map((x) => session(x.secret)));
});
afterAll(async () => { await app?.close(); });

describe('who may act through bp_issue_act', () => {
  it('the owning team\'s coordinator answers, and the other coordinator of the team is woken with the answer', async () => {
    const r = await CA('bp_issue_act', { key: 'I1', rev: rev('I1'), action: 'answer', text: 'Use the raw extract from May.' });
    expect(errCode(r)).toBe('ok');
    expect(ok(r)).toMatchObject({ key: 'I1', status: 'open', notified: 1 });
    expect(status('I1')).toBe('open');
    // The wake: the other coordinator gets the answer, with the item's key and title; the acting coordinator does not.
    expect(notices(coordA2, 'item_answered').join('\n')).toMatch(/The team's coordinator answered I1 .*Use the raw extract from May\./);
    expect(notices(coordA, 'item_answered')).toEqual([]);
    // History names the coordinator, not the operator.
    expect(app.blueprint.revisions(app.blueprint.item(P, 'I1')!.id)[0]!.change_note).toMatch(/Coordinator answer: Use the raw extract from May\. \(open until the team confirms\)/);
  });

  it('answers and closes as resolved when asked to', async () => {
    const r = await CA('bp_issue_act', { key: 'I1', rev: rev('I1'), action: 'answer', text: 'Done.', close: true });
    expect(errCode(r)).toBe('ok');
    expect(status('I1')).toBe('resolved');
  });

  it('a worker of the team is refused, and so is the coordinator of another team', async () => {
    expect(errCode(await WA('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'answer', text: 'x' }))).toBe('denied');
    expect(errCode(await CB('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'answer', text: 'x' }))).toBe('denied');
    expect(status('I2')).toBe('open');
    expect(notices(coordA2, 'item_answered').join('\n')).not.toMatch(/I2/);
  });

  it('asking the team is not an agent action: the tool takes no ask', async () => {
    const r = await CA('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'ask', text: 'anything' });
    expect(errCode(r)).not.toBe('ok');
  });
});

describe('the coordinator names who an item waits on, and closes it', () => {
  it('sets who it waits on, then clears it', async () => {
    expect(ok(await CA('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'waiting', text: 'Gestamp' }))).toMatchObject({ key: 'I2', status: 'open' });
    expect(app.blueprint.item(P, 'I2')!.fields['waiting_on']).toBe('Gestamp');
    expect(ok(await CA('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'waiting', text: '' }))).toMatchObject({ key: 'I2' });
    expect(app.blueprint.item(P, 'I2')!.fields['waiting_on']).toBeFalsy();
  });

  it('closes as won\'t fix with a reason kept in History, and the item leaves the open set', async () => {
    const r = await CA('bp_issue_act', { key: 'I2', rev: rev('I2'), action: 'close', how: 'wont_fix', reason: 'Out of scope for this release.' });
    expect(errCode(r)).toBe('ok');
    expect(status('I2')).toBe('resolved');
    expect(app.blueprint.item(P, 'I2')!.fields['closed_as']).toBe('wont_fix');
    expect(app.blueprint.revisions(app.blueprint.item(P, 'I2')!.id)[0]!.change_note).toBe("Closed as won't fix: Out of scope for this release.");
  });

  it('a duplicate close needs the item it duplicates, and any close needs a reason', async () => {
    expect(errCode(await CA('bp_issue_act', { key: 'I4', rev: rev('I4'), action: 'close', how: 'duplicate', reason: 'Same' }))).toBe('invalid_argument');
    expect(errCode(await CA('bp_issue_act', { key: 'I4', rev: rev('I4'), action: 'close', how: 'resolved' }))).toBe('invalid_argument');
    expect(status('I4')).toBe('open');
    expect(ok(await CA('bp_issue_act', { key: 'I4', rev: rev('I4'), action: 'close', how: 'duplicate', reason: 'Same as the power item', duplicate_of: 'I3' }))).toMatchObject({ key: 'I4', status: 'resolved' });
    expect(app.blueprint.revisions(app.blueprint.item(P, 'I4')!.id)[0]!.change_note).toBe('Closed as a duplicate of I3: Same as the power item');
  });
});
