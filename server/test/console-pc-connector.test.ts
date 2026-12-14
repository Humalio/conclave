/**
 * The PC page's connector view (docs/connector.md, "Hub route contract"; docs/dashboard-ux.md, the PC page): Online,
 * Offline since or Never connected for the PC; the connector's versions and switches, Unknown until it reports them; the
 * setup timeline with one next action and who takes it; the agents' states; Check this PC, Restore, Update and Suspend
 * access; Disconnect with what goes and stays, asked once more, and its four states; version approval on the PCs page;
 * the admin-only usage card at API list prices; the agent page's Messages card; Add PC's download line; no HTTP tag.
 * Read from the source files.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mdPlain, mdRender } from '../public/md.js';

const read = (...p: string[]) => readFileSync(join(process.cwd(), '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const js = read('server', 'public', 'app.js');
const css = read('server', 'public', 'style.css');
const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); return js.slice(i, js.indexOf('\n}\n', i) + 3); };
const view = (name: string) => { const i = js.indexOf(`VIEWS.${name} = `); return js.slice(i, js.indexOf('\nVIEWS.', i + 10)); };


describe('Markdown on a PC', () => {
  it('keeps the work report readable and Markdown links outside the task button', () => {
    const report = '**Completed** the first pass.\n\n- Check the second batch\n- [Open log](https://example.test/log)';
    const fixture = { state: 'running', source: 'hold', team: { id: 'team_1', name: 'Research' },
      task: { id: 'task_1', title: '**Review** the batch' }, what: report };
    const render = new Function('row', 'ic', 'pill', 'prose', 'mdPlain', 'esc',
      `const WK_STATE = { running: ['Running', 'ok'] }, WK_SRC = { hold: 'Machine hold' };
       const wkWhen = () => ['', 'started now'];
       ${fn('wkRow')}
       return wkRow;`)(
      ({ title, meta, attrs }: { title: string; meta: string; attrs: Record<string, string> }) =>
        `<button data-task="${attrs['data-task']}">${title} / ${meta}</button>`,
      () => '', () => '', (value: string, cls: string) => `<div class="${cls}">${mdRender(value)}</div>`, mdPlain, String);
    const html = render(fixture);
    expect(html).toContain('<button data-task="team_1|task_1">Research / Task: Review the batch · Machine hold</button><div class="wk-report">');
    expect(html).toContain('<strong>Completed</strong>');
    expect(html).toMatch(/<li>Check the second batch\s*<\/li>/);
    expect(html).toContain('href="https://example.test/log"');
  });

  it('shows the machine description as prose and uses a plain preview in the machine list', () => {
    expect(view('pc')).toContain('${prose(desc)}');
    expect(view('pc')).toContain('const desc = pcDesc(p);');
    expect(fn('pcRow')).toContain('const description = pcDesc(p);');
    expect(js).toContain("const pcDesc = (p) => (p.description && pcDescKey(mdPlain(p.description)) !== pcDescKey(p.name) ? p.description : '');");
    expect(fn('pcRow')).toContain('mdText(description)');
  });
});

describe('PC status', () => {
  it('sorts the Machines list by its displayed columns and keeps unknown dates last', () => {
    const sortSource = js.slice(js.indexOf('const pcConnectionSort ='), js.indexOf('function pcRow('));
    const sortRows = new Function(`
      const pcApps = (p) => p.apps || [], pcTeams = (p) => p.teams || [], pcConn = (p) => p.connection;
      const obPcLabel = (p) => p.onboarding;
      ${sortSource}
      return pcSortRows;
    `)();
    const items = [
      { id: 'a', name: 'PC 10', status: 'active', last_seen_at: 20, connection: ['Connector offline', 'idle'], teams: [] },
      { id: 'b', name: 'PC 2', status: 'active', last_seen_at: 30, connection: ['Connector online', 'ok'], teams: [{}, {}] },
      { id: 'c', name: 'PC 3', status: 'active', last_seen_at: null, connection: ['Not connected', ''], teams: [] },
      { id: 'd', name: 'PC 1', status: 'suspended', last_seen_at: 10, connection: ['Connector online', 'ok'], teams: [{}] },
    ];
    const ids = (key: string, dir: number) => sortRows(items, key, dir).map((pc: { id: string }) => pc.id);
    expect(ids('name', 1)).toEqual(['d', 'b', 'c', 'a']);
    expect(ids('connection', 1)).toEqual(['b', 'a', 'c', 'd']);
    expect(ids('connection', -1)).toEqual(['d', 'c', 'a', 'b']);
    expect(ids('seen', 1)).toEqual(['d', 'a', 'b', 'c']);
    expect(ids('seen', -1)).toEqual(['b', 'a', 'd', 'c']);
    expect(ids('teams', -1)).toEqual(['b', 'd', 'c', 'a']);
    expect(items.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('is Online, Offline since a time, or Never connected', () => {
    expect(js).toContain("pill('Never connected', 'idle')");
    expect(js).toContain("c.online ? pill('Online', 'ok')");
    expect(js).toContain("pill('Offline', 'bad')}<span class=\"kv-sub\"> since ${esc(dt(c.last_check_in_at))}");
  });
  it('reads Disconnected or Access suspended, not Offline since, while the hub holds the PC', () => {
    expect(js).toContain("c?.status === 'disconnected' ? pill('Disconnected', 'bad') : c?.status === 'suspended' ? pill('Access suspended', 'warn')");
  });
  it('leaves out anything the connector has not reported, instead of Unknown', () => {
    expect(js).not.toContain('CN_UNK');
    expect(js).toContain("const kvIf = (label, valueHtml) => (valueHtml ? kv(label, valueHtml) : '');");
    expect(js).toContain('const cnV = (v) => (v ? `<span class="mono">${esc(v)}</span>` : \'\');');
    expect(js).toContain("const cnSw = (v) => (v === null || v === undefined ? '' : v ? 'On' : 'Off');");
    const v = view('pc');
    for (const k of ['Connector', 'Node', 'git', 'Clients', 'Auto-update', 'Remote cleanup', 'Old setup', 'Isolation']) expect(v).toContain(`kvIf('${k}',`);
    expect(v).toContain('Each value shows once the connector reports it.');
    expect(v).not.toContain('reads Unknown');
  });
});

describe('Setup timeline and agents', () => {
  it('names every step and gives one next action with who takes it', () => {
    for (const s of ['Added to the hub', 'Connector paired', 'Team request filed', 'Request approved', 'Keys collected on the PC', 'Agents connected']) expect(js).toContain(`'${s}'`);
    expect(js).toContain(`const CN_WHO = { you: 'You', pc_user: "The PC's user", agent: 'The agent' };`);
    expect(js).toContain('Next: ${esc(current.next.action)} · <b>${esc(CN_WHO[current.next.who] || current.next.who)}</b>');
    expect(js).toContain('aria-current="step"');
    for (const s of ['done', 'waiting', 'failed', 'not_yet']) expect(css).toContain(`.cn-step.${s}`);
  });
  it('gives each agent one state', () => {
    expect(js).toContain("waiting_for_approval: ['Waiting for approval', 'warn']");
    expect(js).toContain("ready_to_open: ['Ready to open', 'info']");
    expect(js).toContain("connected: ['Connected', 'ok']");
    expect(js).not.toContain('waiting_for_keys'); // shown as Ready to open, Next: Continue setup on the PC
    expect(js).toContain('${a.next ? ` · Next: ${esc(a.next.action)} (${esc(CN_WHO[a.next.who] || a.next.who)})` : \'\'}');
  });
  it('keeps a failed step to a count with Show which, and retired agents to one quiet clean-up line that asks first', () => {
    expect(js).toContain('<details class="cn-which"><summary>Show which</summary>');
    expect(js).toContain('data-cn-key="${esc(a.agent_id)}"'); // each refused key has its own New key
    expect(js).toContain("openD('new', `${p.id}|${b.dataset.cnKey}`)");
    // $ is querySelector (one element or null): a forEach on it throws and leaves every later PC page handler unbound.
    expect(view('pc')).toContain("$$('[data-cn-key]').forEach(");
    expect(view('pc')).not.toMatch(/(^|[^$\w])\$\([^()]*\)\.forEach\(/);
    // A finished clean-up says what it did, and which agents it kept and why.
    expect(js).toContain('The last clean-up removed ${plural(c.removed, \'agent\')}');
    expect(js).toContain('<summary>Show which were kept</summary>');
    expect(js).toContain('TF_KEPT[k.reason] || k.reason');
    expect(js).toContain("retired agents still have`} a folder on this PC.");
    expect(js).toContain('<div class="cn-retired"><span class="meta">'); // muted words, no pill, no red
    expect(js).toContain('`/pcs/${encodeURIComponent(p.id)}/cleanup-retired`');
    expect(js).toContain("overline('Kept')");
    expect(view('pc')).toContain('(tl?.retired?.agents || [])'); // retired agents are not in the Agents card either
    expect(css).toContain('.cn-retired{');
  });
  it("adds only the PC's own facts about an agent, said as the PC's report", () => {
    expect(js).toContain("const CN_PCREP = { repair_connection: 'the PC reports it cannot reach the hub', chat_in_use: 'the PC reports its chat is in use', open: 'open on the PC' };");
  });
  it('loads the timeline, the actions and, for an admin only, the usage', () => {
    const v = view('pc');
    expect(v).toContain("/setup-timeline");
    expect(v).toContain("/actions");
    expect(v).toContain('adm ? api(`/pcs/${encodeURIComponent(id)}/usage`)');
  });
});

describe('PC page header', () => {
  const v = view('pc');
  it('has no Set up bridge entry in its menu, and the status dot is grey while the PC was never seen', () => {
    expect(v).not.toContain("label: 'Set up bridge'");
    expect(v).not.toContain("kv('Bridge'");
    expect(v).not.toContain('id="pcSetup"');
    expect(v).not.toContain('doSetup');
    expect(v).toContain("const neverSeen = !p.last_seen_at && cn.status === 'never' && !pcHasBridge(p);");
    expect(v).toContain("dot: on ? (neverSeen ? 'idle' : 'ok') : 'bad'");
    expect(v).toContain("on ? (neverSeen ? 'idle' : 'ok') : 'bad'}\" title=");
  });
});

describe('PC actions', () => {
  const v = view('pc');
  it('offers Check this PC, Restore, Update and Suspend access', () => {
    expect(js).toContain("const CN_ACT = { check: 'Check this PC', open_console: 'Open connector console', restore: 'Restore', update: 'Update', disconnect: 'Disconnect', reach: 'Check machines' };");
    for (const id of ['pcCheck', 'pcRestore', 'pcUpdate', 'pcSus']) expect(v).toContain(`id="${id}"`);
    expect(v).toContain("label: 'Suspend access'");
  });
  it('shows an open update in one place, offers Cancel order, and defers completion until check-in', () => {
    expect(v).toContain('id="pcUpdCancel"');
    expect(v).toContain('Cancel order');
    expect(v).toContain('/actions/${openUpd.id}/cancel');
    expect(v).toContain('a.id !== openUpd?.id');
    expect(v).toContain('cn.last_update.confirmed');
    expect(v).toContain("cn.auto_update === false ? CN_UPDATE_OFF");
    const source = js.slice(js.indexOf('const CN_UPDATE_OFF'), js.indexOf('const pcCheckDismissed'));
    const updateText = new Function(source + '\nreturn cnUpdateText;')();
    expect(updateText({ state: 'fetched' })).toBe('Waiting for the connector to install');
    expect(updateText({ state: 'fetched', result: { phase: 'awaiting_check_in' } })).toBe('Waiting for the new version to check in');
    expect(updateText({ state: 'done' })).toBe('New version checked in');
    expect(updateText({ state: 'failed', result: { reason: 'auto_update_off' } })).toContain('Enable it there or update manually');
  });
  it('Restore picks a destination the PC user approved, by id, and is off while there is none', () => {
    expect(v).toContain('const dests = cn.destinations || [];');
    expect(v).toContain('<select id="pcDest" class="sel" aria-label="Destination on the PC">');
    expect(v).toContain("on && dests.length && !openK.has('restore') ? '' : ' disabled'");
    expect(v).toContain("doAct('restore', { checkout_id: rc.id, destination_id: $('#pcDest')?.value || dests[0]?.id })");
    expect(v).toContain("The PC's user has not approved a restore destination on this PC yet.");
    expect(v).toContain('Unknown: the connector has not reported the destinations its user approved.');
  });
  it('shows each order\'s state', () => {
    expect(js).toContain("queued: ['Waiting for the PC', 'idle'], fetched: ['Taken by the PC', 'info'], done: ['Done', 'ok'], failed: ['Failed', 'bad'], expired: ['Expired', 'idle']");
  });
  it('does not offer Resume access after a disconnect', () => {
    expect(v).toContain("dscGone ? '' : pcAct('play', 'ok', 'Resume access'");
    expect(v).toContain("dscGone ? null : { label: 'Resume access'");
  });
});

describe('Disconnect this hub from this PC', () => {
  const sh = fn('pcDisconnectSheet');
  it('sits in the danger zone and lists what is removed and kept', () => {
    expect(view('pc')).toContain("dz('out', 'Disconnect this hub from this PC'");
    expect(js).toContain("const CN_KEEPS = ['Repositories and worktrees', 'Chat history', \"The PC user's own settings\", 'Other hubs on the PC'];");
    expect(sh).toContain('CN_REMOVES');
    expect(sh).toContain('CN_KEEPS');
  });
  it('asks once more before it posts, and never shows a receipt', () => {
    expect(sh).toContain("arm($('#cnDscGo', sh), () => run(async () => { await post(`/pcs/${p.id}/disconnect`, {});");
    expect(sh).toContain("'Yes, disconnect'");
    expect(js).not.toContain('ah_dsc_');
  });
  it('says when cleanup was turned off on the PC and when Re-enrol PC ended it', () => {
    expect(js).toContain('Cleanup turned off on the PC: its access is revoked and nothing was removed from it.');
    expect(js).toContain('Ended by Re-enrol PC ${ago(dsc.ended_at)} ago.');
    expect(js).toContain("const CN_REMOVES = [\"This hub's worker and transfers, stopped first\",");
  });
  it('shows Access revoked, Cleanup pending, Removed or Needs attention', () => {
    expect(js).toContain("const CN_DSC = { access_revoked: ['Access revoked', 'warn'], cleanup_pending: ['Cleanup pending', 'info'], removed: ['Removed', 'ok'], needs_attention: ['Needs attention', 'bad'] };");
  });
});

describe('Connector versions', () => {
  it('the PCs page lists them for an admin with Approve and Refuse, Refuse asked once more', () => {
    const c = fn('pcVerCard');
    expect(c).toContain('data-ver="approve"');
    expect(c).toContain('data-ver="refuse"');
    expect(view('pcs')).toContain("S.me?.role === 'admin' ? await api('/connector/versions')");
    expect(view('pcs')).toContain("arm(b, () => ver(b.dataset.v, 'refuse'), 'Yes, refuse')");
  });
  it('Auto-approve is a labelled switch before History, saved before it flips; no switch without the setting, and no checkbox row', () => {
    const sw = js.slice(js.indexOf('const switchBtn = '), js.indexOf('\n', js.indexOf('const switchBtn = ')));
    const card = new Function('esc', 'kd', 'info', 'pill', 'plural', 'dt', 'ago', 'CN_VER',
      `${sw}\nconst PC_VER_AUTO = 'New signed releases are approved for every PC without asking you.';\n${fn('pcVerCard')}\nreturn pcVerCard;`)(
      String, (title: string, right: string) => `<div class="kd-h"><h3>${title}</h3>${right}</div>`, (t: string) => `[i:${t}]`, (k: string) => k,
      (n: number, w: string) => `${n} ${w}`, String, String, { approved: ['Approved', 'ok'], retired: ['Retired', 'idle'] }) as (V: unknown[], auto?: boolean) => string;
    const V = [{ version: '1.0.30', status: 'approved', pcs: 5 }, { version: '1.0.29', status: 'retired', pcs: 0 }];
    const on = card(V, true);
    expect(on).toContain('<label class="pc-ver-auto" title="New signed releases are approved for every PC without asking you."><button type="button" class="switch on" role="switch" aria-checked="true" aria-label="Auto-approve. New signed releases are approved for every PC without asking you." id="pcVerAuto"></button><span>Auto-approve</span></label><button type="button" class="btn sm" id="pcVerMore"');
    expect(on).toContain('[i:The newest approved version is supported. PCs running retired versions continue working and need an update. Auto-approve: New signed releases are approved for every PC without asking you.]');
    expect(card(V, false)).toContain('<button type="button" class="switch" role="switch" aria-checked="false"');
    expect(card(V)).not.toContain('pcVerAuto');
    expect(card(V)).toContain('id="pcVerMore"');
    expect(js).not.toMatch(/pc-release-policy|Approve signed connector releases automatically/);
    expect(view('pcs')).toContain("va.onclick = () => run(async () => { const on = !va.classList.contains('on'); await api('/connector/auto-approve', 'PUT', { on }); flipSwitch(va); toast(on ? 'New signed releases are approved automatically' : 'New signed releases wait for your approval'); });");
    const css = read('server', 'public', 'style.css');
    expect(css).toContain('#pcVer>.kd-h{flex-wrap:wrap}');
    expect(css).not.toContain('.pc-release-policy');
  });
});

describe('Usage and messages', () => {
  it('the usage card says "at API list prices", leaves out a cost or count it does not have, and is drawn only once usage is reported', () => {
    const v = view('pc');
    expect(v).toContain("kd('Usage · 30 days')");
    expect(v).toContain("const useCard = use?.opted_in === true && use.reported === true ?");
    expect(v).toContain('cnUseRows(usageTotal)');
    expect(v).not.toContain('Unknown: the connector has not reported usage.');
    expect(js).toContain("const cnUseRows = (t) => `${cnTokenRows(t)}${kvIf('Measured usage records', t.turns === null ? '' : cnNum(t.turns))}${kvIf('Cost', cnCost(t.cost_usd))}`;");
    const breakdown = js.split('\n').find((l) => l.startsWith('const cnTokenRows ='));
    for (const label of ['Total tokens', 'Uncached input', 'Output tokens', 'Cache read', 'Cache write']) expect(breakdown).toContain("kv('" + label + "',");
    expect(v).toContain('with no measurement excluded.');
    expect(js).toContain("const cnCost = (c) => (c === null ? '' : `$${c.toFixed(2)}<span class=\"kv-sub\"> at API list prices</span>`);");
  });
  it('the agent and team pages show usage to an admin only, Unknown until a PC reports, one line per PC or per agent', () => {
    const u = fn('cnUseH');
    expect(u).toContain('if (!u.reported) return `<p class="hint">Unknown:');
    expect(u).toContain('${cnUseRows(u.total)}');
    expect(u).toContain("overline(team ? 'By agent' : 'By PC', L.length)");
    // Usage is a tab of its own that only an admin has; it is read when that tab is open.
    expect(view('ses')).toContain("const tabs = admin ? SES_TABS : SES_TABS.filter(([key]) => key !== 'usage' && key !== 'setup');");
    expect(view('ses')).toContain("tab = tabs.some(([k]) => k === want) ? want : 'overview';");
    expect(view('ses')).toContain("tab === 'usage' ? api('/agents/' + u + '/usage')");
    expect(view('ses')).toContain("card('pulse', 'Usage · 30 days'");
    expect(view('ses')).toContain("use ? (use.reported ? agentUsageBody(use) : cnUseH(use, 'pc'))");
    // A reported agent: the daily chart, then one line per PC, leaving out a cost it does not have.
    const body = new Function('cnNum', 'cnTokenTotal', 'AG_USAGE_PARTS', 'plural', 'cnCost', 'row', 'ic', 'agentUsageChart', `${fn('agentUsageBody')}return agentUsageBody;`)(
      String, (t: { input_tokens: number }) => t.input_tokens, [['input_tokens', 'Uncached input', 'input']], (n: number, w: string) => `${n} ${w}`, (c: number) => `$${c} at API list prices`,
      (r: { title: string; trail: string }) => `<${r.title}|${r.trail}>`, () => '', () => '[daily chart]') as (u: unknown) => string;
    const out = body({ total: { input_tokens: 7, turns: null, cost_usd: null }, by: [{ pc_name: 'acme-pc', input_tokens: 3, turns: null, cost_usd: null }, { pc_name: 'north-pc', input_tokens: 4, turns: null, cost_usd: 1.5 }] });
    expect(out).toContain('[daily chart]');
    expect(out).toContain('<acme-pc|><north-pc|<span>$1.50</span>>');
    expect(out).not.toContain('API list prices');
    expect(view('team')).toContain("S.me?.role === 'admin' ? api(tp + '/usage')");
    // The team page has no 30-day card: its week line opens the same figures in a dialog.
    expect(view('team')).toContain('use: tmSwUse(WC?.teams[id], tUse)'); // the Teams popup's footer line
    expect(view('team')).not.toContain("sec('Usage · 30 days'");
    expect(view('team')).toContain("tmUseSheet(tUse, t.members.map((m) => m.agent_id))");
    expect(fn('tmUseSheet')).toContain("openSheet({ title: 'Usage · 30 days', html: `<div class=\"tm-use\" id=\"tmUse\">${tmUseChart(u, members)}</div><p class=\"hint\">${TM_USE_INFO}</p>` });");
    expect(fn('tmUseChart')).toContain('cnUseH(u, \'agent\', members)');
    expect(fn('tmUseChart')).toContain('cnTokenTotal(b) - cnTokenTotal(a)');
    expect(js).toContain(`const TM_USE_INFO = "Tokens, turns and cost at API list prices of the team's current members`);
  });
  it('a team lists the members with figures, counts the others in one line and leaves out an unknown cost', () => {
    type U = { reported: boolean; total: Record<string, number | null>; by: Record<string, unknown>[] };
    const use = new Function('kv', 'cnNum', 'cnCost', 'overline', 'row', 'ic', 'plural', 'S', `${js.split('\n').filter((l) => /^const (?:cnToken(?:Total|Rows)|cnUseRows|kvIf) =/.test(l)).join('\n')}\n${fn('cnUseH')}return cnUseH;`)(
      (k: string, v: string) => `[${k}: ${v}]`, (n: number) => String(n || 0), (c: number | null) => (c === null ? '' : `$${c}`),
      (t: string, n: number) => `{${t} ${n}}`, (r: { one: boolean; title: string; meta: string; trail: string }) => `<${r.one ? 'one ' : ''}${r.title}|${r.meta}|${r.trail}>`, () => '',
      (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`, { agents: [{ id: 'a', label: 'Ada' }, { id: 'b', label: 'Ben' }] },
    ) as (u: U, per: string, members?: string[]) => string;
    const line = (id: string, n: number, cost: number | null, turns: number | null = 2) => ({ agent_id: id, input_tokens: n, output_tokens: n, cache_read_tokens: 0, cache_write_tokens: 0, turns, cost_usd: cost });
    const u: U = { reported: true, total: { input_tokens: 15, output_tokens: 15, turns: null, cost_usd: null }, by: [line('a', 10, null), line('b', 5, 1.5, null), line('c', 0, null)] };
    const h = use(u, 'agent', ['a', 'b', 'c', 'd']);
    expect(h).not.toContain('[Cost:');
    expect(h).not.toContain('[Measured usage records:');
    expect(h).toContain('{By agent 2}<Ada|20 tokens · 2 usage records|><Ben|10 tokens|<span>$1.50</span>>');
    expect(h).toContain('<p class="hint">2 agents haven\'t reported usage</p>');
    expect(h).not.toContain('Unknown'); // no turns or cost in the total: both rows are left out
    expect(use({ ...u, total: { ...u.total, turns: 4, cost_usd: 2.5 } }, 'agent', ['a'])).toContain('[Measured usage records: 4][Cost: $2.5]');
    // A PC's line with no price says nothing about cost.
    expect(use({ ...u, by: [{ pc_name: 'acme-pc', ...line('a', 3, null) }] }, 'pc')).toContain('<acme-pc|6 tokens · 2 usage records|>');
    expect(use(u, 'agent', ['a', 'b', 'c'])).toContain('<p class="hint">1 agent hasn\'t reported usage</p>');
    expect(use(u, 'agent', ['a', 'b'])).not.toContain('reported usage');
    // The team and agent views render the same cache breakdown as the PC card.
    const cached = { ...u, total: { ...u.total, cache_read_tokens: 40, cache_write_tokens: 2 } };
    for (const scope of ['agent', 'pc']) expect(use(cached, scope, ['a'])).toContain('[Total tokens: 72][Uncached input: 15][Output tokens: 15][Cache read: 40][Cache write: 2]');
    // Only cached tokens are figures too; nobody with figures leaves no empty list.
    expect(use({ ...u, by: [{ ...line('a', 0, null), cache_read_tokens: 9 }] }, 'agent', ['a'])).toContain('{By agent 1}<Ada|');
    expect(use({ ...u, by: [line('c', 0, null)] }, 'agent', ['c'])).not.toContain('By agent');
    expect(use({ ...u, reported: false, by: [] }, 'agent', ['a'])).toContain("no PC reported usage for this team's members");
  });
  it('the agent page shows not delivered yet, shown to the session (reported by the PC) and read', () => {
    const m = fn('agMsgH');
    expect(m).toContain('not delivered yet');
    expect(m).toContain('(reported by the PC');
    expect(m).toContain("'Shown: Unknown'");
    expect(m).toContain("pill('Read', 'ok')");
    expect(view('ses')).toContain("const admin = S.me?.role === 'admin';");
    expect(view('ses')).toContain("admin && activity ? api('/agents/' + u + '/message-states')");
  });
});

describe('Add PC and plain HTTP', () => {
  it('Add PC shows the one prompt and, apart from it, the 30-minute pairing code', () => {
    const s = fn('joinSheet');
    expect(s).toContain('${obGiveH(made)}');
    expect(s).toContain('<div id="jnCode">${obCodeH(made)}</div>');
    expect(js).toContain('The code works once, for 30 minutes');
    expect(js).not.toMatch(/const (jnInstallH|obPairH) = /);
  });
  it('drops the HTTP tag and the Plain HTTP pill', () => {
    expect(js).not.toContain('Plain HTTP');
    expect(js).not.toContain('obHttp');
  });
});

it('shows each held order on its PC, including its identifier, operation, and agent', () => {
  const render = new Function('kd','row', fn('pcRecoveryCard')+';return pcRecoveryCard;')(
    (label:string)=>label,(item:unknown)=>JSON.stringify(item)
  );
  expect(render([])).toBe('');
  const card=render([{id:'pca_123',kind:'check',operation:'work_grant',agent:'Reviewer',created_at:123456}]);
  for(const label of ['Orders awaiting verification','work grant','Reviewer','pca_123']) expect(card).toContain(label);
  expect(js).toContain('pcRecoveryCard(acR?.held_orders || [])');
});