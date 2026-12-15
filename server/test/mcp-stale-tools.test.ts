/**
 * A session whose tool list is out of date (docs/mcp.md, "When the list changes"): the digest changes when only a tool's
 * arguments change, so the connector tells the client; an array sent as JSON text is accepted for every tool; and a call
 * that still does not fit is refused in plain words, saying when the session's list is older than the tool.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';
import { readJsonText, argsError, forgetToolSchemaMarks, toolSchemaMark } from '../src/mcp/toolSchemas.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const sys = { kind: 'system' as const, id: null };
let app: App, base = '', appKey = '', token = '';

const rpc = async (method: string, params: Record<string, unknown>, session?: string) => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${appKey}`, ...(session ? { 'x-agent-hub-session': session } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return { digest: r.headers.get('x-agent-hub-tools'), body: (await r.json()) as any };
};
const call = async (name: string, args: Record<string, unknown>) => (await rpc('tools/call', { name, arguments: args }, token)).body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
/** Store a different fingerprint for a tool, as if the running hub had an older schema, and let the next request see it. */
const olderSchema = (tool: string) => {
  app.db.prepare("INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(`mcp_tool_schema:${tool}`, JSON.stringify({ hash: 'older', changed_at: 1 }));
  forgetToolSchemaMarks();
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahstale-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const { cookie, csrf } = await adminLogin(base);
  const pc = ((await (await fetch(`${base}/api/pcs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: JSON.stringify({ name: 'pc' }) })).json()) as any).pc.id as string;
  appKey = app.keys.createAppKey({ machineId: pc, appName: 'claude-code', maxLiveSessions: 20 }, sys).secret;
  const c = app.keys.createAgent('coord', null, sys), ck = app.keys.createSessionKey({ agentId: c.id, label: 'coord' }, sys);
  const w = app.keys.createAgent('worker', null, sys), wk = app.keys.createSessionKey({ agentId: w.id, label: 'worker' }, sys);
  const r = app.keys.createAgent('reviewer', null, sys), rk = app.keys.createSessionKey({ agentId: r.id, label: 'reviewer' }, sys);
  const team = app.teams.create({ name: 'Stale Lab', goal: 'g', members: [{ agent_id: c.id, role: 'coordinator', credential_id: ck.credential.id },
    { agent_id: w.id, role: 'worker', credential_id: wk.credential.id }, { agent_id: r.id, role: 'reviewer', credential_id: rk.credential.id }] }, sys).id;
  app.teams.start(team, sys);
  token = (await rpc('tools/call', { name: 'session_login', arguments: { session_key: wk.secret } })).body.result.structuredContent.session_token;
});
afterAll(async () => { await app?.close(); });

describe('a list or object sent as JSON text', () => {
  it('is read as that JSON for any tool, through the shared check', async () => {
    const r = await call('work_next', { wait_seconds: 0, kinds: '["task_assigned", "notice"]' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toBeTruthy();
  });

  it('only when the text is JSON of the right shape; other values are left as sent', () => {
    const shape = { kinds: z.array(z.enum(['a', 'b'])).optional(), note: z.string().optional(), opts: z.object({ x: z.number() }).optional() };
    expect(readJsonText(shape, { kinds: '["a"]', note: '["a"]', opts: '{"x": 1}' })).toEqual({ kinds: ['a'], note: '["a"]', opts: { x: 1 } });
    const bad = { kinds: '["c"]', opts: '{x: 1}' };
    expect(readJsonText(shape, bad)).toBe(bad);
    const same = { kinds: ['a'] };
    expect(readJsonText(shape, same)).toBe(same);
  });
});

describe('a call that does not fit', () => {
  it('names the field and the shape it needs, without the validator text', async () => {
    const r = await call('work_next', { wait_seconds: 0, kinds: 5 });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe('invalid_argument: The kinds field must be a list of one of: notice, review_requested, changes_requested, task_assigned, message, channel_offer, share_feedback, channel_event, not a number.');
    const s = await call('work_next', { wait_seconds: 'soon' });
    expect(s.content[0]!.text).toBe('invalid_argument: The wait_seconds field must be a number, not text.');
    expect(s.content[0]!.text).not.toMatch(/expected|received|Invalid arguments/i);
  });

  it('says the tool list is out of date when the tool changed after the session signed in', async () => {
    olderSchema('work_next');
    const r = await call('work_next', { wait_seconds: 'soon' });
    const when = new Date(toolSchemaMark('work_next')!.changed_at).toISOString().slice(0, 16).replace('T', ' ');
    expect(r.content[0]!.text).toBe(`invalid_argument: Your tool list is out of date: this tool changed at ${when} UTC. Start a new session to load it. The wait_seconds field must be a number, not text.`);
    // A tool that did not change keeps the plain field message.
    expect((await call('session_ack', { notice_seq: 'x' })).content[0]!.text).toBe('invalid_argument: The notice_seq field must be a number, not text.');
  });

  it('names the limit a size, value or format check hit', () => {
    const shape = { ops: z.array(z.string()).max(2), title: z.string().min(3), mode: z.enum(['fast', 'slow']), id: z.string().regex(/^t_/) };
    const args = { ops: ['a', 'b', 'c'], title: 'ab', mode: 'quick', id: 'x' };
    const r = z.object(shape).safeParse(args);
    expect(argsError('demo', shape, args, r.error!.issues, null))
      .toBe('The ops field takes at most 2 items. The title field takes at least 3 characters. The mode field must be one of: fast, slow. (1 more)');
    const one = z.object({ id: shape.id }).safeParse({ id: 'x' });
    expect(argsError('demo', shape, { id: 'x' }, one.error!.issues, null)).toBe('The id field is not in the expected format.');
  });

  it('words a missing field and a nested one', () => {
    const shape = { items: z.array(z.object({ path: z.string() })), title: z.string() };
    const r = z.object(shape).safeParse({ items: [{ path: 3 }] });
    expect(argsError('demo', shape, { items: [{ path: 3 }] }, r.error!.issues, null))
      .toBe('The items[0].path field is not in the shape demo expects: items must be a list of object. The title field is required: text.');
  });
});

describe('the digest the connector compares', () => {
  it('changes when a tool\'s arguments change, not only its name', async () => {
    const before = (await rpc('tools/list', {}, token)).digest;
    expect(before).toMatch(/^[0-9a-f]{16}$/);
    expect((await rpc('tools/list', {}, token)).digest).toBe(before);
    olderSchema('session_ack');
    app.db.prepare("DELETE FROM system_settings WHERE key='mcp_tool_schema:session_ack'").run();
    // The stored fingerprint is gone, so it is recorded again with the same hash: the digest is back to the same value.
    expect((await rpc('tools/list', {}, token)).digest).toBe(before);
    // A schema the running process sees differently (a deploy or a module load) gives a different digest.
    const mark = toolSchemaMark('session_ack')!;
    mark.hash = 'changedschema000';
    expect((await rpc('tools/list', {}, token)).digest).not.toBe(before);
  });
});
