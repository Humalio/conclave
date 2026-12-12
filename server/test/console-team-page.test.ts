/**
 * The Team page (#tpage/<team>|<tab>|<sub>, docs/design-guidelines.md "Team page"): everything about one team on one screen.
 * Its header holds Run members, Start, Pause or Resume, and ⋯ with Stop team (with its confirm), Change the pause and Recruit;
 * on a phone they fold into ⋯. Its tabs are Overview, Members, How it works, Directives, Decisions, Chats and History, and the
 * old screens' addresses open their tab. Read from the console source; the route helpers are run.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const between = (a: string, b: string) => { const i = js.indexOf(a), j = js.indexOf(b, i); expect(i, a).toBeGreaterThan(-1); expect(j, b).toBeGreaterThan(i); return js.slice(i, j); };
const page = between('VIEWS.tpage = async (arg) => {', '\n};\n');
const team = between('VIEWS.team = async (id) => {', '\n};\n');
const members = between('VIEWS.members = async (teamId) => {', '\n};\n');
const fnOf = (head: string) => between(head, '\n}\n');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };

/* The route helpers, the old screens' redirects and the address check, run with what they read. */
const R = new Function('RID', 'DR', `${line('const TP_TABS = ')}\n${line('const TP_SUB = ')}\n${line('const tpParse = ')}\n${line('const tpArg = ')}\n${line('const navArg0 = ')}
  const BP_REDIRECT = {};\n${between('Object.assign(BP_REDIRECT, {', '\n});\n')}\n});
  const ok = ${line('  tpage: (a) => {').trim().replace(/^tpage: /, '').replace(/,$/, '')};
  return { tpParse, tpArg, BP_REDIRECT, ok };`)(/^[A-Za-z0-9_-]+$/, { type: null, arg: null }) as {
  tpParse: (a: string) => { id: string; tab: string; sub: string }; tpArg: (id: string, tab?: string, sub?: string) => string;
  BP_REDIRECT: Record<string, (a: string) => Promise<[string, string]>>; ok: (a: string) => boolean;
};

describe('the Team page address', () => {
  it('keeps the tab in the address, Overview by default, and a tab filter after it', () => {
    expect(R.tpArg('tm_a')).toBe('tm_a');
    expect(R.tpArg('tm_a', 'ov')).toBe('tm_a');
    expect(R.tpArg('tm_a', 'members')).toBe('tm_a|members');
    expect(R.tpArg('tm_a', 'dirs', 'hub')).toBe('tm_a|dirs|hub');
    expect(R.tpParse('tm_a')).toEqual({ id: 'tm_a', tab: 'ov', sub: '' });
    expect(R.tpParse('tm_a|decs|open')).toEqual({ id: 'tm_a', tab: 'decs', sub: 'open' });
    expect(R.tpParse('tm_a|nope')).toEqual({ id: 'tm_a', tab: 'ov', sub: '' });
  });

  it('accepts every tab and its own filters only', () => {
    for (const a of ['tm_a', 'tm_a|ov', 'tm_a|members', 'tm_a|settings', 'tm_a|dirs', 'tm_a|dirs|members', 'tm_a|dirs|hub', 'tm_a|decs|answered', 'tm_a|chats', 'tm_a|hist|pending']) expect(R.ok(a), a).toBe(true);
    for (const a of ['', 'tm a', 'tm_a|nope', 'tm_a|members|hub', 'tm_a|dirs|team', 'tm_a|decs|hub', 'tm_a|hist|open', 'tm_a|dirs|hub|x']) expect(R.ok(a), a).toBe(false);
  });

  it('opens the right tab from every old screen address', async () => {
    const to = (type: string, arg: string) => R.BP_REDIRECT[type]!(arg);
    expect(await to('members', 'tm_a')).toEqual(['tpage', 'tm_a|members']);
    expect(await to('tsettings', 'tm_a')).toEqual(['tpage', 'tm_a|settings']);
    expect(await to('tchats', 'tm_a')).toEqual(['tpage', 'tm_a|chats']);
    expect(await to('tdirs', 'tm_a')).toEqual(['tpage', 'tm_a|dirs']);
    expect(await to('tdirs', 'tm_a|team')).toEqual(['tpage', 'tm_a|dirs']);
    expect(await to('tdirs', 'tm_a|hub')).toEqual(['tpage', 'tm_a|dirs|hub']);
    expect(await to('decisions', 'tm_a')).toEqual(['tpage', 'tm_a|decs']);
    expect(await to('decisions', 'tm_a|all')).toEqual(['tpage', 'tm_a|decs|all']);
    expect(await to('thist', 'tm_a|denied')).toEqual(['tpage', 'tm_a|hist|denied']);
  });

  it('is a team screen of Work, under its team, redrawn by the refresh on its live tabs only', () => {
    expect(js).toContain("const TEAM_SCREENS = new Set(['team', 'task', 'completed', 'budget', 'tstatus', 'blueprint', 'bp', 'tasks', 'tpage',");
    expect(js).toContain("'tasks', 'tpage', 'members', 'tsettings', 'tbuild', 'room',");
    expect(js).toContain("tpage: navUnder(teamUp, 'Team'),");
    expect(js).toContain("const TP_LIVE = ['ov', 'dirs', 'decs', 'chats'];");
    expect(js).toContain("REFRESH_VIEWS.has(DR.type) && (DR.type !== 'tpage' || TP_LIVE.includes(tpTabNow())) && DR.type !== 'topology'");
    expect(js).toContain("else if (tpTabNow() === 'members' && MEM_DRAW && !viewLoading) await MEM_DRAW();");
  });
});

