/**
 * Audit, Calls and Files export (docs/operations.md, "Audit browsing"; D6.5): the hub walks the list's cursor and
 * streams up to 50,000 records a part, ending with a trailer (capped, next cursor); audit.export records the window and
 * the filters; the old /api/audit/export says when it stopped at its cap.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { EXPORT_CAP, exportScope, sendLogExport, type ExportDone, type ExportPage } from '../src/audit/list.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

/** A reply that keeps what is sent, so the stream can be read back. */
const fakeReply = () => {
  const sent: { body?: Readable; headers: Record<string, string>; type?: string } = { headers: {} };
  const reply = {
    type(t: string) { sent.type = t; return reply; },
    header(k: string, v: string) { sent.headers[k.toLowerCase()] = v; return reply; },
    send(body: Readable) { sent.body = body; return reply; },
  };
  return { reply, sent };
};
const text = async (body: Readable) => { let out = ''; for await (const chunk of body) out += chunk; return out; };
/** Pages of the given sizes, each pointing at the next; the last has no next. */
const pages = (sizes: number[]) => {
  const asked: { cursor: string | undefined; limit: number }[] = [];
  let id = 0;
  const read = async (cursor: string | undefined, limit: number): Promise<ExportPage> => {
    asked.push({ cursor, limit });
    const index = cursor ? Number(cursor.slice(1)) : 0;
    const rows = Array.from({ length: Math.min(sizes[index]!, limit) }, () => ({ value: { id: 'r' + ++id, created_at: 1 } }));
    return { rows, next: index + 1 < sizes.length ? 'p' + (index + 1) : null } as unknown as ExportPage;
  };
  return { read, asked };
};

