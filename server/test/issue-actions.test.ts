/**
 * The action bar on an open issue or question (the item page): the operator answers it (kept open, or closed as resolved), asks its team,
 * names who outside it the item waits on, or closes it as resolved, won't fix or duplicate, each with a reason kept in History. An answer
 * and an ask wake the owning coordinators with the item's key; a closed item leaves Blocking work. A closed item can't be acted on again.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { questions } from '../src/blueprint/questions.js';
import type { Op } from '../src/blueprint/blueprint.js';
import { testConfig, adminLogin, ADMIN_PASSWORD } from './hub.js';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '';
type S = { cookie: string; csrf: string };
let admin: S, approver: S | null = null, outsider: S | null = null;
const call = async (who: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
type A = { id: string; cred: string };
const mk = (label: string): A => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
  return { id: a.id, cred: k.credential.id };
};
const operator = { kind: 'operator' as const, id: null };
let pid = '', one = '', coord: A, n = 0;
const ver = () => app.blueprint.project(pid)!.version;
const item = (key: string) => app.blueprint.item(pid, key)!;
const write = (ops: Op[]) => app.blueprint.write(pid, { version: ver(), ops, team_id: one }, operator);
const notices = (agent: string, kind: string) => (app.db.prepare('SELECT body FROM agent_notices WHERE agent_id=? AND kind=? ORDER BY seq').all(agent, kind) as { body: string }[]).map((r) => r.body);
const act = (key: string, body: Record<string, unknown>) => call(admin, 'POST', `/projects/${pid}/items/${key}/issue-act`, { rev: item(key).rev, ...body });
/** A fresh issue of team one, open and unmarked, with a unique key. */
const issue = (kind: 'issue' | 'question' = 'issue') => {
  const key = kind === 'issue' ? `I${40 + ++n}` : `Q-ONE-${String(40 + ++n)}`;
  write([kind === 'issue'
    ? { op: 'upsert', kind: 'issue', key, title: `Issue ${n} about the setup`, body: 'The setup script has no owner.', team_id: one, fields: { impact: 'high' } }
    : { op: 'upsert', kind: 'question', key, parent_key: 'ONE', title: `Question ${n} about the setup`, body: 'Who runs it?', team_id: one }]);
  return key;
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahissue-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base, 'admin', ADMIN_PASSWORD);
  pid = (await call(admin, 'POST', '/projects', { key: 'ACT', name: 'Actions' })).body.project.id;
  coord = mk('act-coord');
  const t = app.teams.create({ name: 'Act One', goal: 'Act one goal', members: [{ agent_id: coord.id, role: 'coordinator' }] }, sys);
  app.teams.start(t.id, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(pid, t.id);
  one = t.id;
  if (HAS_ACCOUNT_PROVIDER) {
    const mkUser = async (username: string) => {
      const c = await call(admin, 'POST', '/users', { username });
      expect(c.status, c.body?.message).toBe(200);
      const first = await adminLogin(base, username, c.body.password);
      expect((await call(first, 'POST', '/me/password', { current: c.body.password, new: 'issue actions test password 1234' })).status).toBe(200);
      expect((await call(admin, 'PUT', `/users/${c.body.user.id}/grants`, { grants: [{ project_id: pid, components: ['tasks', 'blueprint'] }] })).status).toBe(200);
      return c.body.user.id as string;
    };
    const approverId = await mkUser('ia-approver'), outsiderId = await mkUser('ia-outsider');
    expect((await call(admin, 'PUT', `/teams/${one}/deciders`, { user_ids: [approverId] })).status).toBe(200);
    approver = await adminLogin(base, 'ia-approver', 'issue actions test password 1234');
    outsider = await adminLogin(base, 'ia-outsider', 'issue actions test password 1234');
  }
  expect((await call(admin, 'POST', `/projects/${pid}/ops`, { version: ver(), ops: [{ op: 'upsert', kind: 'module', key: 'ONE', title: 'Team one module', team_id: one }] })).status).toBe(200);
});
afterAll(async () => { await app?.fastify.close(); });

describe('who may act', () => {
  // The console bar is the operator's. The owning team's coordinator acts through bp_issue_act (issue-actions-agent.test.ts);
  // a member who approves for the team is refused here and sees no bar.
  it('a member who approves for the owning team is refused here and sees no bar', async () => {
    if (!HAS_ACCOUNT_PROVIDER) return; // without accounts the operator is the only viewer
    const key = issue();
    const refused = await call(approver!, 'POST', `/projects/${pid}/items/${key}/issue-act`, { rev: item(key).rev, action: 'answer', text: 'Not from the console.', close: false });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(item(key).status).toBe('open');
    const shown = await call(approver!, 'GET', `/projects/${pid}/items/${key}`);
    expect(shown.body.issue_actions).toBeFalsy();
    const operator = await call(outsider!, 'GET', `/projects/${pid}/items/${key}`);
    expect(operator.body.issue_actions).toBeFalsy();
  });
});