describe('the Team page header', () => {
  it('names the team and its status', () => {
    expect(page).toContain("t: `${ic('team')}<span class=\"ellip\">${esc(t.name)} · Team</span>${coHeld(t) ? pill('Paused for checkout', 'warn') : pill(teamStatusText(t), TEAM_TONE[t.status] || 'idle')}`,");
    expect(page).toContain("here: { label: 'Team', meta: `${teamStatusText(t)} · ${plural(nMem, 'member')}` },");
  });

  it('has Run members when there is something to run, then Start, Pause or Resume for the operator', () => {
    expect(page).toContain('(R.any ? `<button type="button" class="btn sm" id="tpRuns" aria-haspopup="dialog" title="${esc(TEAM_RUNS_WHY(R))}">${ic(\'pc\')}Run members</button>` : \'\')');
    expect(page).toContain("const prim = adm ? [t.status === 'draft' ? ['start', 'play', 'Start', 'ok'] : null, t.status === 'running' ? ['pause', 'pause', 'Pause', ''] : null,");
    expect(page).toContain("t.status === 'paused' && !coHeld(t) ? ['resume', 'play', 'Resume', 'ok'] : null].filter(Boolean) : [];");
    expect(page).toContain("$('#tpRuns')?.addEventListener('click', (e) => teamRunsPop(t, tp, R, e.currentTarget, again));");
    expect(page).toContain("act = (k) => (k === 'pause' ? pauseFn() : run(async () => { await post(`${tp}/${k}`); await again(); }));");
  });

  it('keeps Stop team, with its confirm, Change the pause and Recruit under ⋯, for the operator only', () => {
    const menu = page.slice(page.indexOf('const teamMenu = '), page.indexOf('].filter(Boolean) : [];', page.indexOf('const teamMenu = ')));
    expect(menu).toContain('const teamMenu = adm ? [');
    const at = ["label: `Stop ${t.name}…`, detail: 'End the team and remove members’ team access', icon: 'stop', bad: true, confirm: 'Tap again to stop the team', fn: stopTeam }",
      "label: 'Change the pause', icon: 'clock', fn: pauseFn }", "tmgCanAdd(t) ? { label: 'Recruit…', detail: 'Add an agent to this team', icon: 'plus', fn: () => tmgAddMember(t, null) }"].map((x) => menu.indexOf(x));
    expect(at.every((n) => n > -1), String(at)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(page).toContain("['draft', 'running', 'paused'].includes(t.status) ? { label: `Stop ${t.name}…`");
    expect(page).toContain("t.status === 'paused' && ['admin', 'coordinator'].includes(t.paused_reason) ? { label: 'Change the pause'");
    // Stop team is nowhere else.
    expect(js.split('label: `Stop ${t.name}…`').length - 1).toBe(1);
  });

  it('folds the header buttons into ⋯ on a phone, then the team items, then the tab\'s own', () => {
    expect(page).toContain("const menu = [R.any ? { label: 'Run members', icon: 'pc', phone: true, val: R.checkoutOpen ? 'Checkout' : '', fn: () => teamRunsPop(t, tp, R, dots(), again) } : null,");
    expect(page).toContain("...prim.map(([k, i, l]) => ({ label: l, icon: i, phone: true, fn: () => act(k) })), ...teamMenu, ...(v?.dbar?.menu || [])].filter(Boolean);");
    expect(page).toContain("a: head + (v?.a || '') + (menu.some((m) => !m.phone) ? moreBtn() : ''),");
    expect(page).toContain("dbar: { title: 'Team', menu },");
  });
});

describe('the Team page tabs', () => {
  it('lists the seven tabs, History for the operator only, with counts on Members, Directives and Decisions', () => {
    expect(js).toContain("const TP_TABS = [['ov', 'Overview'], ['members', 'Members'], ['settings', 'How it works'], ['dirs', 'Directives'], ['decs', 'Decisions'], ['chats', 'Chats'], ['hist', 'History']];");
    expect(page).toContain("TP_TABS.filter(([k]) => k !== 'hist' || adm)");
    expect(page).toContain("const tab = p.tab === 'hist' && !adm ? 'ov' : p.tab");
    expect(page).toContain('const n = { members: nMem, dirs: inForce.length || null, decs: openDec || null };');
    // A member's task reads on two lines, not cut to one on a phone.
    expect(page).toContain('meta: raw(`<span class="tp-st">${esc(state)}</span>`');
    expect(css).toContain('.tp-mem .lrow-meta{white-space:normal}');
    expect(css).toContain('-webkit-line-clamp:2;line-clamp:2');
    expect(page).toContain('${n[k] != null ? `<span class="cnt">${n[k]}</span>` : \'\'}');
    expect(page).toContain("$$('[data-tp-tab]').forEach((b) => (b.onclick = () => openD('tpage', b.dataset.tpTab, true)));");
    // The tab bar is the console's .tabs: it scrolls sideways on a phone.
    expect(page).toContain('<nav class="tabs tp-tabs" role="tablist"');
  });

  it('draws each tab from its old screen, with that screen\'s wiring', () => {
    expect(page).toContain("const inner = { members: () => VIEWS.members(id), settings: () => VIEWS.tsettings(id), dirs: () => VIEWS.tdirs(withSub(sub)),");
    expect(page).toContain("decs: () => VIEWS.decisions(withSub(sub)), chats: () => VIEWS.tchats(id), hist: () => VIEWS.thist(withSub(sub)) }[tab];");
    expect(page).toContain('b: tabs + (inner ? v.b : overview()),');
    expect(page).toContain('v?.after?.();');
  });

  it('shows on Overview the first four members, the way of working, four switches and the rules in effect', () => {
    expect(page).toContain('first = t.members.slice(0, 4)');
    expect(page).toContain("card('Members', nMem ? all(`All ${nMem}`, go('members')) : ''");
    expect(page).toContain("meta: raw(`<span class=\"tp-st\">${esc(state)}</span>` + (cx[i]?.shared ? cxBar(cx[i]) : ''))");
    expect(page).toContain("const state = m.standby ? 'On standby' : k ? `Working · ${k.title}` : s?.live ? ['Live', l?.pc?.name, l ? agentClientName(s.agent, l.app) : ''].filter(Boolean).join(' · ')");
    expect(page).toContain("card('Way of working', teamCanSwitch(t) ? all('Change', `data-tdyn=\"${esc(id)}\" aria-haspopup=\"dialog\"`) : '',");
    expect(page).toContain("kv('Kind of work', esc(dynKindL(t.dynamic.kind))) + kv('Pace', esc(dynKindL(t.dynamic.pace)))");
    for (const k of ["kv('Close on approval', sw(t.close_on_approve))", "kv('Coordinator may review', sw(t.coordinator_reviews))", "kv('Messaging', t.grant_messaging ? 'On' : 'Off')", "kv('Team findings', (t.task_intake || 'backlog') === 'open' ? 'Open at once' : 'Wait for you')"]) expect(page, k).toContain(k);
    expect(page).toContain("card('How it works', all('All settings', go('settings'))");
    expect(page).toContain("`${inForce.length} in effect: ${hubN} from the whole hub, ${inForce.length - hubN} for this team. ");
    expect(page).toContain("card('Rules for this team', all('Directives', go('dirs'))");
    expect(css).toContain('.tp-ov{display:grid;grid-template-columns:1.35fr 1fr;gap:var(--gutter);align-items:start}');
    expect(css).toContain('@media (max-width:767.98px){.tp-ov{grid-template-columns:1fr}}');
  });

  it('leaves the Members tab its list and graph: Run members is the page\'s, Recruit its ⋯', () => {
    expect(members).not.toMatch(/teamRunsState|memRuns|Run members|teamLinkRows|data-tdyn|decLink/);
    expect(members).toContain("if (!tpOn(teamId, 'members')) { egoReset(); TG_S.focus = { kind: 'team', id: teamId }; }");
    expect(members).toContain("dbar: { title: 'Members', menu: [{ label: 'Sessions', icon: 'user', shortcut: true, phone: true, fn: () => openD('tses', teamId) }] },");
  });
});

describe('Run members', () => {
  it('left the Teams popup with every part of it', () => {
    expect(team).not.toContain("title: 'Run members'");
    expect(js).not.toContain('data-team-runs');
    for (const x of ['openRuns', "'/start-turns'", 'teamStartSheet(', 'tfSheet(']) expect(team, x).not.toContain(x);
  });

  it('is offered as before: to the operator, while the team runs or is paused, or while a checkout is open', () => {
    const st = fnOf('async function teamRunsState(');
    expect(st).toContain("S.me?.role === 'admin' && ['running', 'paused'].includes(t.status) ? await api(tp + '/start-turns').catch(() => null) : null;");
    expect(st).toContain('checkoutOpen = !!CO.team[t.id] || coHeld(t);');
    expect(st).toContain("const canTransfer = S.me?.role === 'admin' && ['running', 'paused'].includes(t.status) && !checkoutOpen;");
    expect(st).toContain('any: !!(tStart || canTransfer || checkoutOpen)');
    expect(js).toContain("const TEAM_RUNS_WHY = (R) => (R.checkoutOpen ? 'Checkout in progress' : 'Check in on current PCs or move members');");
  });

  it('opens the same sheet: check in, transfer, open checkout, each going where it went', () => {
    const pop = fnOf('function teamRunsPop(');
    expect(pop).toContain("teamPop(anchor, 'Run members',");
    for (const t of ['Check in on current PCs', 'Transfer members', 'Open checkout']) expect(pop, t).toContain(`title: '${t}'`);
    expect(pop).toContain("if (r.dataset.runCase === 'checkin') teamStartSheet(t, tp, tStart, anchor, done);");
    expect(pop).toContain("else if (r.dataset.runCase === 'transfer') tfSheet(t, anchor);");
    expect(pop).toContain("else if (r.dataset.runCase === 'checkout') openD('tco', t.id);");
  });
});