describe('the export stream', () => {
  it('walks every page into one file and ends with a trailer that says it is complete', async () => {
    const { reply, sent } = fakeReply(), { read, asked } = pages([100, 100, 40]);
    let done: ExportDone | undefined;
    await sendLogExport(reply as never, 'calls', 'json', read, undefined, (d) => { done = d; });
    const file = JSON.parse(await text(sent.body!));
    expect(file.rows).toHaveLength(240);
    expect(file).toMatchObject({ capped: false, next: null });
    expect(asked.map((a) => a.cursor)).toEqual([undefined, 'p1', 'p2']);
    expect(done).toEqual({ rows: 240, capped: false, next: null, complete: true });
    expect(sent.headers['x-audit-next']).toBeUndefined();
  });

  it('ends a CSV part with a trailer line', async () => {
    const { reply, sent } = fakeReply(), { read } = pages([2]);
    await sendLogExport(reply as never, 'audit', 'csv', read, undefined, () => {});
    const lines = (await text(sent.body!)).trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toMatch(/^# capped: no; next: ?$/);
  });

  it('stops at the cap and gives the cursor of the next part', async () => {
    const sizes = Array.from({ length: EXPORT_CAP / 100 + 3 }, () => 100);
    const { reply, sent } = fakeReply(), { read, asked } = pages(sizes);
    let done: ExportDone | undefined;
    await sendLogExport(reply as never, 'files', 'csv', read, undefined, (d) => { done = d; });
    const lines = (await text(sent.body!)).trim().split('\n');
    expect(lines).toHaveLength(EXPORT_CAP + 2);
    expect(lines.at(-1)).toBe('# capped: yes; next: p' + EXPORT_CAP / 100);
    expect(asked).toHaveLength(EXPORT_CAP / 100);
    expect(done).toMatchObject({ rows: EXPORT_CAP, capped: true, next: 'p' + EXPORT_CAP / 100, complete: true });
  });

  it('starts from the cursor it is given, and refuses a format before anything is sent', async () => {
    const { reply } = fakeReply(), { read, asked } = pages([1, 1]);
    await sendLogExport(reply as never, 'calls', 'json', read, 'p1', () => {});
    expect(asked[0]!.cursor).toBe('p1');
    await expect(sendLogExport(fakeReply().reply as never, 'calls', 'xml', read, undefined, () => {})).rejects.toThrow('Choose JSON or CSV.');
  });

  it('records the window and the filters, not paging or format', () => {
    expect(exportScope({ from: '10', to: '20', agent: 'agent_a', result: 'failed', q: '', cursor: 'c', limit: '5', format: 'csv', paged: '1', fold: '0', tz: 'UTC' }))
      .toEqual({ from: 10, to: 20, filters: { agent: 'agent_a', result: 'failed' } });
    expect(exportScope({ agent: 'agent_a', q: 'sample invoice search', include: 'content' }))
      .toEqual({ from: null, to: null, filters: { agent: 'agent_a', search_used: true } });
  });
});

describe('the export routes', () => {
  let app: Awaited<ReturnType<typeof buildApp>>, root: string, cookie: string;
  const get = (url: string) => app.fastify.inject({ url, headers: { cookie } });
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-export-'));
    const config = testConfig(root);
    mkdirSync(config.vaultDir);
    app = await buildApp(config);
    const login = await app.fastify.inject({ method: 'POST', url: '/api/login', payload: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD } });
    cookie = login.cookies.map(({ name, value }) => name + '=' + value).join('; ');
  });
  afterAll(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });

  it('exports every call of the window in one part and records what was asked', async () => {
    const now = Date.now(), from = now - 3_600_000;
    const add = app.db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at,args_summary) VALUES (?,'agent_a','sample','error',1,?,'{}')`);
    app.db.exec('BEGIN');
    for (let i = 0; i < 230; i++) add.run('x-' + i, now - 1000 - i);
    app.db.exec('COMMIT');
    const reply = await get('/api/invocations/export?paged=1&fold=0&format=json&problems=0&agent=agent_a&from=' + from + '&to=' + now);
    expect(reply.statusCode).toBe(200);
    const file = reply.json();
    expect(file.rows).toHaveLength(230);
    expect(file).toMatchObject({ capped: false, next: null });
    const row = app.db.prepare("SELECT details FROM audit_events WHERE action='audit.export' ORDER BY id DESC LIMIT 1").get() as { details: string };
    expect(JSON.parse(row.details)).toMatchObject({ log: 'calls', format: 'json', from, to: now, filters: { agent: 'agent_a', problems: '0' }, rows: 230, capped: false, complete: true });
  });

  it('exports call metadata by default while retaining authorized in-console detail and auditing explicit content exports', async () => {
    const description = 'synthetic invoice description';
    const now = Date.now();
    app.db.prepare(`INSERT INTO tool_invocations(id,agent_id,tool,result,duration_ms,created_at,args_summary)
      VALUES ('privacy-call','agent_private_sample','task_create','ok',12,?,?)`).run(now, JSON.stringify({ description }));
    const filters = 'paged=1&fold=0&agent=agent_private_sample&from=' + (now - 1000) + '&to=' + now + '&q=' + encodeURIComponent(description);
    const path = '/api/invocations/export?' + filters;
    const latestExportAudit = () => {
      const { details } = app.db.prepare("SELECT details FROM audit_events WHERE action='audit.export' ORDER BY id DESC LIMIT 1").get() as { details: string };
      return JSON.parse(details);
    };

    const json = await get(path);
    expect(json.statusCode).toBe(200);
    expect(json.json().rows).toEqual([expect.objectContaining({ id: 'privacy-call', tool: 'task_create', duration_ms: 12 })]);
    expect(json.json().rows[0]).not.toHaveProperty('args_summary');
    expect(json.body).not.toContain(description);
    expect(latestExportAudit()).toMatchObject({ content_included: false, filters: { agent: 'agent_private_sample', search_used: true } });
    expect(JSON.stringify(latestExportAudit())).not.toContain(description);

    const csv = await get(path + '&format=csv');
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain('"privacy-call"');
    expect(csv.body).not.toContain('args_summary');
    expect(csv.body).not.toContain(description);

    const detail = await get('/api/invocations?' + filters);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().invocations[0].args_summary).toContain(description);

    const full = await get(path + '&include=content');
    expect(full.statusCode).toBe(200);
    expect(full.json().rows[0].args_summary).toContain(description);
    expect(latestExportAudit()).toMatchObject({ content_included: true, filters: { search_used: true } });
    expect(JSON.stringify(latestExportAudit())).not.toContain(description);

    const fullCsv = await get(path + '&include=content&format=csv');
    expect(fullCsv.statusCode).toBe(200);
    expect(fullCsv.body).toContain('args_summary');
    expect(fullCsv.body).toContain(description);
    expect((await get(path + '&include=everything')).statusCode).toBe(400);
  });

  it('says when the old audit export stopped at its cap', async () => {
    const add = app.db.prepare(`INSERT INTO audit_events(actor_kind,actor_id,action,target_id,details,created_at) VALUES ('system','sys','test.bulk',NULL,'{}',?)`);
    app.db.exec('BEGIN');
    for (let i = 0; i <= EXPORT_CAP; i++) add.run(1_000 + i);
    app.db.exec('COMMIT');
    const json = await get('/api/audit/export?format=json&from=1000&to=' + (1_000 + EXPORT_CAP));
    expect(json.headers['x-audit-capped']).toBe('yes');
    expect(json.json().capped).toBe(true);
    expect(json.json().events).toHaveLength(EXPORT_CAP);
    const csv = await get('/api/audit/export?format=csv&from=1000&to=' + (1_000 + EXPORT_CAP));
    expect(csv.body.trim().split('\n').at(-1)).toMatch(/^# capped: yes; the first 50,000 rows\./);
    const small = await get('/api/audit/export?format=json&from=1000&to=1010');
    expect(small.json()).toMatchObject({ capped: false });
    expect(small.headers['x-audit-capped']).toBe('no');
  }, 60_000);
});