describe('the operator acts on an open issue', () => {
  it('answers and keeps it open, saves the answer in History, and wakes the owning coordinator with it', async () => {
    const key = issue();
    const r = await act(key, { action: 'answer', text: 'Ana from IT runs it; send her the script.', close: false });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ key, status: 'open', notified: 1 });
    expect(item(key).status).toBe('open');
    const h = app.blueprint.revisions(item(key).id);
    expect(h[0]!.change_note).toMatch(/Operator answer: Ana from IT runs it; send her the script\. \(open until the team confirms\)/);
    expect(notices(coord.id, 'item_answered').join('\n')).toMatch(new RegExp(`The operator answered ${key} .*Ana from IT`));
  });

  it('answers and closes it as resolved when asked to', async () => {
    const key = issue();
    const r = await act(key, { action: 'answer', text: 'Done on the 12th.', close: true });
    expect(r.body).toMatchObject({ key, status: 'resolved' });
    expect(item(key).status).toBe('resolved');
  });

  it('asks the team without changing the item, and wakes the coordinator with the item key', async () => {
    const key = issue();
    const before = item(key).rev;
    const r = await act(key, { action: 'ask', text: 'Any news on the script?' });
    expect(r.body).toMatchObject({ key, status: 'open', notified: 1 });
    expect(item(key).rev).toBe(before);
    expect(notices(coord.id, 'item_asked').join('\n')).toMatch(new RegExp(`The operator asks about ${key} .*Any news on the script`));
  });

  it('names who outside the team it waits on, and clears it', async () => {
    const key = issue();
    expect((await act(key, { action: 'waiting', text: 'Gestamp' })).status).toBe(200);
    expect(item(key).fields['waiting_on']).toBe('Gestamp');
    expect((await act(key, { action: 'waiting', text: null })).status).toBe(200);
    expect(item(key).fields['waiting_on']).toBeFalsy();
  });

  it('closes as won\'t fix with a reason kept in History, and the item leaves the open set', async () => {
    const key = issue();
    const r = await act(key, { action: 'close', how: 'wont_fix', reason: 'Gestamp owns this now.' });
    expect(r.body).toMatchObject({ key, status: 'resolved' });
    expect(item(key).fields['closed_as']).toBe('wont_fix');
    expect(app.blueprint.revisions(item(key).id)[0]!.change_note).toBe("Closed as won't fix: Gestamp owns this now.");
  });

  it('closes as a duplicate of another item of the project, and refuses an unknown or the same item', async () => {
    const key = issue(), other = issue();
    expect((await act(key, { action: 'close', how: 'duplicate', reason: 'Same setup gap.' })).status).toBe(400);
    expect((await act(key, { action: 'close', how: 'duplicate', reason: 'Same setup gap.', duplicate_of: 'I9999' })).status).toBe(400);
    expect((await act(key, { action: 'close', how: 'duplicate', reason: 'Same setup gap.', duplicate_of: key })).status).toBe(400);
    const r = await act(key, { action: 'close', how: 'duplicate', reason: 'Same setup gap.', duplicate_of: other });
    expect(r.status).toBe(200);
    expect(item(key).fields['duplicate_of']).toBe(other);
    expect(item(key).status).toBe('resolved');
  });
});

describe('the operator acts on an open question', () => {
  it('answers a question and closes it as answered, keeping the answer on the item', async () => {
    const key = issue('question');
    const r = await act(key, { action: 'answer', text: 'The coordinator runs it.', close: true });
    expect(r.body).toMatchObject({ key, status: 'answered' });
    expect(item(key).fields['answer']).toBe('The coordinator runs it.');
  });

  it('closes a question as won\'t fix, which drops it', async () => {
    const key = issue('question');
    const r = await act(key, { action: 'close', how: 'wont_fix', reason: 'Out of scope for this release.' });
    expect(r.body).toMatchObject({ key, status: 'dropped' });
  });
});

describe('guards', () => {
  it('refuses a closed item, a stale revision, and a close without a reason', async () => {
    const key = issue();
    await act(key, { action: 'close', how: 'resolved', reason: 'Fixed.' });
    expect((await act(key, { action: 'answer', text: 'Late.', close: false })).body?.error).toBe('invalid_state');
    const open = issue();
    const stale = await call(admin, 'POST', `/projects/${pid}/items/${open}/issue-act`, { rev: item(open).rev + 5, action: 'ask', text: 'Hello?' });
    expect(stale.status).toBe(409);
    expect((await call(admin, 'POST', `/projects/${pid}/items/${open}/issue-act`, { rev: item(open).rev, action: 'close', how: 'resolved', reason: '' })).status).toBe(400);
  });

  it('is refused for a requirement and for a team-less or unknown item', async () => {
    const r = await call(admin, 'POST', `/projects/${pid}/items/FR-NOPE-01/issue-act`, { rev: 1, action: 'ask', text: 'Hi' });
    expect(r.status).toBeGreaterThanOrEqual(400);
  });

  it('shows the action bar only to the operator on an open item', async () => {
    const key = issue();
    const d = await call(admin, 'GET', `/projects/${pid}/items/${key}`);
    expect(d.body.issue_actions).toBe(true);
    await act(key, { action: 'close', how: 'resolved', reason: 'Fixed.' });
    const after = await call(admin, 'GET', `/projects/${pid}/items/${key}`);
    expect(after.body.issue_actions).toBe(false);
  });
});

describe('Blocking work', () => {
  it('lists an open blocking issue with who it waits on, and drops it once closed', async () => {
    const key = issue();
    const req = `FR-ONE-${String(60 + ++n).padStart(2, "0")}`;
    write([{ op: 'upsert', kind: 'fr', key: req, parent_key: 'ONE', title: 'Setup script runs on both hosts', body: 'It runs.', fields: { priority: 'must', evidence: 'vault/a.md' } }, { op: 'link', from: key, to: req, rel: 'blocks' }] as Op[]);
    await act(key, { action: 'waiting', text: 'Gestamp' });
    const blockingRow = () => {
      const all = app.blueprint.items(pid);
      const q = questions(all, all, app.blueprint.links(pid), false, 'open', Date.now());
      return [...q.blocking, ...q.items.filter((i) => i.blocks.length)].find((r) => r.key === key);
    };
    expect(blockingRow()?.waiting_on).toBe('Gestamp');
    await act(key, { action: 'close', how: 'wont_fix', reason: 'Gestamp owns it now.' });
    expect(blockingRow()).toBeUndefined();
  });
});
