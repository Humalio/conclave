/**
 * Estimated cost this week in euros (docs/connector.md, "Estimated cost"): family prices, "not shared" without the PC's opt-in,
 * operator only; and Telemetry's move to Work as Usage (old links redirect). Static for the console.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';
import { priceOf, EUR_PER_USD } from '../src/connector/prices.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie = '', csrf = '';
const api = async (method: string, path: string) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf } });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const newPc = async (name: string, optIn: boolean) => {
  const m = app.keys.createMachine(name, null, sys);
  app.db.prepare('INSERT INTO connector_reports(machine_id,first_check_in_at,last_check_in_at,usage_opt_in) VALUES (?,?,?,?)').run(m.id, Date.now(), Date.now(), optIn ? 1 : 0);
  return m.id;
};
const agentOn = (pc: string, label: string) => {
  const a = app.keys.createAgent(label, null, sys);
  const k = app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys);
  return { id: a.id, cred: k.credential.id };
};

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahwc-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir, { vaultDir: join(dir, 'vault'), vaultScanSeconds: undefined, vaultWatch: undefined, maintenanceSeconds: undefined }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  ({ cookie, csrf } = await adminLogin(base));
});
afterAll(async () => { await app.close(); });

describe('price table', () => {
  it('prices a model by family and gives none to an unknown one', () => {
    expect(priceOf('claude-sonnet-4-5')).toMatchObject({ input: 3, output: 15 });
    expect(priceOf('Claude-Opus-4-1')!.output).toBe(75);
    expect(priceOf('gpt-x')).toBeNull();
    expect(priceOf('claude-sonnet-4-5', { 'claude-sonnet-4-5': { input: 1, output: 2 } })).toEqual({ input: 1, output: 2 });
  });
});

describe('estimated cost this week', () => {
  it('adds a team\'s shared agents in euros and says "not shared" for the rest', async () => {
    const on = await newPc('wc-on', true), off = await newPc('wc-off', false), a = agentOn(on, 'wc-a'), b = agentOn(off, 'wc-b'), c = agentOn(on, 'wc-c'), now = Date.now();
    const t = app.db;
    for (const [id, name, ms] of [['tm_wc', 'Cost team', [a, b]], ['tm_wc2', 'Off team', [b]]] as const) {
      t.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES (?,?,'g','running',?,?)").run(id, name, now, now);
      for (const x of ms) t.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES (?,?,?,'worker',?)").run(id, x.id, x.cred, now);
    }
    const day = new Date(now).toISOString().slice(0, 10), old = new Date(now - 20 * 86_400_000).toISOString().slice(0, 10);
    const use = t.prepare("INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,reported_at) VALUES (?,?,?,'claude_code',?,?,?,?,?,1,?)");
    use.run(on, day, a.id, 'claude-sonnet-4-5', 1_000_000, 100_000, 0, 0, now); // 3 + 1.5 = 4.5 USD
    use.run(on, old, a.id, 'claude-sonnet-4-5', 9_000_000, 0, 0, 0, now); // outside the week
    use.run(on, day, c.id, 'mystery-model', 5_000, 5_000, 0, 0, now); // no price
    use.run(off, day, b.id, 'claude-sonnet-4-5', 9_000_000, 9_000_000, 0, 0, now); // not shared: never counted
    const r = (await api('GET', '/usage/week-cost')).body;
    expect(r).toMatchObject({ currency: 'EUR', days: 7, eur_per_usd: EUR_PER_USD });
    // tokens are summed like the euros: input + output + cache, this week only, shared agents only (the old and the not-shared rows never count)
    expect(r.teams.tm_wc).toEqual({ shared: true, eur: Math.round(4.5 * EUR_PER_USD * 100) / 100, unpriced: false, tokens: { input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0, total: 1_100_000 }, agents_not_shared: 1 });
    expect(r.agents[a.id].tokens).toEqual({ input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0, total: 1_100_000 });
    expect(r.teams.tm_wc2).toEqual({ shared: false, why: 'not_shared' });
    expect(r.agents[b.id]).toEqual({ shared: false, why: 'not_shared' });
    expect(app.connector.weekCostOf([c.id])[c.id]).toMatchObject({ shared: true, eur: 0, unpriced: true, tokens: { total: 10_000 } }); // no price: euros 0, tokens still measured
  });
  it('adds the cache tokens to the total and a team sums its agents', async () => {
    const on = await newPc('wc-cache', true), a = agentOn(on, 'wc-d'), b = agentOn(on, 'wc-e'), now = Date.now(), day = new Date(now).toISOString().slice(0, 10);
    app.db.prepare("INSERT INTO teams(id,name,goal,status,created_at,updated_at) VALUES ('tm_wc3','Sum team','g','running',?,?)").run(now, now);
    for (const x of [a, b]) app.db.prepare("INSERT INTO team_members(team_id,agent_id,credential_id,role,joined_at) VALUES ('tm_wc3',?,?,'worker',?)").run(x.id, x.cred, now);
    const use = app.db.prepare("INSERT INTO connector_usage(machine_id,day,agent_id,client,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,sessions,reported_at) VALUES (?,?,?,'claude_code','mystery-model',?,?,?,?,1,?)");
    use.run(on, day, a.id, 100, 200, 300, 400, now); use.run(on, day, b.id, 1, 2, 3, 4, now);
    const r = (await api('GET', '/usage/week-cost')).body;
    expect(r.agents[a.id].tokens).toEqual({ input: 100, output: 200, cache_read: 300, cache_write: 400, total: 1000 });
    expect(r.teams.tm_wc3.tokens).toEqual({ input: 101, output: 202, cache_read: 303, cache_write: 404, total: 1010 });
    expect(r.teams.tm_wc3.eur).toBe(0);
  });
  it('is operator only', async () => {
    const r = await fetch(`${base}/api/usage/week-cost`);
    expect(r.status).toBeGreaterThanOrEqual(400);
  });
});

describe('the console shows tokens first and the euro estimate as a tooltip', () => {
  const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8');
  it('reads tokens this week, Usage not shared, and the euros only above €0.50', () => {
    expect(js).toContain('`${kTok(c.tokens.total)} tokens this week`');
    expect(js).toContain("'Usage not shared'");
    expect(js).not.toContain('Cost not shared');
    expect(js).toContain('c.eur > 0.5');
    expect(js).toContain('at list prices`');
    expect(js).toContain("sec('Usage this week'");
    expect(js).not.toContain("sec('Cost this week'");
    expect(js).toContain('Tokens are measured');
  });
  it('runs wcH as the console does: 1.3 M tokens at €0.00 shows no euros, a priced €4.20 is a tooltip', () => {
    const src = (n: string) => js.slice(js.indexOf(`const ${n} = `), js.indexOf('\n', js.indexOf(`const ${n} = `)));
    const kTok = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' M' : n >= 1e3 ? Math.round(n / 1e3) + ' k' : String(n));
    const esc = (x: unknown) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const { wcH, wcTip, wcHtml } = new Function('kTok', 'esc', `${src('wcNone')}
${src('wcH')}
${src('wcTip')}
${src('wcHtml')}
return { wcH, wcTip, wcHtml };`)(kTok, esc);
    const free = { shared: true, eur: 0, unpriced: false, tokens: { total: 1_300_000 } };
    expect(wcH(free)).toBe('1.3 M tokens this week');
    expect(wcHtml(free)).toBe('1.3 M tokens this week');
    expect(wcHtml({ shared: true, eur: 4.2, unpriced: false, tokens: { total: 1_300_000 } })).toBe('<span title="≈ €4.20 at list prices">1.3 M tokens this week</span>');
    expect(wcH({ shared: false, why: 'not_shared' })).toBe('Usage not shared');
    // No usage (0 tokens, nothing priced or unpriced): nothing to show, so the team page leaves the card out; any usage brings it back.
    expect(wcH({ shared: true, eur: 0, unpriced: false, tokens: { total: 0 } })).toBe('');
    expect(wcHtml({ shared: true, eur: 0, unpriced: false, tokens: { total: 0 } })).toBe('');
    expect(wcH({ shared: true, eur: 0, unpriced: true, tokens: { total: 0 } })).not.toBe('');
    expect(wcH({ shared: true, eur: 0.2, unpriced: false, tokens: { total: 0 } })).not.toBe('');
    expect(wcH({ shared: true, eur: 0, unpriced: false, tokens: { total: 5 } })).toBe('5 tokens this week');
  });
  it('the team page draws the Usage this week card when there is usage to show, as a button once the 30 days are read', () => {
    expect(js).toContain('${tmUseSec(WC?.teams[id], tUse)}');
    const i = js.indexOf('function tmUseSec('), body = js.slice(i, js.indexOf('\n}\n', i) + 3);
    const sec = new Function('wcHtml', 'wcInfo', 'sec', 'row', 'ic', 'raw', 'info', `${body}return tmUseSec;`)(
      (c?: { line: string }) => c?.line ?? '', () => 'how', (h: string, b: string, x: string) => `${h}|${b}|${x}`,
      (r: { title: string; attrs: Record<string, string> }) => `<button ${Object.keys(r.attrs)}>${r.title}</button>`, () => '', (h: string) => h, (t: string) => `(${t})`,
    ) as (c?: { line: string }, u?: { reported: boolean } | null) => string;
    expect(sec({ line: '5 tokens this week' }, { reported: true })).toBe('Usage this week|<button data-tmuse>5 tokens this week</button>|(how)');
    // Nothing this week, or the week not read: the 30 days stay reachable.
    expect(sec({ line: '' }, { reported: true })).toContain('<button data-tmuse>No tokens this week</button>');
    expect(sec(undefined, { reported: true })).toBe('Usage this week|<button data-tmuse>Last 30 days</button>|');
    // "Usage not shared" opens the dialog that says why; with the 30 days unread the line is plain text.
    expect(sec({ line: 'Usage not shared' }, { reported: false })).toContain('<button data-tmuse>');
    expect(sec({ line: '5 tokens this week' }, null)).toBe('Usage this week|<p class="meta">5 tokens this week</p>|(how)');
    expect(sec({ line: '' }, { reported: false })).toBe('');
    expect(sec(undefined, null)).toBe('');
  });
});

describe('Telemetry is Usage under Work', () => {
  const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8'), html = readFileSync(join(process.cwd(), 'public', 'index.html'), 'utf8');
  it('has a Usage tab in Work, none in Auditing, and old links redirect', () => {
    const work = html.slice(html.indexOf('id="agentsBar"'), html.indexOf('id="securityBar"')), audit = html.slice(html.indexOf('id="auditBar"'), html.indexOf('id="ctxBar"'));
    expect(work).toContain('data-go="usage"');
    expect(audit).not.toMatch(/telemetry/i);
    expect(js).toMatch(/telemetry: async \(\) => \['usage', ''\]/);
    expect(js).toContain("VIEWS.usage = (arg) => (arg === 'agents'");
  });
});
