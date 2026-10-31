/**
 * Every transfer between two PCs ends, as done, failed, closed or expired (docs/transfers.md): only progress restarts its
 * time limit, a side that keeps being refused ends it, both agents are told once, and the receiving PC is told to delete
 * the partial file.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { ENDED_WHY, MAX_REFUSALS, PC_IDLE_MS } from '../src/channels/channels.js';
import { testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
const HOUR = 3600_000;
let app: App, base = '';
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahexp-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  // Every PC here has a connector, with /work approved for what it saves.
  app.channels.connectorPc = () => true;
  (app.setup as unknown as { approvedFolders: () => string[] }).approvedFolders = () => ['/work'];
});
afterAll(async () => { await app.close(); });

const side = (label: string) => {
  const agent = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: agent.id, label }, sys);
  const pc = app.keys.createMachine(`${label}-pc`, null, sys);
  const ak = app.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, sys);
  app.keys.setRules(k.credential.policy_id, [
    { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:*' }, { effect: 'allow', actions: ['channel.use'], resource: 'channel:*' },
    { effect: 'allow', actions: ['channel.open', 'channel.accept'], resource: 'agent:*' },
  ], 'test', sys);
  return { agent, k, pc, ak };
};
/** An accepted PC-to-PC transfer from a new sender to a new receiver. */
const transfer = (label: string) => {
  const A = side(`${label}-from`), B = side(`${label}-to`);
  const c = app.channels.open({
    from: { agentId: A.agent.id, credId: A.k.credential.id, machineId: A.pc.id, appId: A.ak.credential.id }, openedWith: 'channel_open',
    targetKind: 'agent', target: B.agent.id, toAgentId: B.agent.id, direction: 'send', mode: 'bridge', fromLocalPath: '/work/out', framing: 'tar', purpose: label,
  });
  app.channels.accept(B.agent.id, B.k.credential.id, B.pc.id, c.id, '/work/in');
  const id = c.id;
  return {
    A, B, id,
    row: () => app.channels.get(id)!,
    put: (offset: number, bytes: Buffer, total: number) => app.channels.put(A.pc.id, id, offset, bytes, total),
    take: (offset: number) => app.channels.get_chunk(B.pc.id, id, offset),
    done: (role: 'send' | 'receive', o: { sha256?: string; committed?: boolean }) => app.channels.done(role === 'send' ? A.pc.id : B.pc.id, id, role, o),
    /** Time passes: the transfer's deadline comes this much closer, then the hub sweeps. */
    pass: (ms: number) => { app.db.prepare('UPDATE data_channels SET expires_at=expires_at-? WHERE id=?').run(ms, id); app.channels.sweep(); },
    /** How often each side was told that the transfer ended this way. */
    told: (status: string) => [A, B].map((s) => (app.db.prepare("SELECT COUNT(*) n FROM work_items WHERE agent_id=? AND kind='channel_event' AND ref_id=?").get(s.agent.id, `${id}#${status}`) as { n: number }).n),
  };
};
const data = Buffer.from('eight by');
const sha = `sha256:${createHash('sha256').update(data).digest('hex')}`;

describe('a PC-to-PC transfer that gets no further expires', () => {
  it('with the receiver offline, after a day: asking and reporting again keep nothing open, both are told once and the relay is freed', async () => {
    const t = transfer('exp-offline');
    const before = app.channels.buffered;
    expect((await t.put(0, data, data.length)).status).toBe(200);
    await t.done('send', { sha256: sha });
    expect(t.row().expires_at).toBeGreaterThan(Date.now() + PC_IDLE_MS - 60_000);
    // 23 hours on, still waiting. The sender asks and reports again; that is not progress.
    t.pass(23 * HOUR);
    const left = t.row().expires_at;
    expect(app.channels.state(t.A.pc.id, t.id, 'send').status).toBe(200);
    expect(app.channels.state(t.B.pc.id, t.id, 'receive').status).toBe(200);
    await t.done('send', { sha256: sha });
    expect(t.row()).toMatchObject({ status: 'open', expires_at: left });
    t.pass(2 * HOUR);
    expect(t.row()).toMatchObject({ status: 'expired', failure_reason: 'idle' });
    expect(app.channels.view(t.row()).result).toEqual({ message: ENDED_WHY.idle });
    expect(app.channels.buffered).toBe(before);
    app.channels.sweep();
    expect(await t.done('send', { sha256: sha })).toMatchObject({ body: { status: 'expired', failure_reason: 'idle' } });
    expect(t.told('expired')).toEqual([1, 1]);
    // The receiving PC is told, so its connector deletes the partial file; the sending PC has none.
    expect(app.channels.endedFor(t.B.pc.id)).toEqual([{ channel_id: t.id, framing: 'tar', save_to: '/work/in' }]);
    expect(app.channels.endedFor(t.A.pc.id)).toEqual([]);
  });

  it('a sender told to wait because the relay is full does not restart the day', async () => {
    const t = transfer('exp-full');
    const cap = app.channels.cfg.bufferBytes;
    app.channels.cfg.bufferBytes = 4;
    try {
      expect((await t.put(0, data.subarray(0, 4), data.length)).status).toBe(200);
      t.pass(HOUR);
      const left = t.row().expires_at;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const waiting = t.put(4, data.subarray(4), data.length);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await waiting).toMatchObject({ status: 429, body: { error: 'backpressure' } });
      expect(t.row()).toMatchObject({ status: 'open', expires_at: left });
    } finally { vi.useRealTimers(); app.channels.cfg.bufferBytes = cap; }
    t.pass(PC_IDLE_MS);
    expect(t.row()).toMatchObject({ status: 'expired', failure_reason: 'idle' });
  });
});

