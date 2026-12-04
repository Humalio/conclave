/**
 * Operator console, a team's way of working (docs/dashboard-ux.md, "Way of working"; docs/team-dynamics.md): the board menu, the
 * switch sheet, the editor of a project's own copies and the Standby badge. The console's code runs from app.js against a real hub
 * over the admin API; the page itself is a stand-in that keeps each element's markup and listeners.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { testConfig, adminLogin } from './hub.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const between = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); expect(a, from).toBeGreaterThan(-1); expect(b, to).toBeGreaterThan(a); return js.slice(a, b); };
const block = between('/* ==== Way of working ==== */', '/* ==== end of way of working ==== */');

// ───── the hub ─────
const sys = { kind: 'system' as const, id: null };
let app: App, base: string, admin: { cookie: string; csrf: string };
let inFlight = 0;
const sent: { method: string; path: string; body?: any }[] = [];
/* The console's own api(): the answer, or an error with the hub's sentence. */
const api = async (path: string, method = 'GET', body?: unknown): Promise<any> => {
  inFlight++;
  sent.push({ method, path, ...(body === undefined ? {} : { body }) });
  try {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin.cookie, 'x-csrf-token': admin.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as any;
    if (!r.ok) throw Object.assign(new Error(j.message || j.error || String(r.status)), { status: r.status, code: j.error, errors: j.errors || j.details?.errors });
    return j;
  } finally { inFlight--; }
};
const settle = async () => { for (let i = 0, quiet = 0; i < 2000 && quiet < 3; i++) { await new Promise((r) => setTimeout(r, 2)); quiet = inFlight ? 0 : quiet + 1; } };

