/**
 * Team settings as cards and square tags (docs/design-guidelines.md, Team settings). The Team card, the team.approvals slot's
 * card beside it, and the How it works groups run from app.js with stubbed helpers and slots; the binding, the save and the
 * styles read the source. Who decides itself is the Users module's (users/test/console-team-deciders.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fn = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}', i) + 2); };
const line = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n', i)); };

type Row = { title?: string; meta?: string; trail?: string; lead?: string };
/** The console slots a module filled, by name; empty is core alone. */
const SLOTS: Record<string, any> = {};
function withSlots<T>(fills: Record<string, unknown>, run: () => T): T { Object.assign(SLOTS, fills); try { return run(); } finally { for (const k of Object.keys(fills)) delete SLOTS[k]; } }
const BOARD = { label: 'People can see the task board', tip: 'Read only.' };
const built = (() => {
  const src = [line('const tsTag = '), line('const tsCard = '), line('const tmgBtn = '), line('const tmgUi = '), line('const switchBtn = '), line('const twRow = '),
    fn('function tmgSettingsHtml('), fn('function teamWorkflow('), 'return { tmgSettingsHtml, teamWorkflow };'].join('\n');
  const stubs: Record<string, unknown> = {
    esc: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ic: (n: string) => `<i-${n}/>`, info: (tip: string) => `<info>${tip}</info>`, pill: (k: string, tone: string) => `<pill ${tone}>${k}</pill>`,
    row: (o: Row) => `<row>${o.lead}|${o.title}|${o.meta}|${o.trail || ''}</row>`, none: (_: string, label: string) => `<none>${label}</none>`,
    initials: (s: string) => s.split(' ').map((w) => w[0]).join(''), plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    cap: (s: string) => s[0].toUpperCase() + s.slice(1), ACTN: { 'fs.list': 'List', 'fs.read': 'Read', 'fs.delete': 'Delete' }, S: { tpl: [] },
    slot: (name: string) => SLOTS[name] ?? null,
  };
  return new Function(...Object.keys(stubs), src)(...Object.values(stubs)) as {
    tmgSettingsHtml: (t: unknown, mg: unknown) => string; teamWorkflow: (t: unknown, mg: unknown) => string;
  };
})();

const project = { id: 'prj_1', name: 'Harbour survey', key: 'HBR', missed_warnings: false };
const part = [{ key: 'SURV', title: 'Depth survey of the basins' }, { key: 'TIDE', title: 'Tide tables' }];
const T = (over: Record<string, unknown> = {}) => ({ id: 'tm_1', name: 'Harbour crew', project_id: 'prj_1', keywords: ['survey', 'harbour'], project_keywords: ['harbour', 'research'],
  lease_minutes: 30, recruiting: 'off', recruit_max: 4, recruit_days: 7, recruit_roles: ['worker'], task_tags: [{ tag: 'ui', name: 'UI' }], ...over });