describe('a side that keeps failing ends the transfer as failed', () => {
  it('a sender at the wrong offset: progress starts the count again, and the 50th refusal in a row ends it', async () => {
    const t = transfer('fail-send');
    const wrong = async (n: number) => { for (let i = 0; i < n; i++) await t.put(2, data, data.length + 2); };
    await wrong(MAX_REFUSALS - 1);
    expect(t.row().status).toBe('open');
    expect((await t.put(0, data, data.length + 2)).status).toBe(200);
    await wrong(MAX_REFUSALS - 1);
    expect(t.row().status).toBe('open');
    await wrong(1);
    expect(t.row()).toMatchObject({ status: 'failed', failure_reason: 'repeated_failures' });
    expect(app.channels.view(t.row()).result).toEqual({ role: 'send', error: 'offset', message: ENDED_WHY.repeated_failures });
    expect(t.told('failed')).toEqual([1, 1]);
    expect((await t.put(8, data, data.length + 2)).status).toBe(410);
    expect(app.channels.endedFor(t.B.pc.id).map((e) => e.channel_id)).toEqual([t.id]);
  });

  it('a receiver that lost its partial file asks for bytes the relay no longer holds, over and over', async () => {
    const t = transfer('fail-receive');
    await t.put(0, data, data.length);
    expect(await t.take(data.length)).toMatchObject({ status: 200, eof: true });
    for (let i = 0; i < MAX_REFUSALS; i++) expect(await t.take(0)).toMatchObject({ status: 410, body: { reason: 'offset_not_buffered' } });
    expect(t.row()).toMatchObject({ status: 'failed', failure_reason: 'repeated_failures' });
    expect(app.channels.view(t.row()).result).toMatchObject({ role: 'receive' });
    expect(t.told('failed')).toEqual([1, 1]);
  });
});

describe('a transfer that works, or is cancelled', () => {
  it('a normal transfer, with one refused call on the way, ends as done and names nothing to delete', async () => {
    const t = transfer('ok');
    await t.put(0, data.subarray(0, 4), data.length);
    expect((await t.put(0, data, data.length)).status).toBe(409);
    await t.put(4, data.subarray(4), data.length);
    expect((await t.take(0)).data).toEqual(data.subarray(0, 4));
    expect((await t.take(4)).data).toEqual(data.subarray(4));
    expect((await t.take(data.length)).eof).toBe(true);
    await t.done('send', { sha256: sha });
    await t.done('receive', { sha256: sha });
    await t.done('receive', { committed: true });
    expect(t.row()).toMatchObject({ status: 'done', failure_reason: null });
    expect(t.told('done')).toEqual([1, 1]);
    expect(app.channels.endedFor(t.B.pc.id)).toEqual([]);
  });

  it('either side can cancel, and the receiving PC reads it in its poll for a week', async () => {
    const bySender = transfer('cancel-a'), byReceiver = transfer('cancel-b');
    app.channels.close(bySender.A.agent.id, bySender.id);
    app.channels.close(byReceiver.B.agent.id, byReceiver.id);
    expect(bySender.row()).toMatchObject({ status: 'closed', failure_reason: 'closed_by_sender' });
    expect(byReceiver.row()).toMatchObject({ status: 'closed', failure_reason: 'closed_by_peer' });
    expect(bySender.told('closed')).toEqual([1, 1]);
    const poll = async (key: string) => (await (await fetch(`${base}/bridge/poll`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ wait_s: 0 }) })).json()) as Record<string, unknown>;
    expect((await poll(bySender.B.ak.secret)).ended).toEqual([{ channel_id: bySender.id, framing: 'tar', save_to: '/work/in' }]);
    expect(await poll(bySender.A.ak.secret)).not.toHaveProperty('ended');
    app.db.prepare('UPDATE data_channels SET finished_at=? WHERE id=?').run(Date.now() - 8 * 24 * HOUR, bySender.id);
    expect(await poll(bySender.B.ak.secret)).not.toHaveProperty('ended');
  });
});