// ───── a page that keeps markup and listeners ─────
type Listener = (e: any) => any;
interface El { sel: string; innerHTML: string; textContent: string; hidden: boolean; disabled: boolean; dataset: Record<string, string>; on: Record<string, Listener[]>; fire: (type: string, target?: any) => Promise<unknown>; [k: string]: any }
const el = (sel: string): El => {
  const e: El = {
    sel, innerHTML: '', textContent: '', hidden: false, disabled: false, dataset: {}, on: {}, attrs: {} as Record<string, string>,
    addEventListener(type: string, f: Listener) { (e.on[type] ||= []).push(f); },
    setAttribute(k: string, v: string) { e.attrs[k] = v; }, removeAttribute(k: string) { delete e.attrs[k]; }, focus() {}, closest() { return { classList: { add: (c: string) => { e.marked = c; }, remove() {} } }; }, scrollIntoView(o?: { block?: string }) { e.scrolled = o?.block; }, insertAdjacentHTML(_: string, html: string) { e.added = (e.added || '') + html; },
    fire: async (type: string, target?: any) => { await Promise.all((e.on[type] || []).map((f) => f({ target, preventDefault() {}, key: target?.key }))); await settle(); },
  };
  return e;
};
interface Sheet { title: string; html: string; cls: string; isConnected: boolean; guard?: () => boolean; els: Map<string, El>; values: Record<string, string> }
const sheets: Sheet[] = [], toasts: string[] = [];
const sheet = () => sheets.at(-1)!;
const at = (sel: string) => { const s = sheet(); if (!s.els.has(sel)) s.els.set(sel, el(sel)); return s.els.get(sel)!; };
const ENTITIES: Record<string, string> = { '&#39;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const decode = (s: string) => s.replace(/&(#39|quot|lt|gt|amp);/g, (m) => ENTITIES[m]!);
/* The editor's fields as the browser would show them, read from its markup; `values` is what the test typed or chose since. */
const fields = (html: string): Record<string, { kind: 'seg' | 'switch' | 'input'; value: string }> => {
  const out: Record<string, { kind: 'seg' | 'switch' | 'input'; value: string }> = {};
  for (const m of html.matchAll(/<div class="seg" role="group" aria-label="[^"]*" data-f="([^"]+)">(.*?)<\/div>/g)) out[m[1]!] = { kind: 'seg', value: /class="on"[^>]*data-v="([^"]*)"/.exec(m[2]!)?.[1] ?? '' };
  for (const m of html.matchAll(/<button [^>]*class="switch[^>]*aria-checked="(true|false)"[^>]*data-f="([^"]+)"/g)) out[m[2]!] = { kind: 'switch', value: m[1]! };
  for (const m of html.matchAll(/<select class="sel" data-f="([^"]+)"[^>]*>(.*?)<\/select>/g)) out[m[1]!] = { kind: 'input', value: /value="([^"]*)" selected/.exec(m[2]!)?.[1] ?? /value="([^"]*)"/.exec(m[2]!)![1]! };
  for (const m of html.matchAll(/<input [^>]*data-f="([^"]+)"[^>]*>/g)) out[m[1]!] = { kind: 'input', value: decode(/value="([^"]*)"/.exec(m[0])?.[1] ?? '') };
  for (const m of html.matchAll(/<textarea [^>]*data-f="([^"]+)"[^>]*>([^<]*)<\/textarea>/g)) out[m[1]!] = { kind: 'input', value: decode(m[2]!) };
  return out;
};
const fieldEls = () => Object.entries(fields(sheet().html)).map(([f, x]) => {
  const value = sheet().values[f] ?? x.value;
  return { dataset: { f }, value, kind: x.kind, matches: (s: string) => s === `.${x.kind}`, getAttribute: () => value };
});

// ───── the console's code ─────
const stubs: Record<string, unknown> = {
  api, post: (p: string, b?: unknown) => api(p, 'POST', b),
  $: (sel: string, root?: any) => (sel === 'button.on' ? { dataset: { v: root.value } } : at(sel)),
  $$: (sel: string) => (sel === '[data-f]' ? fieldEls() : []),
  openSheet: (o: { title: string; html: string; cls: string }) => { sheets.forEach((s) => (s.isConnected = false)); const s: any = { ...o, isConnected: true, els: new Map(), values: {} }; sheets.push(s); return s; },
  closeSheet: () => { sheet().isConnected = false; },
  toast: (m: string) => { toasts.push(m); },
  run: async (f: () => Promise<unknown>) => { try { await f(); } catch (e) { toasts.push((e as Error).message); } },
  CSS: { escape: (s: string) => s },
  mdText: (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;'), // plain text, escaped (console-alert-markdown checks the real one)
  fbVal: (_: unknown, id: string) => (id === 'dynName' ? (sheet().values.name ?? fields(sheet().html).name!.value).trim() : ''),
};
const helpers = [line('const ic = '), line('const esc = '), line('const ago = '), line('const plural = '), line('const raw = (html)'), line('const txt = '), line('const safeHref = '), fn('function row({'), line('const overline = '), line('const cap = '), line('const initials = '),
  line('const pill = '), line('const info = (text)'), line('const vnote = '), line('const twRow = '), line('const switchBtn = '), line('const flipSwitch = ')].join('\n');
const members = [between('/* A member on standby (docs/team-dynamics.md) is greyed out', '/* The team\'s attention:'), between('const START_CODE = ', '/* The team\'s conversations')].join('\n');
const names = 'dynNote,dynPickHtml, dynPreviewHtml, dynSheet, dynEditor, dynFormHtml, dynApply, dynDiff, dynMissing, dynChanges, memberRow, startLine, startMeta, startState, teamStartSheet';
const con = new Function(...Object.keys(stubs), 'canTell', 'tmgMemMore', 'RUN_PROBLEM', 'fbSheet', `${helpers}\n${members.replace(block, '')}\n${block}\nreturn { ${names} };`)(
  ...Object.values(stubs), () => true, () => '', {}, (o: any) => { (stubs as any).lastFb = o; }) as Record<string, any>;

// ───── a project, a team ─────
let n = 0;
const makeTeam = async (withSpecReviewer = false) => {
  const i = ++n;
  const pc = (await api('/pcs', 'POST', { name: `way-pc-${i}` })).pc.id as string;
  const add = async (job: string, role: string, setUp?: string) => {
    const a = app.keys.createAgent(`W${i} · ${job}`, null, sys);
    if (setUp) await api(`/agents/${a.id}`, 'PATCH', { role: setUp }); // the role key a way of working names it by
    app.keys.createSessionKey({ agentId: a.id, label: 'k', machineId: pc }, sys); // a team starts only when every member has a key
    return { agent_id: a.id, role };
  };
  const list = [await add('Coordinator', 'coordinator'), await add('Developer 1', 'worker', 'developer'), await add('Release Manager', 'worker', 'release_manager'), await add('Code Reviewer 1', 'reviewer'), await add('Code Reviewer 2', 'reviewer')];
  if (withSpecReviewer) list.push(await add('Specification Reviewer', 'reviewer', 'specification_reviewer'));
  const made = await api('/teams', 'POST', { name: `way ${i}`, goal: 'ship it', members: list });
  const id = made.team.id as string;
  await api(`/teams/${id}/start`, 'POST');
  const [lead, dev, rel, rev1, rev2, spec] = list.map((m) => m.agent_id) as [string, string, string, string, string, string];
  return { id, tp: `/teams/${id}`, project: app.teams.mustTeam(id).project_id!, lead, dev, rel, rev1, rev2, spec };
};
/* A task a member already has (the admin route creates open tasks only). */
const giveTask = async (tp: string, agent: string) => {
  const { task } = await api(`${tp}/tasks`, 'POST', { title: 'Deploy the next release', description: 'x' });
  app.db.prepare("UPDATE tasks SET status='assigned', assignee_agent_id=? WHERE id=?").run(agent, task.id);
};
const view = async (id: string) => (await api(`/teams/${id}`)).team;
const compose = async (pid: string, kind: string, pace = 'balanced') => (await api(`/projects/${pid}/dynamics/compose?kind=${kind}&pace=${pace}`)).def;
/* The sheet, opened on a team as its page does. */
const open = async (id: string) => { const calls = { done: 0 }; await con.dynSheet(await view(id), `/teams/${id}`, async () => { calls.done++; }); await settle(); return calls; };
const press = async (dataset: Record<string, string>) => at('form').fire('click', { closest: (s: string) => (s === 'button' ? { dataset: { dk: '', ...dataset }, matches: () => false, closest: () => null } : null) });
const submit = () => at('form').fire('submit');
const go = () => at('[data-dyn-go]');
const preview = () => at('#dynPrev').innerHTML;
const error = () => at('.fld-err').innerHTML;
const asked = (tp: string) => sent.filter((c) => c.path === `${tp}/dynamic/preview`).at(-1)!.body;
const standbyOf = async (id: string) => (await view(id)).members.filter((m: any) => m.standby).map((m: any) => m.agent_id).sort();
/* A control inside one team's fold on the editor's second step. */
const inTeam = (team: string, attr: string, dataset: Record<string, string>, value?: string) => ({ closest: (s: string) => (s === attr ? { dataset, value, closest: () => ({ dataset: { dynTeam: team } }) } : null) });

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ahdync-'));
  mkdirSync(join(dir, 'vault'), { recursive: true });
  app = await buildApp(testConfig(dir));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
});
afterAll(async () => { await app.close(); });

/* The team board's menu as the team page builds it, for one viewer; `did` records what each item opens. */
const boardMenu = (t: any, { role = 'admin', canSwitch = true, discarded = 0 } = {}) => {
  const page = fn('VIEWS.team = async'), code = page.slice(page.indexOf('const boardMenu = '), page.indexOf('const popRow = '));
  const did: unknown[][] = [];
  const items = new Function('t', 'S', 'canSwitch', 'dc', 'id', 'tp', 'waySheet', 'recordDoneSheet', 'openD', 'refresh', `${code}\nreturn boardMenu('the button');`)(
    t, { me: { role } }, canSwitch, discarded, t.id, `/teams/${t.id}`, () => did.push(['way']), (tp: string, anchor: string) => did.push(['record', tp, anchor]), (...a: string[]) => did.push(['open', ...a]), async () => {}) as any[];
  return { items, did, labels: items.map((m) => m.label) };
};

describe('the team page', () => {
  it('holds the way of working in the board menu, only for who may switch, and in the Team popup', async () => {
    const t = await makeTeam(), v = await view(t.id);
    const mine = boardMenu(v, { discarded: 2 });
    expect(mine.labels).toEqual(['Way of working', 'Log work…', 'Discarded']);
    expect(mine.items.map((m) => m.val || '')).toEqual(['', '', '2']);
    mine.items.forEach((m) => m.fn());
    expect(mine.did).toEqual([['way'], ['record', `/teams/${t.id}`, 'the button'], ['open', 'tasks', `${t.id}|discarded`]]);
    // Only what the viewer may use; with nothing left there is no button.
    expect(boardMenu(v).labels).toEqual(['Way of working', 'Log work…']);
    expect(boardMenu(v, { canSwitch: false }).labels).toEqual(['Log work…']);
    expect(boardMenu(v, { role: 'member', canSwitch: false, discarded: 1 }).labels).toEqual(['Discarded']);
    expect(boardMenu(v, { role: 'member', canSwitch: false }).labels).toEqual([]);
    const page = fn('VIEWS.team = async');
    // The board's header holds Ask and the menu, and no row sits over the page any more.
    expect(page).toContain('<span class="bh-acts">');
    expect(page).toContain(`\${boardMenu().length ? '<button type="button" class="btn sm ic" data-board-more aria-label="More board actions" aria-haspopup="dialog">' + ic('more') + '</button>' : ''}</span></div>`);
    expect(page).toContain("$$('[data-board-more]').forEach((b) => (b.onclick = () => openMenu(boardMenu(b), b)));");
    expect(page).not.toMatch(/data-rec-done|data-dyn-change|bh-lists|>Record past work</);
    expect(js).not.toContain('function dynRow');
    expect(css).not.toMatch(/\.(dyn-way|bh-lists)\b/);
    // On touch both are 44 px; the menu button is square.
    expect(css).toContain('\n@media (pointer:coarse){.bh-acts .btn{height:var(--h-touch)}.bh-acts .btn.ic{width:var(--h-touch)}}\n');
    expect(page).toContain("const canSwitch = S.me?.role === 'admin' && !!t.project_id && ['draft', 'running', 'paused'].includes(t.status);");
    // Way of working is the first row of the Team page's How it works and a card of its Overview, not of the Teams menu; both open the same sheet.
    expect(js).toContain("const teamWayRow = (t, id) => (teamCanSwitch(t) && t.dynamic ? row({ lead: ic('swap'), title: 'Way of working', meta: `${t.dynamic.label} · ${dynNote(t)}`, chev: true, attrs: { 'data-tdyn': id, title: 'Change the way of working' } }) : '');");
    expect(js).toContain("const teamCanSwitch = (t) => S.me?.role === 'admin' && !!t.project_id && ['draft', 'running', 'paused'].includes(t.status);");
    expect(fn('VIEWS.tpage = async')).toContain("$$('[data-tdyn]').forEach((b) => (b.onclick = () => dynSheet(t, tp, again)));");
    expect(page).not.toContain("'data-tdyn'");
  });

  it('says who still writes a handout, then how many are on standby with their held tasks, and what was changed by hand', async () => {
    const t = await makeTeam();
    await giveTask(t.tp, t.rel);
    await api(`${t.tp}/dynamic`, 'POST', { kind: 'research_develop', pace: 'balanced' });
    const writing = await view(t.id);
    expect(boardMenu(writing).items[0].val).toBe('Switching');
    expect(con.dynNote(writing)).toBe('waiting for 1 handout, at most 10 minutes');
    app.teams.dynamics.sweep(Date.now() + 11 * 60_000);
    const held = await view(t.id);
    expect(con.dynNote(held)).toBe('1 on standby, 1 task held');
    expect(boardMenu(held).items[0].val).toBe('');
    expect(con.dynNote({ ...held, dynamic: { ...held.dynamic, tuned_fields: ['close_on_approve', 'max_review_rounds'] } })).toBe('1 on standby, 1 task held · changed by hand: close on approval, review rounds');
  });
});

describe('the switch sheet', () => {
  it('shows Solo after Broker, greyed "For a team of one" unless the team has exactly one member (docs/team-dynamics.md#solo)', async () => {
    const t = await makeTeam();
    await open(t.id);
    const pick = at('#dynPick').innerHTML;
    expect(pick.indexOf('<b>Solo</b>')).toBeGreaterThan(pick.indexOf('<b>Broker</b>'));
    // Five members: the card cannot be chosen, and says why.
    expect(pick).toContain('role="radio" aria-checked="false" tabindex="-1" disabled data-dyn-kind="solo" data-dk="kind:solo"><span class="us-co-h"><b>Solo</b></span><span class="meta">For a team of one</span></button>');
    expect(pick).not.toMatch(/disabled data-dyn-kind="(?!solo)/);
    // One member: it is a card like the others, with its line.
    const cat = await api(`/projects/${t.project}/dynamics`);
    const one = con.dynPickHtml(cat, { kind: 'development', pace: 'balanced' }, 1);
    expect(one).toContain('tabindex="-1" data-dyn-kind="solo" data-dk="kind:solo"><span class="us-co-h"><b>Solo</b></span><span class="meta">One agent plans, builds, checks its own work and reports to you</span>');
    expect(con.dynPickHtml(cat, { kind: 'development', pace: 'balanced' })).not.toContain('disabled'); // no team named: nothing is greyed
    // A greyed card reads as unavailable; the preview names the one default Solo changes in a per-task project.
    expect(css).toContain('.dyn-kinds .us-co:disabled{cursor:not-allowed;opacity:.55}');
    expect(js).toContain("new_task_review: 'New tasks start with review'");
    expect(js).toContain("s.field === 'new_task_review' && !s.to ? 'New tasks start without review. You can switch review on for a single task.' : ''");
  });
  it('opens on the way in use, previews each choice with the hub, and switches only on the button', async () => {
    const t = await makeTeam();
    await giveTask(t.tp, t.rel);
    const calls = await open(t.id);
    const pick = () => at('#dynPick').innerHTML;
    expect(sheet().title).toBe('Way of working');
    for (const kind of ['Planning', 'Research', 'Research and develop', 'Development', 'Broker']) expect(pick()).toContain(`<b>${kind}</b>`);
    expect(pick()).toMatch(/aria-checked="true" tabindex="0" data-dyn-kind="development"/);
    for (const pace of ['Balanced', 'Fast', 'Max quality', 'Cost saver']) expect(pick()).toContain(`>${pace}</button>`);
    expect([go().textContent, go().disabled]).toEqual(['In use now', true]);
    expect(preview()).toContain('Nothing changes');

    await press({ dynKind: 'planning' });
    await press({ dynPace: 'fast' });
    expect(go().textContent).toBe('Switch to Planning, Fast');
    expect(go().disabled).toBe(false);
    expect(preview()).toContain('Goes on standby · 3'); // planning keeps the coordinator and one reviewer
    expect(preview()).toContain('Stays active · 2');
    expect(preview()).toContain('Reviewer (this way of working keeps one)');
    expect(preview()).toContain('No member has the role: Specification Reviewer.');
    expect(preview()).toContain('Deploy the next release');
    expect(preview()).toContain('Hold them');
    expect(preview()).toContain('Settings that change');
    expect(preview()).toContain('<b>Review rounds</b>');
    expect(preview()).toContain('Followed by the agents, not checked by the hub');
    expect(preview()).toContain('10 minutes');
    expect((await view(t.id)).dynamic.kind).toBe('development'); // a preview changes nothing

    // Pick the other reviewer, and return the tasks.
    expect(asked(t.tp)).toEqual({ kind: 'planning', pace: 'fast' }); // untouched choices are left to the hub
    const keeps = (await api(`${t.tp}/dynamic/preview`, 'POST', asked(t.tp))).preview.active.map((m: any) => m.agent_id);
    const other = keeps.includes(t.rev1) ? t.rev2 : t.rev1;
    await at('form').fire('change', { closest: () => ({ dataset: { dynOne: 'reviewer', dk: 'one:reviewer' }, value: other }) });
    expect(asked(t.tp).active).toContain(other);
    expect(asked(t.tp).active).toHaveLength(2);
    expect(preview()).toContain(`<option value="${other}" selected>`);
    await press({ dynTasks: 'return' });
    expect(asked(t.tp).tasks).toBe('return');
    expect(preview()).toContain('aria-pressed="true" data-dyn-tasks="return"');

    await submit();
    expect(sent.filter((c) => c.path === `${t.tp}/dynamic` && c.method === 'POST').at(-1)!.body.stamp).toMatch(/^[0-9a-f]{32}$/);
    expect(calls.done).toBe(1);
    expect(toasts.at(-1)).toBe('Now working as Planning, Fast');
    expect(sheet().isConnected).toBe(false);
    const after = await view(t.id);
    expect(after.dynamic.label).toBe('Planning, Fast');
    expect(after.members.find((m: any) => m.agent_id === other).standby).toBe(false);
    expect(after.members.find((m: any) => m.agent_id === t.rel)).toMatchObject({ standby: true, standby_stopping: true });
  });

  it('switching back says who comes back and what is restored', async () => {
    const t = await makeTeam();
    await api(`${t.tp}/dynamic`, 'POST', { kind: 'planning', pace: 'max_quality' });
    await open(t.id);
    expect([go().textContent, go().disabled]).toEqual(['In use now', true]);
    await press({ dynKind: 'development' });
    await press({ dynPace: 'balanced' });
    expect(preview()).toMatch(/Comes back · \d/);
    expect(preview()).toContain('<span class="pill ok">Back</span>');
    expect(preview()).toContain('<b>Review rounds</b>');
    await submit();
    expect((await view(t.id)).members.every((m: any) => !m.standby)).toBe(true);
  });

  it('refuses a switch the preview no longer matches, and shows the new preview', async () => {
    const t = await makeTeam(), calls = await open(t.id);
    await press({ dynKind: 'development' });
    await press({ dynPace: 'fast' });
    app.db.prepare('UPDATE teams SET max_review_rounds=9 WHERE id=?').run(t.id);
    await submit();
    expect(error()).toContain('The team changed since this preview');
    expect(preview()).toContain('<span>9</span>');
    expect([calls.done, sheet().isConnected, go().disabled]).toEqual([0, true, false]);
    await submit();
    expect(calls.done).toBe(1);
  });

  it('reopens on "In use now" when a member the hub would not pick was kept, and returning tasks swaps nobody', async () => {
    const t = await makeTeam(true), stale = await view(t.id); // the page's copy, from before the switch
    await giveTask(t.tp, t.rel);
    await api(`${t.tp}/dynamic`, 'POST', { kind: 'planning', pace: 'balanced', active: [t.lead, t.rev1] }); // not the preferred specification reviewer
    app.teams.dynamics.sweep(Date.now() + 11 * 60_000);
    const off = await standbyOf(t.id);
    expect(off).toContain(t.spec);
    await con.dynSheet(stale, t.tp, async () => {});
    await settle();
    expect(asked(t.tp)).toEqual({ kind: 'planning', pace: 'balanced', active: [t.lead, t.rev1] }); // those active now, from a fresh view
    expect([go().textContent, go().disabled]).toEqual(['In use now', true]);
    expect(preview()).toContain(`<option value="${t.rev1}" selected>`);
    expect(preview()).not.toContain('Comes back');
    // The choice already selected changes nothing and asks nothing.
    const before = sent.length;
    await press({ dynTasks: 'hold' });
    expect([sent.length, go().textContent]).toEqual([before, 'In use now']);
    await press({ dynTasks: 'return' });
    expect([go().textContent, go().disabled]).toEqual(['Apply changes', false]);
    await submit();
    expect(await standbyOf(t.id)).toEqual(off);
    expect(app.db.prepare('SELECT status FROM tasks WHERE team_id=?').get(t.id)).toMatchObject({ status: 'open' });
  });

  it('drops a member picked by hand after a refusal, and one who has left the team', async () => {
    const t = await makeTeam();
    await open(t.id);
    await press({ dynKind: 'planning' });
    await press({ dynPace: 'fast' });
    const pickOne = async (id: string) => at('form').fire('change', { closest: () => ({ dataset: { dynOne: 'reviewer', dk: 'one:reviewer' }, value: id }) });
    await pickOne(t.rev2);
    expect(asked(t.tp).active).toContain(t.rev2);
    app.db.prepare('UPDATE teams SET max_review_rounds=9 WHERE id=?').run(t.id);
    await submit();
    expect(error()).toContain('The team changed since this preview');
    expect(asked(t.tp)).toEqual({ kind: 'planning', pace: 'fast' });
    await pickOne(t.rev2);
    await api(`${t.tp}/members/${t.rev2}`, 'DELETE');
    await press({ dynTasks: 'return' });
    expect(asked(t.tp)).toEqual({ kind: 'planning', pace: 'fast', tasks: 'return' });
    expect(error()).toBe('');
    expect(go().disabled).toBe(false);
  });

  it('counts changed wording and "only for your requests" as changes', async () => {
    const t = await makeTeam(), v = await view(t.id);
    const { preview: p } = await api(`${t.tp}/dynamic/preview`, 'POST', { kind: 'development', pace: 'balanced' });
    const applied = await compose(t.project, 'development');
    expect(con.dynPreviewHtml(p, { t: v, def: applied, applied, tasks: null })).toContain('Nothing changes');
    const relay = con.dynPreviewHtml(p, { t: v, def: { ...applied, roles: { coordinator: { active: 'all', create: 'relayed' } } }, applied, tasks: null });
    expect(relay).toContain('Only for your requests');
    expect(relay).not.toContain('Nothing changes');
    const words = { ...applied, roles: { worker: { active: 'all', wording: 'Write the tests first.' } } };
    const html = con.dynPreviewHtml(p, { t: v, def: words, applied, tasks: null });
    expect(html).toContain('<b>Wording and rhythm</b>');
    expect(html).not.toContain('Nothing changes');
    expect(con.dynChanges(p, words, applied)).toBe(true);
    expect(con.dynChanges(p, applied, words)).toBe(true); // taken away counts too
    expect(con.dynChanges(p, applied, applied)).toBe(false);
  });

  it('keeps the button off for a blocked switch and shows why; a refusal on save stays in the sheet', async () => {
    const t = await makeTeam(), v = await view(t.id);
    const { preview: p } = await api(`${t.tp}/dynamic/preview`, 'POST', { kind: 'broker', pace: 'balanced' });
    const def = await compose(t.project, 'broker');
    const blocked = con.dynPreviewHtml({ ...p, blockers: [{ message: 'The team has an open checkout or transfer: finish or cancel it first.' }] }, { t: v, def, tasks: null });
    expect(blocked).toContain('class="alert full bad" role="alert"');
    expect(blocked).toContain('finish or cancel it first');
    const html = con.dynPreviewHtml(p, { t: v, def, tasks: null });
    expect(html).toContain('Only for your requests');
    expect(html).toContain('Can now review tasks');
    expect(html).toContain('<b>Coordinator:</b> You are a broker');
    // A review held by a member going on standby: who gets it, or that it waits.
    const review = { id: 'x', title: 'Check the fix', status: 'in_review', agent_id: t.rev1, as: 'reviewer' };
    const moved = con.dynPreviewHtml({ ...p, standby: [{ agent_id: t.rev1, label: 'R', role: 'reviewer' }], tasks: [{ ...review, to: t.rev2 }, { ...review, id: 'y', to: null }] }, { t: v, def, tasks: null });
    expect(moved).toContain(`review passes to W${n} · Code Reviewer 2`);
    expect(moved).toContain('review waiting');
    expect(moved).toContain('1 review passed on · 1 review waiting');
    // The hub refuses an unknown saved copy: its sentence shows, nothing closes.
    await con.dynSheet(v, t.tp, async () => {}, { dynamic_id: 'dyn_gone' });
    await settle();
    expect(error()).toContain('no saved way of working');
    expect([go().disabled, sheet().isConnected]).toEqual([true, true]);
  });

  it('sets and clears what new teams of the project start with', async () => {
    const t = await makeTeam();
    await open(t.id);
    await press({ dynKind: 'research' });
    await press({ dynDefault: '' });
    expect((await api(`/projects/${t.project}/dynamics`)).default).toEqual({ kind: 'research', pace: 'balanced' });
    expect(at('#dynPick').innerHTML).toContain('aria-checked="true" aria-label="New teams of this project start this way"');
    await press({ dynDefault: '' });
    expect((await api(`/projects/${t.project}/dynamics`)).default).toBeNull();
  });
});

describe('the editor', () => {
  it('reads its own fields back unchanged for every kind and pace', async () => {
    const t = await makeTeam(), cat = await api(`/projects/${t.project}/dynamics`);
    for (const kind of cat.kinds) for (const pace of cat.paces) {
      const def = await compose(t.project, kind.id, pace.id);
      const html = con.dynFormHtml(def, { cat, name: 'x', intro: 'y' });
      const values = Object.fromEntries(Object.entries(fields(html)).map(([f, x]) => [f, x.value]));
      const read = con.dynApply(def, values);
      expect(con.dynDiff(def, read), `${kind.id}, ${pace.id}`).toEqual({});
    }
  });

  it('marks what the hub checks apart from what the agents only follow, and shows the floor', async () => {
    const t = await makeTeam(), cat = await api(`/projects/${t.project}/dynamics`);
    const html = con.dynFormHtml(await compose(t.project, 'broker'), { cat, name: 'x', intro: 'y' });
    expect(html.match(/Checked by the hub/g)!.length).toBe(4);
    const written = html.slice(html.indexOf('dyn-written'), html.indexOf('dyn-floor'));
    expect(written).toContain('Followed by the agents, not checked by the hub');
    expect(written).toContain('data-f="wording:coordinator"');
    expect(written).toContain('data-f="rhythm"');
    expect(written).not.toMatch(/data-f="(review|rounds|create:|model:)/);
    expect(html).toContain('Never changed by a way of working');
    for (const rule of cat.floor) expect(html).toContain(rule.replace(/'/g, '&#39;'));
    expect(html).toContain('Always active');
    expect(html).toContain('data-f="active:release_manager"');
    expect(html).toContain('Add a rule for one role');
    expect(html).toContain('<option value="developer">Developer</option>'); // a role key a member holds and the copy does not name
    expect(html).toContain('data-v="none" disabled>None</button>'); // the project requires review
  });

  it('copies a way of working, shows the hub\'s save error, saves under a name and offers it in the sheet', async () => {
    const t = await makeTeam();
    await open(t.id);
    await press({ dynKind: 'development' });
    await press({ dynCopy: '' });
    expect(sheet().title).toBe('New way of working');
    expect(sheet().html).toContain('Copied from Development, Balanced, for this project.');
    Object.assign(sheet().values, { name: 'Careful releases', 'active:reviewer': 'none', coordinator_reviews: 'off' });
    const editor = sheet();
    await submit();
    expect(error()).toContain('nobody active may review');
    expect(at('.fld-err').scrolled).toBe('center'); // into view, clear of the sticky buttons
    expect([editor.isConnected, at('[data-dyn-save]').disabled]).toEqual([true, false]);
    expect((await api(`/projects/${t.project}/dynamics`)).saved).toEqual([]);
    const named = at('[data-f="active:reviewer"]'); // the row the hub's error names is marked
    expect([named.attrs['aria-invalid'], named.marked]).toEqual(['true', 'dyn-bad']);
    // A terse refusal is led by its row's label.
    at('b, .vlabel').textContent = 'Review rounds';
    Object.assign(editor.values, { 'active:reviewer': 'one', rounds: '99' });
    await submit();
    expect(error()).toMatch(/Review rounds: /);
    expect(at('[data-f="rounds"]').attrs['aria-invalid']).toBe('true');

    Object.assign(editor.values, { 'active:reviewer': 'one', rounds: '5', 'create:worker': 'yes', 'model:worker': 'named', 'modelName:worker': 'sonnet', 'wording:worker': 'Write the tests first.' });
    await submit();
    const [saved] = (await api(`/projects/${t.project}/dynamics`)).saved;
    expect(saved).toMatchObject({ name: 'Careful releases', kind: 'development', pace: 'balanced' });
    expect(saved.def).toMatchObject({ max_review_rounds: 5, coordinator_reviews: false, roles: { reviewer: { active: 'one' }, worker: { active: 'all', create: 'yes', model: 'sonnet', wording: 'Write the tests first.' } } });
    // Back in the switch sheet, on the new copy.
    expect(sheet().title).toBe('Way of working');
    expect(at('#dynPick').innerHTML).toContain('<b>Careful releases</b><span class="pill info">Yours</span>');
    expect(at('#dynPick').innerHTML).toContain('Edit “Careful releases”');
    expect(go().textContent).toBe('Switch to Careful releases');
    expect(sent.filter((c) => c.path === `${t.tp}/dynamic/preview`).at(-1)!.body).toEqual({ dynamic_id: saved.id });
  });

  it('saving a copy that teams use shows each team\'s changes first, then switches them', async () => {
    const t = await makeTeam();
    const { dynamic } = await api(`/projects/${t.project}/dynamics`, 'POST', { name: 'Release week', kind: 'development', pace: 'balanced' });
    await api(`${t.tp}/dynamic`, 'POST', { dynamic_id: dynamic.id });
    const calls = await open(t.id);
    await press({ dynEdit: '' });
    expect(sheet().title).toBe('Edit “Release week”');
    expect(sheet().html).toContain('1 team uses it.');
    expect(sheet().html).not.toContain('data-dyn-del');
    sheet().values.rounds = '7';
    await submit();
    expect(at('#dynTeams').innerHTML).toContain(`<details class="dyn-team" data-dyn-team="${t.id}" open>`);
    expect(at('#dynTeams').innerHTML).toContain('<b>Review rounds</b></div></div><span class="dyn-chg"><span>3</span><span aria-label="becomes">→</span><b>7</b>');
    expect(at('#dynTeams').innerHTML).toContain('>Changes</span>');
    expect(at('[data-dyn-save]').textContent).toBe('Save and switch it');
    expect(app.teams.mustTeam(t.id).max_review_rounds).toBe(3); // nothing saved yet
    app.db.prepare('UPDATE teams SET max_review_rounds=5 WHERE id=?').run(t.id);
    await submit(); // the team changed since the preview: refused, and the new preview shows
    expect(error()).toContain('The team changed since this preview');
    expect(at('#dynTeams').innerHTML).toContain('<span>5</span><span aria-label="becomes">→</span><b>7</b>');
    expect(app.teams.mustTeam(t.id).max_review_rounds).toBe(5);
    await submit();
    expect(sent.filter((c) => c.method === 'PUT').at(-1)!.body.teams[t.id].stamp).toMatch(/^[0-9a-f]{32}$/);
    expect(app.teams.mustTeam(t.id).max_review_rounds).toBe(7);
    expect(calls.done).toBe(1);
    expect(toasts).toContain('Saved and switched');
  });

  it('shows who goes on standby in each team, and sends its picked member and what happens to its tasks', async () => {
    const t = await makeTeam();
    await giveTask(t.tp, t.rel);
    const { dynamic } = await api(`/projects/${t.project}/dynamics`, 'POST', { name: 'Lean', kind: 'development', pace: 'balanced' });
    await api(`${t.tp}/dynamic`, 'POST', { dynamic_id: dynamic.id });
    await open(t.id);
    await press({ dynEdit: '' });
    Object.assign(sheet().values, { 'active:worker': 'none', 'active:reviewer': 'one' });
    await submit();
    const teams = () => at('#dynTeams').innerHTML;
    const edited = () => sent.filter((c) => c.path.endsWith(`/dynamics/${dynamic.id}/preview`)).at(-1)!.body;
    expect(teams()).toContain('Goes on standby · 3');
    expect(teams()).toContain(`W${n} · Release Manager`);
    expect(teams()).toContain('Deploy the next release');
    expect(teams()).toContain('Reviewer (this way of working keeps one)');
    expect(teams()).toContain('aria-pressed="true" data-dyn-tasks="hold"');
    // The choice already selected asks nothing.
    const before = sent.length;
    await at('#dynTeams').fire('click', inTeam(t.id, '[data-dyn-tasks]', { dynTasks: 'hold', dk: 'tasks:hold' }));
    expect(sent.length).toBe(before);
    await at('#dynTeams').fire('click', inTeam(t.id, '[data-dyn-tasks]', { dynTasks: 'return', dk: 'tasks:return' }));
    expect(edited().teams).toEqual({ [t.id]: { tasks: 'return' } });
    expect(teams()).toContain('aria-pressed="true" data-dyn-tasks="return"');
    const kept = new Set(app.teams.dynamics.editPreview(t.project, dynamic.id, edited()).teams[0]!.active.map((m) => m.agent_id));
    const other = kept.has(t.rev1) ? t.rev2 : t.rev1;
    await at('#dynTeams').fire('change', inTeam(t.id, '[data-dyn-one]', { dynOne: 'reviewer', dk: 'one:reviewer' }, other));
    expect(edited().teams[t.id].active.sort()).toEqual([t.lead, other].sort());
    expect(teams()).toContain(`<option value="${other}" selected>`);
    // Back to the fields drops the picked member, which belongs to the definition it was picked under.
    await at('[data-dyn-back]').fire('click');
    await submit();
    expect(edited().teams).toEqual({ [t.id]: { tasks: 'return' } });
    await at('#dynTeams').fire('change', inTeam(t.id, '[data-dyn-one]', { dynOne: 'reviewer', dk: 'one:reviewer' }, other));
    await submit();
    const put = sent.filter((c) => c.method === 'PUT').at(-1)!.body.teams[t.id];
    expect(put).toMatchObject({ tasks: 'return', stamp: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(put.active).toContain(other);
    app.teams.dynamics.sweep(Date.now() + 11 * 60_000);
    expect(await standbyOf(t.id)).toEqual([t.dev, t.rel, other === t.rev1 ? t.rev2 : t.rev1].sort());
    expect(app.db.prepare('SELECT status FROM tasks WHERE team_id=?').get(t.id)).toMatchObject({ status: 'open' });
  });

  it('gives a role rule just added every field, and keeps it', async () => {
    const t = await makeTeam(), cat = await api(`/projects/${t.project}/dynamics`);
    const html = con.dynFormHtml(await compose(t.project, 'broker'), { cat, name: 'x', intro: 'y' });
    for (const key of ['coordinator', 'worker', 'reviewer', 'stakeholder', 'release_manager']) for (const f of ['create', 'assign', 'model', 'wording']) expect(html).toContain(`data-f="${f}:${key}"`);
    await open(t.id);
    await press({ dynCopy: '' });
    await at('#dynEdit').fire('change', { closest: (s: string) => (s === '[data-dyn-add]' ? { value: 'developer', selectedOptions: [{ remove() {} }] } : null) });
    expect(at('[data-dyn-who]').added).toContain('data-f="active:developer"');
    expect(at('[data-dyn-may]').added).toContain('data-f="create:developer"');
    expect(at('[data-dyn-may]').added).toContain('data-f="assign:developer"');
    expect(at('[data-dyn-models]').added).toContain('data-f="model:developer"');
    expect(at('[data-dyn-words]').added).toContain('data-f="wording:developer"');
    // Where others stand by, a set-up role's rule still goes before its team role's.
    const planning = await compose(t.project, 'planning');
    expect(con.dynApply(planning, { 'active:developer': 'none' }).roles.developer).toEqual({ active: 'none' });
    expect(con.dynApply(planning, { 'active:worker': 'none' }).roles.worker).toBeUndefined();
  });

  it('does not save a named model without a name, nor drop what a role "As its team role" was given', async () => {
    const t = await makeTeam();
    await open(t.id);
    await press({ dynKind: 'broker' });
    await press({ dynCopy: '' });
    const posted = () => sent.filter((c) => c.method === 'POST' && c.path === `/projects/${t.project}/dynamics`).length;
    const before = posted();
    Object.assign(sheet().values, { name: 'Mine', 'model:worker': 'named', 'modelName:worker': ' ' });
    await submit();
    expect(error()).toContain('Enter the model name for Workers');
    expect(at('[data-f="modelName:worker"]').attrs['aria-invalid']).toBe('true');
    Object.assign(sheet().values, { 'model:worker': '', 'active:release_manager': '', 'wording:release_manager': 'Release on Fridays.' });
    await submit();
    expect(error()).toContain('Choose who is active for Release Manager');
    expect([posted(), at('[data-dyn-save]').disabled]).toEqual([before, false]);
    expect(con.dynMissing({ 'active:release_manager': '', 'model:release_manager': '', 'wording:release_manager': '' })).toEqual([]);
    Object.assign(sheet().values, { 'wording:release_manager': '' });
    await submit();
    expect(posted()).toBe(before + 1);
  });

  it('asks before dropping unsaved changes, and deletes an unused copy on the second tap', async () => {
    const t = await makeTeam();
    const { dynamic } = await api(`/projects/${t.project}/dynamics`, 'POST', { name: 'Spare', kind: 'research', pace: 'fast' });
    await con.dynSheet(await view(t.id), t.tp, async () => {}, { dynamic_id: dynamic.id });
    await settle();
    await press({ dynEdit: '' });
    const editor = sheet();
    expect(editor.html).toContain('data-dyn-del');
    expect(editor.guard!()).toBe(false);
    await at('#dynEdit').fire('input', {});
    expect(editor.guard!()).toBe(true);
    expect(error()).toContain('not saved');
    expect(editor.guard!()).toBe(false);
    const button = { dataset: { dynDel: '' } as Record<string, string>, lastChild: { textContent: 'Delete' }, disabled: false, matches: () => false, closest: () => null };
    const tap = () => at('#dynEdit').fire('click', { closest: () => button });
    await tap();
    expect(button.lastChild.textContent).toBe('Tap again to delete');
    expect((await api(`/projects/${t.project}/dynamics`)).saved.map((s: any) => s.name)).toContain('Spare');
    await tap();
    expect((await api(`/projects/${t.project}/dynamics`)).saved.map((s: any) => s.name)).not.toContain('Spare');
    expect(sheet().title).toBe('Way of working');
  });
});

describe('members on standby', () => {
  it('are marked, greyed once their handout time is over, and keep their buttons', async () => {
    const t = await makeTeam();
    await api(`${t.tp}/dynamic`, 'POST', { kind: 'research_develop', pace: 'balanced' });
    const row = async () => { const v = await view(t.id); return con.memberRow(v.members.find((m: any) => m.agent_id === t.rel), (x: string) => x, null) as string; };
    const writing = await row();
    expect(writing).toContain('<span class="pill warn">Going on standby</span>');
    expect(writing).toContain('writing its handout, at most 10 minutes');
    expect(writing).not.toContain('mem-sb"');
    app.teams.dynamics.sweep(Date.now() + 11 * 60_000);
    const off = await row();
    expect(off).toContain('lrow mem-sb');
    expect(off).toContain('Standby</span>');
    expect(off).toContain('on standby');
    // The mark stands in the trail, in the context bar's place, so the name keeps the title line.
    expect(off.indexOf('mem-sb-pill')).toBeGreaterThan(off.indexOf('lrow-trail'));
    expect(off).toContain(`${t.rel}">W${n} · Release Manager</button></span>`);
    expect(off).not.toContain('9999');
    // Its trail keeps Run location (Message is in its ⋯ menu); the row has no chat button.
    expect(off).toContain(`data-member-run="${t.rel}"`);
    expect(off).not.toContain('data-tell=');
    expect(off).toContain(`data-ses="${t.rel}"`);
  });

  it('are not woken by Start team, which says so and does not count them as failed', async () => {
    const t = await makeTeam();
    await api(`${t.tp}/dynamic`, 'POST', { kind: 'research_develop', pace: 'balanced' });
    app.teams.dynamics.sweep(Date.now() + 11 * 60_000);
    const v = await view(t.id), state = con.startState(await api(`${t.tp}/start-turns`), v);
    const off = state.members.find((m: any) => m.agent_id === t.rel);
    expect(con.startLine(off)).toEqual(['On standby: not woken', 'idle']);
    expect(con.startMeta({ members: [off] })).not.toContain('not started</span>');
    con.teamStartSheet(v, t.tp, state, null, async () => {});
    await (stubs as any).lastFb.onGo();
    expect(toasts.at(-1)).toMatch(/on standby|without a PC|No member has a PC/);
    expect(toasts.at(-1)).not.toContain(`${state.members.length} without a PC`);
  });
});

describe('on a phone and a touch screen', () => {
  const rules = css.slice(css.indexOf('/* Way of working ('));
  it('gives 44 px tap areas and keeps the sheet inside the screen', () => {
    const touch = rules.slice(rules.indexOf('@media (max-width:767.98px),(pointer:coarse){'));
    for (const want of ['.dyn-own .btn,.dyn-form .btn{min-height:var(--h-touch)}','.sheet.dyn-sheet .sheet-hd .ibtn{width:var(--h-touch);height:var(--h-touch)}',
      '.dyn-form .seg button{min-height:var(--h-touch);min-width:var(--h-touch)}', '.dyn-form :is(.sel,input.inp){min-height:var(--h-touch)}']) expect(touch).toContain(want);
    expect(rules).toContain('.dyn-kinds{grid-template-columns:repeat(2,minmax(0,1fr))}');
    expect(rules).toContain('.dyn-form>.sheet-acts{flex-wrap:wrap}');
    expect(rules).toContain('.lrow.mem-sb .av{filter:grayscale(1);opacity:.55}');
    expect(rules).not.toMatch(/border-left/);
  });
});
