/**
 * Agent navigation, card order, and activity states. Work and Activity draw their
 * cards in DOM order for the current layout so keyboard and screen-reader order
 * follow the display.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
/** The source from `start` to the first `end` after it. */
const block = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = src.indexOf(end, i + start.length);
  expect(j, end).toBeGreaterThan(i);
  return src.slice(i, j);
};
const sesView = () => block(js, 'VIEWS.ses = async (arg) => {', '\nconst SETUP = {};');
/** The part of the page that builds the cards of every tab (AGC), before the tabs themselves. */
const overview = () => block(js, '  const AGC = (() => {', '\n  const V = {');
/** The cards of one set in declaration order. */
const set = (name: string) => [...block(overview(), `const ${name} = [`, '\n      ];').matchAll(/\{ key: '(\w+)', col: (\d), narrow: ([\d.]+), html: /g)]
  .map(([, key, col, narrow]) => ({ key, col: Number(col), narrow: Number(narrow) }));

/** Evaluate the module-level agLay helper with a stub card list, to check the DOM order it draws. */
const agLay = (() => {
  const src = block(js, 'const agLay = ', '\nfunction agRelayout()');
  // eslint-disable-next-line no-new-func
  return new Function('AG_NARROW', `const agLay = ${src.slice('const agLay = '.length)}; return agLay;`)({ matches: false }) as (c: unknown[], n?: boolean) => string;
})();

describe('Agent page tabs', () => {
  it('shows Effective setup and Usage to administrators and keeps legacy links', () => {
    expect(js).toContain("['setup', 'Effective setup', 'sl']");
    expect(js).toContain("SES_TABS.filter(([key]) => key !== 'usage' && key !== 'setup')");
    expect(js).toContain("const SES_TAB_MOVED = { teams: 'work', chats: 'activity', links: 'activity', messages: 'activity', keys: 'overview', perm: 'permissions' };");
    expect(sesView()).toContain('want = SES_TAB_MOVED[tab0] || tab0');
  });

  it('the overview is the current work card, then connection and access; usage has its own administrator tab', () => {
    const v = block(sesView(), '    overview: () => {', '\n    setup: () =>');
    expect(v).toContain("AGC.card('team', 'Current work'");
    expect(v).toContain("n ? row({ lead: ic('note'), title: 'Attention'");
    expect(v.indexOf('data-ag-overview')).toBeLessThan(v.indexOf('+ AGC.runtime + AGC.access'));
    const u = block(sesView(), '    usage: () => ({', '\n    activity:');
    expect(u).toContain("AGC.card('pulse', 'Usage · 30 days'");
    expect(u).toContain('agentUsageBody(use)');
    expect(u).toContain('data-agc="usage"');
    expect(sesView()).toContain("tab === 'usage' ? api('/agents/' + u + '/usage')");
    expect(overview()).toContain('cxCardH(cx)');
  });

  it('the page states state, PC, model, team and project, with Tell as a header button and Reset beside the context', () => {
    const v = sesView();
    expect(v).toContain('const head = `<div class="ag-head">${tabsH}');
    expect(v).toContain('id="agTellBtn"');
    expect(v).toContain('b: head + v.b,');
    const o = overview();
    for (const fact of ["kv('State', ", "kv('Logins', ", "l.pc?.name", "kv('Model', ", 'a.model_label', "kv('Team', ", "kv('Project', esc(a.project))"]) expect(o, fact).toContain(fact);
    // Reset drops the agent's context, so it sits with the context and only the operator gets it.
    expect(o).toMatch(/\$\{admin \? `<div class="ag-context">[^\n]*\n?[^\n]*id="agReset">Reset context<\/button>/);
    expect(v).toContain("admin && overview ? api('/agents/' + u + '/context')");
  });

  it('Permissions lists the vault folders with their source and the one-key switch, the tools by group and the directives, with a link to the raw rules', () => {
    const v = block(sesView(), '    permissions: () => ({', '\n    work: () =>');
    expect(v).toContain('pmFolders(pm.acc)');
    expect(v).toContain('pmTools(pm.eff)');
    const folders = block(js, 'function pmFolders(acc) {', '\n/* One click on a folder');
    expect(folders).toContain("kd('Vault folders',");
    expect(folders).toContain('Open in Vault → Access');
    expect(v).not.toContain('pm-intro');
    expect(v).toContain('Tools follow the agent');
    expect(v).not.toContain('Raw rules on the key page');
    expect(js).not.toContain('Change in Vault');
    expect(js).not.toContain('keys: open the key page');
    expect(v).toContain("overline('Directives in force', directives.length)");
    expect(v).toContain('data-key="\${esc(pm.key.id)}|rules"');
    // The folder switch is the Vault Access one: one active key changes that key, several change all of them, never Write for a vault reader.
    expect(js).toContain('vaSwitchHtml(f, acc, name');
    expect(js).toContain('vaSwitchCall(sw, path, level)');
    expect(js).toContain("'/agents/' + encodeURIComponent(id) + '/access?children=1'");
  });

  it('#ses/<id>|perm|<path> opens the tab at that folder', () => {
    expect(sesView()).toContain("const [id, tab0, ...pathRest] = String(arg).split('|')");
    expect(sesView()).toContain("decodeURIComponent(pathRest.join('|'))");
    expect(js).toContain("openD('ses', id + '|permissions|' + encodeURIComponent(g.dataset.pmGo), true)");
  });

  it('the overview starts with the open tasks, then the Needs you rows of this agent with their own buttons; Work lists the tasks too', () => {
    const v = sesView();
    expect(v).toContain("const OPEN_TK = ['assigned', 'in_progress', 'in_review', 'changes_requested', 'blocked'];");
    expect(v).toContain("api('/teams/' + encodeURIComponent(g.id) + '/tasks')");
    expect(v).toContain("row({ lead: ic('note'), title: 'Tasks', meta: 'No open tasks'");
    expect(v).toContain('${TK_OV}');
    expect(v).toContain('${myNeeds.map(needRow).join(\'\')}');
    expect(v.indexOf('${TK_OV}')).toBeGreaterThan(-1);
    expect(v.indexOf('${TK_OV}')).toBeLessThan(v.indexOf('shownWakeRuns.map('));
    // Reassign is the task's own sheet; the rows are the hub's, not a new stuck state.
    expect(v).toContain('data-reassign=');
    expect(v).toContain('S.ny?.items');
    expect(set('WORK_CARDS').map((x) => x.key)).toContain('tasks');
  });

  it('includes Runtime and Session keys alongside Current work, Context and Usage in Overview', () => {
    expect(set('WORK_CARDS').map((x) => x.key)).toEqual(['brief', 'role', 'playbooks', 'lroles', 'subagents', 'directives', 'tasks']);
    expect(set('MSG_CARDS').map((x) => x.key)).toEqual(['inbox', 'links', 'msgs', 'chats']);
    const v = sesView();
    // Current work and the connection card (with the context) make the Overview, with access; usage is its own tab.
    expect(overview()).toContain('data-agc="runtime"');
    expect(overview()).toContain('<div class="ag-context">');
    expect(v).toContain('data-agc="usage"');
    expect(v).toContain('work: () => ({');
    expect(v).toContain('b: `<div class="ag-work">${agLay(AGC.WORK_CARDS)}</div>`');
    expect(v).toContain('AGC.runtime + AGC.access');
    expect(overview()).toContain("overline('Session keys', d.session_keys.length)");
  });

  it('the Activity tab keeps Files and Calls in the column layout', () => {
    const v = sesView();
    expect(v).toContain("activityBody([{ key: 'files', col: 1, narrow: 1,");
    expect(v).toContain("{ key: 'calls', col: 2, narrow: 2,");
    expect(v).toContain('Messages and connections</h3>${agLay(AGC.MSG_CARDS)}');
    expect(v).not.toContain("sec('Files · '");
    expect(v).not.toContain("sec('Calls · '");
    expect(block(v, '    activity: async () => {', '\n  };')).not.toMatch(/AGC\.(runtime|access)/);
    expect(overview()).toContain("CX_WHY[cx.why]");
  });

  it('aligns the system card bottoms and stacks conversation cards with Links', () => {
    expect(css).toContain('.ag-activity-system .ag-cols{align-items:stretch}');
    expect(css).toContain('.ag-activity-system .ag-col>.agc{flex:1}');
    expect(css).toContain('.ag-activity-system .ag-audit-link{margin-top:auto}');
    expect(set('MSG_CARDS').map(({ key, col }) => [key, col])).toEqual([
      ['inbox', 1], ['links', 2], ['msgs', 2], ['chats', 2],
    ]);
  });

  it('the Files and Calls cards count the problems they list, in the singular and plural (A7)', () => {
    // eslint-disable-next-line no-new-func
    const count = new Function(`${block(js, 'const LOG_PROBLEM_NOUN = ', '\n')} ${block(js, 'const auditProblemCount = ', '\n')} return auditProblemCount;`)() as (tab: string, n: number) => string;
    expect(count('calls', 0)).toBe('0 failures in the last 24 h');
    expect(count('calls', 1)).toBe('1 failure in the last 24 h');
    expect(count('files', 2)).toBe('2 deletes, refusals or outside changes in the last 24 h');
    expect(count('files', 1)).toBe('1 delete, refusal or outside change in the last 24 h');
    expect(sesView()).toContain("esc(auditProblemCount(kind,summary.value.problems))");
    expect(sesView()).not.toContain('summary.total');
    expect(js).not.toContain('const auditCount =');
  });

  it('one failed request fails only its own card (A7)', () => {
    const v = sesView();
    expect(v).toContain("await Promise.allSettled([api(path+'?'+query),api(path+'/summary?'+query)])");
    expect(v).toContain("page.status === 'rejected' ? none('warn','Could not load '+LOG_TABS[kind].toLowerCase(),false)");
    // A failed summary drops only the count; the rows still show.
    expect(v).toContain("(summary.status === 'fulfilled' ? ");
  });

  it('each set has one narrow-order slot per card', () => {
    for (const n of ['WORK_CARDS', 'MSG_CARDS']) { const c = set(n); expect(new Set(c.map((x) => x.narrow)).size, n).toBe(c.length); }
  });

  it('agLay draws the DOM in the order shown: columns on desktop, the narrow sequence below 1180 px', () => {
    const stub = set('WORK_CARDS').map((c) => ({ ...c, html: (attrs: string) => `<section ${attrs}></section>` }));
    const order = (h: string) => [...h.matchAll(/data-agc="(\w+)"/g)].map((m) => m[1]);
    const wide = agLay(stub, false), narrow = agLay(stub, true);
    expect(order(wide)).toEqual(['brief', 'role', 'playbooks', 'lroles', 'subagents', 'directives', 'tasks']);
    expect(wide.split('class="ag-col"').length - 1).toBe(2);
    expect(order(narrow)).toEqual(['role', 'brief', 'tasks', 'playbooks', 'lroles', 'subagents', 'directives']);
    expect(narrow).toContain('class="ag-cols is-one"');
    expect(narrow).not.toContain('class="ag-col"');
    expect(narrow).toContain('data-agc="directives" data-i="5" data-col="2" data-narrow="4"');
  });

  it('crossing 1180 px moves the cards and keeps focus; nothing reorders with CSS order', () => {
    expect(js).toContain("const AG_NARROW = matchMedia('(max-width:1179.98px)');");
    expect(js).toContain("AG_NARROW.addEventListener('change', agRelayout);");
    const r = block(js, 'function agRelayout()', '\nAG_NARROW.addEventListener');
    expect(r).toContain("by('narrow')");
    expect(r).toContain("by('i')");
    expect(r).toContain('focus.focus({ preventScroll: true })');
    expect(css).toContain('.ag-cols.is-one{display:flex;flex-direction:column;align-items:stretch}');
    expect(css).not.toMatch(/\.ag-n\d\{order:/);
    expect(css).not.toContain('.ag-col{display:contents}');
  });

  it('Runtime uses the shared card header and structured fields', () => {
    const o = overview();
    expect(o).toMatch(/const runtime = card\('pulse', 'Connection and context', `<div class="ag-kvs">/);
    expect(o).toContain("<div class=\"ag-kvs\">${kv('State', ");
    expect(o).not.toContain('kvc');
    expect(js).not.toMatch(/class="agc kvc"/);
    expect(css).not.toMatch(/\.agc\.kvc/);
  });
});

describe('Agent page Inbox (SPEC-AGENT-01)', () => {
  it('the Inbox shows every notice with sender, subject, time and acknowledgement state', () => {
    const o = overview();
    const inbox = block(o, "{ key: 'inbox',", "\n        ...(ms ?");
    expect(inbox).toContain("card('note', 'Inbox'");
    expect(inbox).toContain('d.notices.map(noteRow)');
    expect(inbox).toContain('No notices yet.');
    const nr = block(o, 'const noteRow = ', '\n      const inPending');
    // Sender, with a screen-reader "From": the admin who sent a Message or Directive (You for the viewer, Operator when
    // the hub did not record who), Hub for the rest.
    expect(nr).toContain('<span class="tag txt nt-from"><span class="sr">From </span>${esc(ntFrom(n))}</span>');
    expect(o).toContain("const ntFrom = (n) => (n.kind !== 'directive' && n.kind !== 'message' ? 'Hub' : !n.sent_by ? 'Operator' : n.sent_by.id === d.viewer_id ? 'You' : n.sent_by.name || 'Operator');");
    // One shared screen-reader class, not a copy per component.
    expect(css).toContain('\n.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}');
    expect(css).not.toContain('.nt-sr');
    // Subject: the notice kind's label, with a readable fallback for kinds without one.
    expect(nr).toContain("NK[n.kind] || [cap(n.kind.replace(/_/g, ' ')), 'note']");
    // Time: elapsed in the list, the full date in the title, machine-readable datetime.
    expect(nr).toMatch(/<time class="nt-t" datetime="\$\{new Date\(n\.created_at\)\.toISOString\(\)\}" title="\$\{esc\(dt\(n\.created_at\)\)\}">/);
    // The notice uses the shared safe Markdown renderer.
    expect(nr).toContain("prose(n.body, 'nt-b')");
    // State: No longer needed when settled before delivery, checked first, so confirming a later notice does not turn it
    // into Confirmed; else Confirmed up to the agent's acknowledged seq, else Delivered once shown inline, else Pending.
    expect(o).toContain("const ntState = (n) => (n.current === 0 ? ['No longer needed', 'idle', 'off'] : n.seq <= acked ? ['Confirmed', 'ok', 'check'] : n.delivered_at ? ['Delivered', '', 'eye'] : ['Pending', '', 'clock']);");
    // Delivered but not yet confirmed still counts as pending in the header.
    expect(o).toContain("const inPending = d.notices.filter((n) => ['Pending', 'Delivered'].includes(ntState(n)[0])).length;");
  });

  it('a long Inbox shows six notices and a Show all button with aria-expanded', () => {
    const o = overview();
    expect(o).toContain('const IN_N = 6;');
    expect(o).toContain("i >= IN_N ? ' nt-more' : ''");
    expect(o).toContain('data-inbox-all aria-expanded="false" aria-controls="agInbox">Show all ${d.notices.length}</button>');
    expect(css).toContain('.nts:not(.all)>.nt-more{display:none}');
    const h = block(sesView(), "on('[data-inbox-all]'", '\n');
    expect(h).toContain("b.setAttribute('aria-expanded', String(all))");
  });

  it('opening the page sends no acknowledgement: the agent page makes no notice-confirming call', () => {
    const v = sesView();
    expect(v).not.toMatch(/session_ack|\/ack\b|notices\/ack|acked_seq['"]?\s*:/);
    // The only notice write on the page is Tell the agent's send (bindTell), not part of rendering or opening a card.
    expect(v).not.toContain("'/notices'");
  });
});

describe('Agent page team playbooks (SPEC-AGENT-02)', () => {
  it('a playbook always shows in full, with no clamp and no Show more button; Edit stays', () => {
    const pb = block(overview(), "{ key: 'playbooks',", "\n        { key: 'directives',");
    expect(pb).toContain('<article class="md task-md" id="agPb${i}">${mdDoc(p.playbook)}</article>');
    expect(pb).not.toMatch(/clamp|Show the full playbook/);
    expect(pb).toContain('data-pb-edit');
    expect(sesView()).not.toContain('data-clamp');
  });

  it('Directives is in the right column next to the playbooks, and Teams is inside the Role card, one line per team', () => {
    const w = set('WORK_CARDS');
    expect(w.find((x) => x.key === 'playbooks')?.col).toBe(1);
    expect(w.find((x) => x.key === 'directives')?.col).toBe(2);
    expect(w.find((x) => x.key === 'teams')).toBeUndefined();
    const role = block(overview(), "{ key: 'role',", "\n        { key: 'playbooks',");
    expect(role).toContain('class="ag-role-teams"');
    expect(role).toContain("attrs: { 'data-team': t.id }");
    expect(role).toContain("pill(cap(t.status), TEAM_TONE[t.status] || 'idle')");
  });
});
