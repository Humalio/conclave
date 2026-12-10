/**
 * Teams list pills (docs/dashboard-ux.md, Teams list). The pill helpers and the sheet's body are loaded from public/app.js in vm:
 * each pill is a button naming its kind, the sheet lists one team's Needs you rows with the clicked kind first, a backlog row
 * carries Accept and Reject, an empty list says "Nothing waits on you here", and the sheet holds an "Open team" link.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };

const ctx: Record<string, any> = {};
vm.createContext(ctx);
vm.runInContext([
  slice('const esc = ', '\n'),
  slice('const tmPills = ', 'let TM_SHEET'),
  "var nyCard = (r) => `<article data-ny-row=\"${esc(r.id)}\">${esc(r.title)}${(r.actions || []).map((a) => `<button data-ny=\"${esc(r.id + '|' + a.id)}\">${esc(a.label)}</button>`).join('')}</article>`; var awCard = (r) => `<article data-ny-row=\"${esc(r.id)}\">${esc(r.title)}<button data-ny-dis=\"${esc(r.record + '|' + r.episode)}\">Dismiss</button></article>`;",
  "var nyCards = (rows) => rows.map((r) => `<article data-ny-row=\"${esc(r.id)}\">${esc(r.title)}${(r.actions || []).map((a) => `<button data-ny=\"${esc(r.id + '|' + a.id)}\">${esc(a.label)}</button>`).join('')}</article>`);",
  'this.lib = { tmPills, tmPillBtn, tmSheetRows, tmSheetHtml };'].join('\n'), ctx);
const L = ctx.lib;
const team = { id: 'team_1', name: 'Analysis <x>' };
const row = (id: string, kind: string, team_id = 'team_1', actions: { id: string; label: string }[] = []) => ({ id, kind, title: id, scope: { team_id }, actions });

describe('the pills on a team row', () => {
  it('routes the backlog badge to the whole team backlog and the other badges to attention', () => {
    const p = L.tmPills({ asks: 2, blocked: 1, stalled: 1, backlog: 3 });
    expect(p.map((x: string[]) => [x[1], x[2]])).toEqual([['2 waiting on you', 'asks'], ['1 blocked', 'blocked'], ['1 stalled', 'stalled'], ['3 in backlog', 'backlog']]);
    const b = L.tmPillBtn(team, p[3]);
    expect(b).toMatch(/^<button type="button" class="pill info pill-btn tl-pb" data-tm-pill="team_1\|backlog"/);
    expect(b).toContain('aria-label="3 in backlog: Analysis &lt;x&gt;"');
    expect(b).not.toContain('aria-haspopup');
    expect(L.tmPillBtn(team, p[0])).toContain('aria-haspopup="dialog"');
    expect(js).toContain("const tpb = t.closest('[data-tm-pill]'); if (tpb)");
    expect(js).toContain("if (k === 'backlog') openD('tasks', id + '|backlog'); else tmSheet(id, k);");
    // The pill handler runs before the row's own: the row still opens the team.
    expect(js.indexOf("t.closest('[data-tm-pill]')")).toBeLessThan(js.indexOf("const tmm = t.closest('[data-team]')"));
  });
});

describe('the "waiting on you" sheet', () => {
  const items = [row('q1', 'question', 'team_1', [{ id: 'answer', label: 'Answer' }]), row('x', 'question', 'team_2'), row('u1', 'unblock', 'team_1', [{ id: 'unblock', label: 'Unblock' }]),
    row('b1', 'backlog', 'team_1', [{ id: 'accept', label: 'Accept' }, { id: 'reject', label: 'Reject' }])];
  // Stalled members are For awareness rows, as the hub sends them (needsYou.ts awareness()), never in items.
  const ny = { items, awareness: { items: [{ ...row('s1', 'stalled'), record: 'member:team_1:a', episode: '5' }, { ...row('s2', 'stalled', 'team_2'), record: 'member:team_2:b', episode: '6' }] } };
  it('lists only this team, backlog first when its pill was clicked, else the default order', () => {
    expect(L.tmSheetRows(ny, 'team_1', 'backlog').map((r: any) => r.id)).toEqual(['b1', 'q1', 'u1', 's1']);
    expect(L.tmSheetRows(ny, 'team_1', 'blocked').map((r: any) => r.id)).toEqual(['u1', 'b1', 'q1', 's1']);
    expect(L.tmSheetRows(ny, 'team_1', 'stalled').map((r: any) => r.id)).toEqual(['s1', 'b1', 'q1', 'u1']);
    expect(L.tmSheetRows(ny, 'team_1', 'asks').map((r: any) => r.id)).toEqual(['q1', 'b1', 'u1', 's1']);
  });
  it('gives a backlog row Accept and Reject with the same data-ny routes as Needs you', () => {
    const h = L.tmSheetHtml(team, L.tmSheetRows(ny, 'team_1', 'backlog'));
    expect(h).toContain('data-ny="b1|accept">Accept');
    expect(h).toContain('data-ny="b1|reject">Reject');
    expect(h).toContain('data-ny-filter="team=team_1"');
    expect(h).not.toContain('Open team');
  });
  it('draws a stalled member as the For awareness card with Dismiss, and the stalled pill lists it first', () => {
    const rows = L.tmSheetRows(ny, 'team_1', 'stalled');
    expect(rows[0].id).toBe('s1');
    const h = L.tmSheetHtml(team, rows);
    expect(h).toContain('data-ny-dis="member:team_1:a|5">Dismiss');
    expect(h).not.toContain('s2');
  });
  it('opens the team when a pill has nothing to list, never an empty sheet', () => {
    const src = slice('function tmSheet(', '\n}\n');
    expect(src).toContain("if (!rows.length && !TM_SHEET?.act) { TM_SHEET = null; openD('team', id); return; }");
    expect(L.tmSheetRows({ items: [], awareness: { items: [] } }, 'team_1', 'blocked')).toEqual([]);
  });
  it('says "Nothing waits on you here" when the list is empty, and still offers Open team', () => {
    const h = L.tmSheetHtml(team, []);
    expect(h).toContain('Nothing waits on you here');
    expect(slice('function tmSheet(', '\n}\n')).toContain('headerActions:');
    expect(slice('function tmSheet(', '\n}\n')).toContain('data-sheet-close>Open team');
    expect(h).not.toContain('data-ny=');
  });
  it('is the wide dialog, redraws after an action and closes itself when empty, full screen on a phone', () => {
    const src = slice('function tmSheet(', '\n}\n');
    expect(src).toContain("`${t.name} · waiting on you`");
    expect(src).toContain("cls: 'wide tm-nysh'");
    expect(src).toContain('if (!rows.length) setTimeout');
    expect(slice('async function nyAfter()', '/* A design to decide')).toContain('tmSheet(k.id, k.kind)');
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
    expect(css).toMatch(/@media \(max-width:767\.98px\)\{\.sheet\.tm-nysh\{top:0;max-height:none;height:100dvh/);
  });
});

describe('the sheet uses a large screen', () => {
  const css2 = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
  it('is up to 1200 px wide and 90% tall from 768 px, with the other wide sheets left alone', () => {
    expect(css2).toContain('@media (min-width:768px){.sheet.wide.tm-nysh{width:min(1200px,92vw);max-height:90dvh}}');
    // Every other wide sheet takes the shared dialog width (about 70% of the window).
    expect(css2).not.toContain('.sheet.wide{width:');
  });
  it('lays the cards in two columns from 1100 px and three from 1600 px; one column below, the empty note across', () => {
    expect(css2).toContain('@media (min-width:1100px){.tm-ny{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))');
    expect(css2).toContain(':has(.tm-ny-context[open])){grid-column:1/-1}');
    expect(css2).toContain('@media (min-width:1600px){.tm-ny{grid-template-columns:repeat(3,minmax(0,1fr))}}');
    expect(css2).toContain('.tm-ny{display:flex;flex-direction:column;gap:var(--s3)');
    expect(css2).toContain('@media (max-width:767.98px){.sheet.tm-nysh{top:0;max-height:none;height:100dvh');
  });
});

describe('the pills sit straight and are not clipped in the row', () => {
  const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
  const rule = (sel: string) => {
    const at = css.split('\n').filter((l) => l.startsWith(sel + '{')); // one rule per line in this file
    return at.map((l) => l.slice(sel.length + 1, l.indexOf('}')));
  };
  it('a pill button is the same box as any pill, also in the info tone (button.info made it a round 16px icon button)', () => {
    expect(rule('.pill')[0]).toContain('height:20px');
    const tl = rule('.pill.tl-pb').join(';');
    for (const d of ['display:inline-flex', 'width:auto', 'height:20px', 'padding:2px var(--s2)', 'border-radius:var(--r-chip)']) expect(tl, d).toContain(d);
    expect(rule('.pill.tl-pb::before').join(';')).toContain('content:none');
    // The rules it has to beat are tag.class or single-class ones, so the compound selector wins whatever the order.
    expect(rule('button.info')[0]).toContain('height:var(--icon)');
    expect(rule('.tl-at')[0]).toContain('height:var(--s5)');
  });
});
