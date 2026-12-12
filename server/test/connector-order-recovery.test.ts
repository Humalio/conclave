import { mkdtempSync, mkdirSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';
import { recoverOrders } from '../scripts/recover-orders.mjs';
import { sendResult, flushOutbox, reconcileHeldOrders, pendingResults } from '../../deploy/client/connector/outbox.mjs';
import {
  beginExecution,
  executionStarted,
  finishExecution,
  wasHandled,
} from '../../deploy/client/connector/orders.mjs';

it('restores fetched and queued orders without repeating work on a rolled-back PC, then reconciles retained receipts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-receipts-'));
  const config = testConfig(join(root, 'original')),
    restored = testConfig(join(root, 'restored'));
  mkdirSync(config.vaultDir, { recursive: true });
  mkdirSync(restored.vaultDir, { recursive: true });
  mkdirSync(restored.dataDir, { recursive: true });
  const system = { kind: 'system' as const, id: null };
  let hub = await buildApp(config),
    closed = false;
  try {
    let url = await hub.fastify.listen({ host: '127.0.0.1', port: 0 });
    const pc = hub.keys.createMachine('test-pc', null, system);
    const auth = {
      authorization: 'Bearer ' + hub.keys.createAppKey({ machineId: pc.id, appName: 'claude-code' }, system).secret,
    };
    const request = async (_: unknown, method: string, path: string, opts: { body?: unknown }) => {
      const response = await fetch(url + path, {
        method,
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(opts.body),
      });
      return { status: response.status, json: await response.json() };
    };
    const ctx = { home: join(root, 'pc'), hubKey: 'fixture', auth, hub: {}, request };
    const now = Date.now();
    const checkoutOrder = 'pca_checkout_restore';
    hub.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,expires_at) VALUES(?,?,'restore','fetched','{}',?,?)")
      .run(checkoutOrder, pc.id, now, now + 86_400_000);
    const checkRestore = () => request(null, 'POST', '/connector/v1/orders/' + checkoutOrder + '/progress', {
      body: { note: 'Checking checkout progress.' },
    });
    expect(await checkRestore()).toMatchObject({ status: 200, json: { ok: true } });
    const ids = ['pca_acked', 'pca_offline', 'pca_unknown', 'pca_not_handed'];
    for (const id of ids)
      hub.db
        .prepare(
          "INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,expires_at) VALUES(?,?,'deliver',?,? ,?,?)",
        )
        .run(id, pc.id, id === ids[3] ? 'queued' : 'fetched', JSON.stringify({agent_id:'agent-synthetic',items:[{notice:'plan_request'}]}), now, now + 86_400_000);
    await hub.close();
    closed = true;
    cpSync(config.dbFile, restored.dbFile);
    hub = await buildApp(config);
    closed = false;
    url = await hub.fastify.listen({ host: '127.0.0.1', port: 0 });
    const effects = new Map<string, number>();
    for (const [index, id] of ids.slice(0, 2).entries()) {
      beginExecution(ctx.home, ctx.hubKey, id);
      effects.set(id, 1);
      await sendResult(index === 0 ? ctx : { ...ctx, request: async () => ({ status: 503 }) }, id, 'done', {
        code: 'open_session',
      });
      finishExecution(ctx.home, ctx.hubKey, id);
      expect(wasHandled(ctx.home, ctx.hubKey, id)).toBe(true);
    }
    const interrupted = ids[2]!;
    beginExecution(ctx.home, ctx.hubKey, interrupted);
    expect(executionStarted(ctx.home, ctx.hubKey, interrupted)).toBe(true);
    expect(pendingResults(ctx.home, ctx.hubKey).map(row=>row.id)).toEqual([ids[1]]);
    await hub.close();
    closed = true;
    const db = new DatabaseSync(restored.dbFile);
    try {
      expect(recoverOrders(db, 'hold')).toBe(5);
      expect(recoverOrders(db, 'hold')).toBe(0);
    } finally {
      db.close();
    }
    hub = await buildApp(restored);
    closed = false;
    url = await hub.fastify.listen({ host: '127.0.0.1', port: 0 });
    expect(await checkRestore()).toMatchObject({ status: 404 });
    expect(recoverOrders(hub.db, 'list').some(row => row.id === checkoutOrder)).toBe(true);
    expect(recoverOrders(hub.db, 'retire', checkoutOrder)).toBe(1);
    expect(await checkRestore()).toMatchObject({ status: 404 });
    const poll = async () => await (await fetch(url + '/connector/v1/orders', { headers: auth })).json();
    await reconcileHeldOrders({ ...ctx, home: join(root, 'empty-pc') });
    expect((await poll()).orders).toEqual([]);
    expect(recoverOrders(hub.db, 'list')).toHaveLength(4);
    const {cookie}=await adminLogin(url);
    const detail=await fetch(url+'/api/pcs/'+pc.id+'/actions',{headers:{cookie}});
    expect(detail.status).toBe(200);
    const consoleHeld=(await detail.json()).held_orders;
    expect(consoleHeld.map((row:{id:string})=>row.id).sort()).toEqual([...ids].sort());
    expect(consoleHeld[0]).not.toHaveProperty('payload');
    expect(consoleHeld[0]).not.toHaveProperty('result');
    await flushOutbox(ctx);
    await reconcileHeldOrders(ctx);
    await reconcileHeldOrders(ctx);
    for (const id of ids.slice(0, 2)) {
      const row = hub.db.prepare('select state,result from pc_actions where id=?').get(id)!;
      expect(row.state).toBe('done');
      expect(JSON.parse(String(row.result))).toMatchObject({ via: 'open_session' });
      expect(effects.get(id)).toBe(1);
    }
    expect(
      recoverOrders(hub.db, 'list')
        .map((r: { id: string }) => r.id)
        .sort(),
    ).toEqual(ids.slice(2).sort());
    expect(recoverOrders(hub.db, 'retire', interrupted)).toBe(1);
    expect((await poll()).orders).toEqual([]);
    expect(hub.db.prepare('select state from pc_actions where id=?').get(interrupted)?.state).toBe('expired');
  } finally {
    if (!closed) await hub.close();
  }
});
