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
const auditMarkup = new Function('summary', `
  ${['LOG_WINDOWS', 'LOG_HOURS', 'LOG_PATH', 'LOG_PROBLEMS', 'AU_WHAT'].map((key) => line('const ' + key + ' = ')).join('\n')}
  const LOG_TABS = { calls: 'Calls' };
  const api = async (url) => url.includes('/summary?') ? summary : { rows: [] };
  const esc = (value) => String(value);
  const auTools = () => '';
  ${fn('async function auditList(')}
  return auditList('calls');
`);

describe('console: Auditing toolbar', () => {
  it('shows a plain Export action and only charts comparable time buckets', async () => {
    const empty = { total: 0, problems: 0, denied: 0, countedFrom: null, bars: [], top: [] };
    const one = { at: 1, total: 1, label: '10 PM' };
    const second = { at: 2, total: 2, label: '11 PM' };
    const emptyView = await auditMarkup(empty);
    expect(emptyView.b).toContain('data-audit-export>Export filtered records</button>');
    expect(emptyView.b).not.toMatch(/>Window<|Download one part|still counting|class="stats|audit-log-breakdown/);
    const loneView = await auditMarkup({ ...empty, total: 1, countedFrom: 1, bars: [one, { ...second, total: 0 }] });
    expect(loneView.b).toContain('<p class="meta">1 records');
    expect(loneView.b).not.toMatch(/audit-log-bars|audit-log-breakdown/);
    const chart = await auditMarkup({ ...empty, total: 3, countedFrom: 1, bars: [one, second] });
    expect(chart.b).toContain('<details class="audit-log-breakdown">');
    expect(chart.b.match(/data-audit-bar=/g)).toHaveLength(2);
  });

  it('builds one row: the search box with the chips, the segment, then Filters with the chip count', () => {
    const t = line('const auTools = ');
    expect(t).toContain('<div class="ltb">${chipSearch({ attrs: `id="${id}"`, label, value: F.q, chips, clear: \'data-au-clr\', more: `data-cs-filt="${more}"` })}${seg}${filterBtn(more, chips.length)}</div>');
    const chip = new Function(`${line('const auChip = ')}\nreturn auChip('sev', 'Critical', 'severity');`)();
    expect(chip).toEqual({ label: 'Critical', name: 'Remove the severity filter Critical', attrs: 'data-au-rm="sev"' });
  });

  it('wires the box in place: live search, chip removal, the ✕ clears every chip and the text', () => {
    const b = fn('function auBind(');
    expect(b).toContain('csrchSet(form, ch, `data-cs-filt="${more}"`); setFilterCount(more, ch.length); draw();');
    expect(b).toContain("form.onsubmit = (e) => { e.preventDefault(); set(q.value.trim().toLowerCase()); };");
    expect(b).toContain("if (rm) { F[rm.dataset.auRm] = ''; redraw(); q.focus(); } else if (e.target.closest('[data-au-clr]')) { clear(); q.value = ''; set(''); q.focus(); }");
  });

  it('uses the toolbar on all four tabs and takes the search out of every Filters sheet', () => {
    const tabs: [string, string, string][] = [['function auditAlerts(', 'alQ', 'alMore'], ['function auditEvents(', 'auQ', 'auMore']];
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
    expect(paged).toContain("auTools('alogQ','Search '+LOG_TABS[tab].toLowerCase(),{ q:filters.get('q') || '' },chips,modes,'alogMore')");
    expect(paged).toContain("if (chip) relaunch({ [chip.dataset.auRm]:null });");
    expect(paged).toContain("else if (e.target.closest('[data-au-clr]')) relaunch(Object.fromEntries(filterKeys.map((key) => [key,null])));");
    expect(fn('function auditFilterSheet(')).toContain('>Clear filters</button>');
    expect(paged).toContain('Show 50 more');
    expect(paged).toContain('Search further');
    const ev = tab('function auditEvents(');
    expect(ev).toContain("F.from && auChip('from', 'From ' + F.from, 'date'), F.to && auChip('to', 'To ' + F.to, 'date')");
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