const MG = (over: Record<string, unknown> = {}) => ({ project, part, appr: null, rule: { state: 'off' }, ...over });
/* The cards of a page, by title, each with the ids and tags inside it. */
const cards = (html: string) => html.split('<section class="ts-card').slice(1).map((c) => ({
  title: (c.match(/<h3[^>]*>([^<]*)/) || [])[1], cls: c.slice(0, c.indexOf('"', 1)).trim(), body: c,
  ids: [...c.matchAll(/id="(tw\w+|tmg\w+)"/g)].map((m) => m[1]),
  tags: [...c.matchAll(/<span class="ts-tag( acc)?"(?: title="([^"]*)")?>([^<]*)<\/span>/g)].map((m) => ({ acc: !!m[1], title: m[2], label: m[3] })),
}));

describe('team settings: the Team card, and the team.approvals slot beside it', () => {
  it('shows the team as a card: name, "Project · keywords", one Edit button, and the part as accent square tags', () => {
    const [team] = cards(built.tmgSettingsHtml(T(), MG()));
    expect(team.title).toBe('Harbour crew');
    expect(team.body).toContain('<p class="ts-sub"><span title="Harbour survey · HBR">Harbour survey</span> · <span>survey, harbour<span title="Matched through the project"> · from the project: research</span></span></p>');
    expect(team.ids).toEqual(['tmgEdit', 'tmgPart']);
    expect(team.body).toContain('aria-haspopup="dialog"');
    expect(team.tags).toEqual([{ acc: true, title: 'SURV Depth survey of the basins', label: 'SURV' }, { acc: true, title: 'TIDE Tide tables', label: 'TIDE' }]);
    expect(team.body).not.toContain('class="kv"');
  });
  it('says when the part is empty or could not load, and drops the part without a project', () => {
    expect(cards(built.tmgSettingsHtml(T(), MG({ part: [] })))[0].body).toContain('<p class="faint">Nothing yet</p>');
    expect(cards(built.tmgSettingsHtml(T(), MG({ part: null })))[0].body).toContain('<p class="faint">Could not load</p>');
    const C = cards(built.tmgSettingsHtml(T({ project_id: null, project_keywords: [] }), MG({ project: null, part: [] })));
    expect(C).toHaveLength(1);
    expect(C[0].ids).toEqual(['tmgEdit']);
    expect(C[0].body).toContain('No project');
  });
  it('core alone draws the Team card only: no Who decides, no deciders', () => {
    const html = built.tmgSettingsHtml(T(), MG());
    expect(cards(html).map((c) => c.title)).toEqual(['Harbour crew']);
    expect(html).not.toMatch(/decide/i);
  });
  it('draws the slot\'s card after the Team card, with what it read and core\'s cards, tags and buttons', () => {
    const seen: any[] = [];
    const fill = { card: (t: any, mg: any, ui: any) => { seen.push(ui); return ui.tsCard('<h3>People</h3>', `<p>${mg.appr.n} for ${t.name}</p>${ui.tsTag(ui.actionName('fs.read'))}${ui.tsTag(ui.actionName('fs.restore'))}`, { label: 'People', act: ui.tmgBtn('tmgX', 'Change', 'Change people') }); } };
    const C = withSlots({ 'team.approvals': fill }, () => cards(built.tmgSettingsHtml(T(), MG({ appr: { n: 2 } }))));
    expect(C.map((c) => c.title)).toEqual(['Harbour crew', 'People']);
    expect(C[1].body).toContain('<p>2 for Harbour crew</p>');
    expect(C[1].ids).toEqual(['tmgX']);
    expect(C[1].tags.map((x) => x.label)).toEqual(['Read', 'Restore']);
    expect(seen[0].initials('Avery Lund')).toBe('AL');
  });
});

describe('team settings: How it works in grouped cards', () => {
  const all = ['twClose', 'twCoord', 'twRecDone', 'twWakeAll', 'twNudge', 'twStall', 'twLease', 'twDecide', 'twRule', 'twRec', 'twRecMax', 'twRecDays', 'twRecTpl', 'twMissed', 'twRev', 'twIntake', 'twFoundCap', 'twTags', 'twBoard'];
  it('splits the switches into Reviews, Wakes and nudges, Blueprint, Recruiting and Whole project, and removes no setting', () => {
    const html = withSlots({ 'team.board': BOARD }, () => built.teamWorkflow(T(), MG())), C = cards(html);
    expect(C.map((c) => [c.title, c.cls, c.ids])).toEqual([
      ['Reviews', 'ts-sw', ['twClose', 'twCoord', 'twRecDone']],
      ['Wakes and nudges', 'ts-sw', ['twWakeAll', 'twNudge', 'twStall', 'twLease']],
      ['Blueprint', 'ts-sw', ['twDecide', 'twRule']],
      ['Recruiting', 'ts-sw', ['twRec', 'twRecMax', 'twRecDays', 'twRecTpl']],
      ['Whole project', 'ts-wide', ['twMissed', 'twRev', 'twIntake', 'twFoundCap', 'twTags', 'twBoard']],
    ]);
    expect(C.flatMap((c) => c.ids).sort()).toEqual([...all].sort());
    // The small cards share the grid; the project-wide card follows it. Every control stays inside a .tw, which the save binds.
    expect(html.startsWith('<div class="tw ts-grid">')).toBe(true);
    expect(html.indexOf('</div><section class="ts-card ts-wide"')).toBeGreaterThan(html.lastIndexOf('aria-label="Recruiting"'));
    expect(C.every((c) => c.body.includes('<div class="tw ts-rows">'))).toBe(true);
    expect(C[4].body).toContain('For every team in Harbour survey');
    // Each setting keeps its info tooltip (16 rows, and Recruit limits).
    const sw = [...html.matchAll(/<div class="tw-row[^"]*"[^>]*><div class="tw-l"><b>([^<]+)<\/b>(<info>)?/g)];
    expect(sw.length).toBe(17);
    expect(sw.filter((m) => !m[2]).map((m) => m[1])).toEqual([]);
    // Task tags are square tags too.
    expect(C[4].tags).toEqual([{ acc: false, title: 'UI', label: 'UI' }]);
  });
  it('without a project keeps the team settings and leaves out the project cards', () => {
    const C = withSlots({ 'team.board': BOARD }, () => cards(built.teamWorkflow(T({ project_id: null }), MG({ project: null, rule: null }))));
    expect(C.map((c) => c.title)).toEqual(['Reviews', 'Wakes and nudges', 'Recruiting']);
  });
  it('draws the shared board switch only from the team.board slot, in its words', () => {
    const own = cards(built.teamWorkflow(T(), MG()))[4];
    expect(own.ids).toEqual(['twMissed', 'twRev', 'twIntake', 'twFoundCap', 'twTags']);
    const filled = withSlots({ 'team.board': BOARD }, () => built.teamWorkflow(T({ board_shared: true }), MG()));
    expect(filled).toContain('<div class="tw-l"><b>People can see the task board</b><info>Read only.</info></div>');
    expect(filled).toContain('id="twBoard"');
  });
  it('lays the page out as cards: auto-fit at 240 px, square tags, one column on a phone', () => {
    expect(css).toContain('.tw.ts-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:var(--s3)}');
    expect(css).toContain('.ts-top{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:var(--s3)}');
    const tag = css.slice(css.indexOf('.ts-tag{'), css.indexOf('}', css.indexOf('.ts-tag{')));
    expect(tag).toContain('border-radius:var(--r-chip)');
    expect(tag).toContain('text-overflow:ellipsis');
    expect(css).toMatch(/\.ts-tag\.acc\{[^}]*background:var\(--accent-soft\);color:var\(--accent-t\)/);
    expect(css).toContain('.ts-sw .tw-row:has(.seg),.ts-sw .tw-row:has(.tw-recf){flex-direction:column;align-items:stretch;gap:var(--s2)}');
    // The Who decides styles are the Users module's.
    expect(css).not.toMatch(/\.ts-who|\.tmg-acts|\.tmg-reset/);
  });
});

describe('team settings: actions and saving', () => {
  const bind = fn('function tmgSettingsBind(');
  const view = js.slice(js.indexOf('VIEWS.tsettings = async'), js.indexOf('/* Project settings → Tags'));
  it('opens the existing rename, project and keyword sheets from the one Edit menu', () => {
    expect(bind).toContain("eb.onclick = () => openMenu([{ label: 'Rename', icon: 'edit', fn: () => rename(eb) },");
    expect(bind).toContain("{ label: mg.project || t.project_id ? 'Change project and part' : 'Choose a project', icon: 'proj', fn: () => projSheet(eb) },");
    expect(bind).toContain("{ label: 'Change keywords', icon: 'tag', fn: () => keywords(eb) }], eb);");
    expect(bind).toContain("await api(tp, 'PATCH', { name: n })");
    expect(bind).toContain("await api(tp, 'PATCH', { keywords: kw })");
    expect(bind).toContain("await api(tp + '/project', 'PUT', { project_id: pid, owns })");
    expect(bind).not.toMatch(/\$\('#tmg(Name|Kw|Proj)'\)/);
  });
  it('leaves who decides to the team.approvals slot: it reads, draws and binds, and core calls no deciders route', () => {
    expect(bind).toContain("slot('team.approvals')?.bind(t, mg, tmgUi(reopen));");
    expect(fn('async function tmgLoad(')).toContain('approvals.load(t)');
    expect(js).not.toContain('/deciders');
  });
  it('saves every setting as before, with one accent button on the page', () => {
    for (const id of ['twClose', 'twCoord', 'twNudge', 'twWakeAll', 'twRecDone', 'twLease', 'twStall']) expect(view).toContain(`$('#${id}')`);
    expect(view).toContain("$$('.tw [role=switch]').forEach((b) => (b.onclick = () => { markEdited(); flipSwitch(b); }));");
    expect(view.match(/btn pri/g)).toHaveLength(1);
    expect(built.tmgSettingsHtml(T(), MG()) + withSlots({ 'team.board': BOARD }, () => built.teamWorkflow(T(), MG()))).not.toMatch(/class="btn[^"]*\bpri\b/);
  });
});
