/**
 * Operator console, Auditing (docs/dashboard-ux.md, Auditing workspace): Audit, Calls, Files and Alerts share one toolbar
 * row (the search box with the active filters as chips, the tab's segment, Filters). The search is out of the Filters
 * sheet, and the filters change the list in place.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); };
const tab = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i)); };
const auditMarkup = new Function('summary', 'tab', `
  ${['LOG_WINDOWS', 'LOG_HOURS', 'LOG_PATH', 'LOG_PROBLEMS', 'AU_STACK', 'auParts', 'AU_WHAT'].map((key) => line('const ' + key + ' = ')).join('\n')}
  const LOG_TABS = { calls: 'Calls', audit: 'Audit', files: 'Files' };
  const api = async (url) => url.includes('/summary?') ? summary : { rows: [] };
  const esc = (value) => String(value);
  const chipSearch = ({ attrs }) => '<form '+attrs+'></form>', filterBtn = (id) => '<button id="'+id+'">Filters</button>';
  ${line('const auTools = ')}
  const auRefs = async () => ({}), auActsKeys = () => [];
  ${fn('async function auditList(')}
  return auditList(tab || 'calls');
`);

describe('console: Auditing toolbar', () => {
  it('acknowledges only open alerts matching the visible search', async () => {
    const calls: string[] = [];
    const go = new Function('calls', `
      const AL_F = { status: 'open', sev: 'info', q: 'overlapping' }, AL_STATUS = [];
      const api = async () => ({ alerts: [
        { id: 'login', title: 'Overlapping logins', status: 'open', severity: 'info' },
        { id: 'withdrawn', title: 'Proposed task withdrawn', status: 'open', severity: 'info' },
        { id: 'older', title: 'Overlapping logins', status: 'closed', severity: 'info' },
      ] });
      const alertInfo = (alert) => ({ title: alert.title, text: '', who: '' });
      const run = (fn) => fn(), post = async (path) => { calls.push(path); };
      const toast = () => {}, refresh = async () => {}, reopen = () => {};
      const ic = () => '', auTools = () => '', alChips = () => [], segBtns = () => '';
      ${fn('async function auditAlerts(')}
      return auditAlerts().then((view) => view.pmenu[0].fn());
    `);
    await go(calls);
    expect(calls).toEqual(['/alerts/login/ack']);
  });

  it('shows a plain Export action and only charts comparable time buckets', async () => {
    const empty = { total: 0, problems: 0, denied: 0, countedFrom: null, bars: [], top: [] };
    const one = { at: 1, total: 1, label: '10 PM' };
    const second = { at: 2, total: 2, label: '11 PM' };
    const emptyView = await auditMarkup(empty);
    expect(emptyView.b).toContain('>CSV</button>');
    expect(emptyView.b).not.toMatch(/>Window<|Download one part|still counting|class="stats|audit-log-breakdown/);
    const loneView = await auditMarkup({ ...empty, total: 1, countedFrom: 1, bars: [one, { ...second, total: 0 }] });
    expect(loneView.b).toContain('<div class="audit-log-key meta"><span>1 records</span>');
    expect(loneView.b).not.toMatch(/audit-log-bars|audit-log-breakdown/);
    const chart = await auditMarkup({ ...empty, total: 3, countedFrom: 1, bars: [one, second] });
    expect(chart.b).not.toMatch(/<details|<summary|Activity breakdown/);
    expect(chart.b.match(/data-audit-bar=/g)).toHaveLength(2);
  });

  it('keeps the chart open, with a colour key and each bar stacked by kind', async () => {
    const bars = [
      { at: 1, label: '10 PM', total: 10, problems: 4, denied: 1 },
      { at: 2, label: '11 PM', total: 5, problems: 0, denied: 0 },
    ];
    const calls = (await auditMarkup({ total: 15, problems: 4, denied: 1, countedFrom: 1, bars, top: [] }, 'calls')).b;
    // The key: records, then OK, Failed and Denied with their counts; each applies the matching result filter.
    expect(calls).toContain('<div class="audit-log-key meta"><span>15 records</span>');
    expect(calls).toContain('data-audit-key="0" aria-label="Show ok"><i class="au-sw au-accent" aria-hidden="true"></i>OK <b>11</b>');
    expect(calls).toContain('data-audit-key="1" aria-label="Show failed"><i class="au-sw au-warn" aria-hidden="true"></i>Failed <b>3</b>');
    expect(calls).toContain('data-audit-key="2" aria-label="Show denied"><i class="au-sw au-bad" aria-hidden="true"></i>Denied <b>1</b>');
    // Each bar: accent, amber and red parts in proportion, and a tooltip with the split; empty parts are left out.
    expect(calls).toContain('title="10 PM · 10 · OK 6 · Failed 3 · Denied 1"');
    expect(calls).toContain('<i class="au-accent" style="flex-grow:6"></i><i class="au-warn" style="flex-grow:3"></i><i class="au-bad" style="flex-grow:1"></i></button>');
    expect(calls).toContain('title="11 PM · 5 · OK 5"');
    // Audit: ordinary events and security; Events has no filter of its own, Security opens the Security view.
    const audit = (await auditMarkup({ total: 15, problems: 4, denied: 0, countedFrom: 1, bars, top: [] }, 'audit')).b;
    expect(audit).toContain('<span><i class="au-sw au-accent" aria-hidden="true"></i>Events <b>11</b></span>');
    expect(audit).toContain('data-audit-key="1" aria-label="Show security"');
    expect(audit).not.toContain('Denied');
    const files = (await auditMarkup({ total: 15, problems: 4, denied: 1, countedFrom: 1, bars, top: [] }, 'files')).b;
    expect(files).toContain('<i class="au-sw au-accent" aria-hidden="true"></i>Reads and edits <b>11</b>');
    expect(files).toContain('<i class="au-accent" style="flex-grow:6"></i><i class="au-warn" style="flex-grow:3"></i><i class="au-bad" style="flex-grow:1"></i></button>');
    const stack = new Function(`${line('const AU_STACK = ')}\nreturn AU_STACK;`)();
    expect(stack.calls.map((part: unknown[]) => part[2])).toEqual([{ result: 'ok', mode: 'all' }, { result: 'failed', mode: 'all' }, { result: 'denied', mode: 'all' }]);
    expect(stack.audit[1][2]).toEqual({ mode: 'problems' });
    expect(stack.files.map((part: unknown[]) => part[2])).toEqual([null, { mode: 'problems' }, null]);
    expect(js).toContain("$$('[data-audit-key]').forEach((b) => b.onclick = () => relaunch(AU_STACK[tab][Number(b.dataset.auditKey)][2]));");
  });

  it('builds one row: the search box with the chips, the segment, then Filters with the chip count', () => {
    const t = line('const auTools = ');
    expect(t).toContain('${seg}${time}${filterBtn(more, chips.length)}${exportButton}');
    const chip = new Function(`${line('const auChip = ')}\nreturn auChip('sev', 'Critical', 'severity');`)();
    expect(chip).toEqual({ label: 'Critical', name: 'Remove the severity filter Critical', attrs: 'data-au-rm="sev"' });
  });

  it('places search, mode, time, filters and CSV before the chart on all three log tabs', async () => {
    for (const tab of ['audit', 'calls', 'files']) {
      const { b } = await auditMarkup({ total: 0, countedFrom: null, bars: [], top: [] }, tab);
      const points = ['id="alogQ"', 'data-audit-mode', 'data-audit-window', 'id="alogMore"', 'data-audit-export', 'class="pcard audit-log-results"'].map((part) => b.indexOf(part));
      expect(points[0]).toBeGreaterThan(-1);
      expect(points.every((n, i) => i === 0 || n > points[i - 1])).toBe(true);
    }
  });

  it('wires the box in place: live search, chip removal, the ✕ clears every chip and the text', () => {
    const b = fn('function auBind(');
    expect(b).toContain('csrchSet(form, ch, `data-cs-filt="${more}"`); setFilterCount(more, ch.length); draw();');
    expect(b).toContain("form.onsubmit = (e) => { e.preventDefault(); set(q.value.trim().toLowerCase()); };");
    expect(b).toContain("if (rm) { F[rm.dataset.auRm] = ''; redraw(); q.focus(); } else if (e.target.closest('[data-au-clr]')) { clear(); q.value = ''; set(''); q.focus(); }");
  });

  it('uses the toolbar on all four tabs and takes the search out of every Filters sheet', () => {
    // Audit, Calls and Files share auditList (below); Alerts keeps its own list.
    const tabs: [string, string, string][] = [['function auditAlerts(', 'alQ', 'alMore']];
    for (const [h, q, more] of tabs) {
      const t = tab(h);
      expect(t, h).toContain(`auTools('${q}', `);
      expect(t, h).toContain(`auBind('${q}', '${more}', `);
      expect(t, h).not.toMatch(/vtools\(|type="search"|<span class="vlabel">Search<\/span>/);
      expect(t, h).toContain('>Clear filters</button>');
    }
  });

  it('keeps the segment and Filters on one line under the box on a phone', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
    expect(css).toContain('#workspaceView:is([data-area=vault],[data-area=log]) .ltb>.seg{flex:1 1 0;min-width:0}');
    expect(css).toContain('#workspaceView:is([data-area=vault],[data-area=log]) .ltb>.btn{flex:none}');
  });

  it('shows each tab\'s filters as chips, never a default', () => {
    const al = new Function(`${line('const AL_SEV = ')}\nconst AL_F = { status: 'open', sev: '', q: 'x' };\n${line('const auChip = ')}\n${line('const alChips = ')}\nconst a = alChips(); AL_F.status = ''; AL_F.sev = 'critical'; return [a, alChips()];`)();
    expect(al[0]).toEqual([]);
    expect(al[1].map((c: { attrs: string }) => c.attrs)).toEqual(['data-au-rm="status"', 'data-au-rm="sev"']);
    expect(al[1][0].label).toBe('All states');
    const paged = tab('function auditList(');
    expect(paged).toContain("api(path+'?'+filters)");
    expect(paged).toContain("auTools('alogQ','Search '+LOG_TABS[tab].toLowerCase(),{ q:filters.get('q') || '' },chips,modes,'alogMore',time,csv)");
    expect(paged).toContain("if (chip) relaunch({ [chip.dataset.auRm]:null });");
    expect(paged).toContain("else if (e.target.closest('[data-au-clr]')) relaunch(Object.fromEntries(filterKeys.map((key) => [key,null])));");
    expect(fn('function auditFilterSheet(')).toContain('>Clear filters</button>');
    expect(paged).toContain('Show 50 more');
    expect(paged).toContain('Search further');
  });

  it('opens one person\'s audit in the shared list, with the person and the acts filter as chips (D6.10)', () => {
    expect(js).not.toContain('function auditEvents(');
    expect(js).not.toContain("'/audit?limit=200'");
    expect(line("    if (tab === 'audit' && r) return ")).toContain("auditList('audit', auditPersonArgs(r, k, pre))");
    // eslint-disable-next-line no-new-func
    const args = new Function('labels', `const peopleLabels = () => labels;\n${fn('function auditPersonArgs(')}\nreturn auditPersonArgs;`);
    const acts = { acts: { kind: 'decider', query: 'decider=1', label: 'Decider acts' } };
    expect(args(acts)('usr_1', '', '')).toBe('w=30d&mode=all&actor_kind=admin&actor_id=usr_1');
    expect(args(acts)('usr_1', 'decider', 'merge')).toBe('w=30d&mode=all&actor_kind=admin&actor_id=usr_1&decider=1&q=merge');
    // Without the slot, an acts kind in an old link adds nothing.
    expect(args(null)('usr_1', 'decider', '')).toBe('w=30d&mode=all&actor_kind=admin&actor_id=usr_1');
    expect(fn('async function auditList(')).toContain("const filterKeys = [...Object.keys(AU_WHAT),...(tab === 'audit' ? auActsKeys() : []),'q'];");
    const label = fn('function auditListLabel(');
    expect(label).toContain("if (key === 'actor_id') return AUD_REF.users?.get(value)");
    expect(label).toContain('if (auActsKeys().includes(key)) return peopleLabels()?.acts?.label || value;');
  });
});

describe('console: Vault Activity toolbar', () => {
  it('uses the same row, with a kind the segment does not offer as a chip', () => {
    const t = fn('function vaultTimeline(');
    expect(t).toContain("const tools = auTools('vaQ', 'Search activity', VA_F, vaChips(), ");
    expect(t).toContain("</div>`, 'vaFilt');");
    const ch = new Function(`${line('const VA_KINDS = ')}\nconst VA_F = { kind: '', q: 'x' };\n${line('const auChip = ')}\n${line('const vaChips = ')}\nconst r = [vaChips()]; VA_F.kind = 'read'; r.push(vaChips()); VA_F.kind = 'denied'; r.push(vaChips()); return r;`)();
    expect(ch[0]).toEqual([]);
    expect(ch[1]).toEqual([]);
    expect(ch[2]).toEqual([{ label: 'Denied', name: 'Remove the kind filter Denied', attrs: 'data-au-rm="kind"' }]);
  });

  it('takes the search out of Filters and gives the Filters button its own id (vaMore is the file menu)', () => {
    const sh = fn('function openVaultFilters(');
    expect(sh).not.toMatch(/type="search"|id="vaQ"/);
    expect(sh).toContain("$('#vaClear', sh).onclick = () => { VA_F.kind = ''; $('#vaKind', sh).value = ''; redraw(); };");
    expect(js).toContain("const redraw = auBind('vaQ', 'vaFilt', VA_F, vaChips, vaultTimelineFilter, () => { if (vaChips().length) VA_F.kind = ''; });");
    expect(js).toContain("$('#vaFilt').onclick = (e) => openVaultFilters(e.currentTarget, redraw);");
    expect(js.match(/id="vaMore"/g)).toHaveLength(1);
  });
});

describe('console: Auditing paging and the Custom window', () => {
  it('keeps the runs the operator opened, with their loaded rows, when Show 50 more redraws the list (A7)', () => {
    const list = fn('async function auditList(');
    expect(list).toContain("const kept = new Map($$('[data-audit-run]',body).filter((x) => x.open && x.dataset.loaded)");
    expect(list).toContain("if (members) { $('[data-audit-members]',item).replaceWith(members); item.dataset.loaded = '1'; item.open = true; }");
  });

  it('names the 500-record cap instead of only asking to narrow (D6.9)', () => {
    expect(line('const AUDIT_PAGE_CAP = ')).toContain('The list stops at 500 records.');
    expect(fn('async function auditList(')).toContain("next ? '<p class=\"meta\">'+AUDIT_PAGE_CAP+'</p>'");
  });

  it('fills the Custom sheet with the viewer\'s own dates, and a day bar ends where the next begins (D6.9)', () => {
    // eslint-disable-next-line no-new-func
    const date = new Function(line('const logLocalDate = ') + ' return logLocalDate;')() as (ms: number) => string;
    const late = new Date(2026, 2, 1, 23, 30).getTime();
    expect(date(late)).toBe('2026-03-01');
    expect(date(new Date(2026, 11, 31, 0, 5).getTime())).toBe('2026-12-31');
    const list = fn('async function auditList(');
    expect(list).toContain("logDateSheet('Custom audit window'");
    expect(fn('function logDateSheet(')).toContain('end.setDate(end.getDate() + 1)');
    expect(list).not.toContain('toISOString().slice(0,10)');
    expect(list).toContain('end = bars[index+1]?.at ?? item.at+');
  });
});

describe('console: Auditing export', () => {
  it('downloads CSV directly and reads the next part from the final line', () => {
    // eslint-disable-next-line no-new-func
    const cursor = new Function(fn('function auditExportCursor(') + ' return auditExportCursor;')() as (tail: string) => string;
    expect(cursor('"a","b"\n# capped: yes; next: abc\n')).toBe('abc');
    expect(cursor('"a","b"\n# capped: yes; next: inside-field\n# capped: no; next: \n')).toBe('');
    const list = fn('async function auditList(');
    expect(list).not.toContain('auExpF');
    expect(list).toContain("'&format=csv'");
    expect(list).not.toContain("headers.get('x-audit-next')");
  });
});
