/* The one-row page header (docs/design-guidelines.md, Page header): team and project screens and everything inside them put
   ‹, the crumbs, the title and the actions on one 56 px row; the workspace screens keep their own header; on phones the team
   page has no button row under the app bar, its team controls are in the app bar's ⋯. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8').replace(/\r\n/g, '\n');
const fnSrc = (head: string) => { const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i)); };
const teamScreens = new Set(/const TEAM_SCREENS = new Set\(\[([^\]]*)\]\)/.exec(js)![1]!.match(/[a-z]+/g));
const rule = (sel: string) => { const m = new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&')}\\{([^}]*)\\}`).exec(css); expect(m, sel).not.toBeNull(); return m![1]!; };

describe('one-row page header', () => {
  it('applies to every screen with a trail, the team and project screens and registered one-row screens', () => {
    for (const t of ['team', 'tasks', 'members', 'tsettings', 'tdirs', 'tchats', 'tses', 'decisions', 'task', 'blueprint', 'bp']) expect(teamScreens.has(t), t).toBe(true);
    for (const t of ['vault', 'knowledge', 'security', 'keys', 'pcs', 'pc', 'log', 'feedback', 'fbr', 'ideas', 'idea', 'sessions', 'ses', 'topology', 'chats', 'room', 'directives', 'directive', 'needs', 'backlog']) expect(teamScreens.has(t), t).toBe(false);
    const open = fnSrc('async function openD(');
    expect(open).toContain("$('#viewHeader').classList.toggle('one', !!trail.back || TEAM_SCREENS.has(type) || type === 'roadmap' || !!moduleScreens.get(type)?.headerRow || !!r.one);");
    expect(open).toContain("$('#dT').innerHTML = titleAfterCrumbs(r.t, navTrail(type, arg));");
    // A Library item's two-row grid is only for a header that is not one row.
    expect(css).toContain('#workspaceView[data-view=litem]>.dh:not(.one)>h2{grid-area:2/1/3/-1}');
    expect(open).toContain("classList.toggle('rt', !!r.one && !TEAM_SCREENS.has(type))");
    expect(open).toMatch(/const ready = r\.after\?\.\(\);\n\s+fitHeader\(\);/);
  });

  it('lets a screen outside the team set put its title at the right end of the back-button row (Needs you)', () => {
    const ny = fnSrc('VIEWS.needs = ');
    expect(ny).toContain("here: { label: 'Needs you' }, one: true,");
    expect(ny).not.toContain('ny-aside');
    expect(ny).not.toContain('${head}');
    expect(rule('.dh.one.rt h2')).toContain('margin-left:auto');
    expect(css).toContain('@media (max-width:719.98px){.dh.one.rt{flex-wrap:wrap');
  });

  it('keeps it on one 56 px row: nothing wraps and the actions never shrink', () => {
    expect(rule('.dh.one')).toMatch(/flex-wrap:nowrap;height:56px;min-height:56px/);
    expect(rule('.dh.one>.trail')).toContain('margin:0');
    expect(rule('.dh.one h2')).toMatch(/flex:1 1 0;min-width:8em;.*white-space:nowrap/);
    expect(rule('.dh.one .dact')).toBe('flex:none;flex-wrap:nowrap;margin-left:auto');
    // The task title and its meta share the row, one line each.
    expect(rule('.dh.one .tk-ht')).toContain('flex-direction:row');
    expect(rule('.dh.one .tk-h')).toMatch(/display:block;.*white-space:nowrap;text-overflow:ellipsis/);
    // Buttons are 28 px, ⋯ included.
    expect(rule('.dh.one .dact>.btn:not(.sm)')).toBe('height:28px');
    expect(rule('.dh.one .dact>.btn.ic')).toBe('width:28px');
    // The two-row header elsewhere is unchanged and hides the separator that leads into the title.
    expect(rule('.dh>.trail')).toBe('flex:1 0 100%;margin:calc(var(--s2) * -1) 0');
    expect(rule('.dh:not(.one) .dcrumbs .crumbs>.sep:last-child')).toBe('display:none');
  });

  it('folds the middle crumbs to … when something on the row is cut short, and lists the path in ⋯', () => {
    const fit = fnSrc('function fitHeader(');
    expect(fit).toContain("h.classList.remove('fold', 'tight', 'tighter', 'tightest');");
    expect(fit).toContain("if (h.querySelector('.crumbs .cr-mid') && $$('.crumbs a>span,#dT .ellip,#dT .tk-h,#dT .tmeta', h).some(cut)) h.classList.add('fold');");
    expect(js).toContain("addEventListener('resize', () => { cancelAnimationFrame(fitHeaderQ); fitHeaderQ = requestAnimationFrame(fitHeader); });");
    expect(rule('.dh.one.fold .crumbs .cr-mid')).toBe('display:none');
    expect(rule('.dh.one.fold .crumbs .cr-more,.dh.one.fold .crumbs .more')).toBe('display:inline-flex');
    expect(fnSrc('function setBack(')).toContain("$('#dCrumbs').title = trail.crumbs.map((c) => c.label).join(' › ')");
    const ovf = fnSrc('function openOverflow(');
    expect(ovf).toContain("$('#viewHeader').classList.contains('fold') && btn.closest('#viewHeader')");
    expect(ovf).toContain("{ heading: 'Path' }");
  });

  it('keeps the team status visible when the header gets tight', () => {
    const team = fnSrc('VIEWS.team = async');
    expect(team).not.toContain("blLink('team='");
    expect(team).toContain('here: { label: t.name, meta: status }');
    const stages = ['tight', 'tighter', 'tightest'];
    const run = (need: number, { pill = true, teams = true } = {}) => {
      const on = new Set<string>(stages);
      const end = { getBoundingClientRect: () => ({ right: stages.filter((c) => on.has(c)).length >= need ? 100 : 140 }), parentElement: { getBoundingClientRect: () => ({ right: 100 }) } };
      const has: Record<string, unknown> = { '#dT .pill': pill ? end : null, '[data-tm-pop="project"]': teams ? {} : null };
      const h = { hidden: false, classList: { add: (c: string) => on.add(c), remove: (...c: string[]) => c.forEach((x) => on.delete(x)), contains: (c: string) => c === 'one' }, querySelector: (sel: string) => has[sel] ?? null };
      new Function('$', '$$', `${fnSrc('function fitHeader(')}\n}\nfitHeader();`)(() => h, () => []);
      return [...on];
    };
    expect(run(0)).toEqual([]);
    expect(run(1)).toEqual(['tight']);
    expect(run(2)).toEqual(['tight', 'tighter']);
    expect(run(3)).toEqual(stages);
    expect(run(2, { pill: false })).toEqual([]);
    expect(run(2, { teams: false })).toEqual([]);
    // tight: Start, Pause, Resume and Chat keep their icons (their text stays as the name), the title drops its icon and short meta;
    // tighter: the crumbs leave the back button alone.
    expect(rule('.dh.one.tight .dact>:is([data-ta],[data-room])')).toBe('width:28px;padding:0;gap:0;justify-content:center;font-size:0');
    expect(css).toContain('\n.dh.one.tight h2>svg,.dh.one.tight h2 .tmeta,.dh.one.tighter .dcrumbs{display:none}\n');
    // tightest: ‹ drops the origin's name, and Teams ▾ shows the team icon in place of its words (its name stays).
    expect(rule('.dh.one.tightest .dback-up span')).toBe('display:none');
    expect(rule('.dh.one.tightest .dact>[data-tm-pop=project]')).toBe('gap:var(--s1);font-size:0');
    expect(rule('.dact .tm-ic')).toBe('display:none');
    expect(rule('.dh.one.tightest .dact .tm-ic')).toBe('display:block');
  });

  it('puts team controls in the phone overflow and shows them in the desktop header', () => {
    const team = fnSrc('VIEWS.team = async');
    expect(team).not.toContain('tm-acts');
    expect(css).not.toContain('.tm-acts');
    expect(team).toContain('menu: [...teamPhoneActs(), ');
    const acts = team.slice(team.indexOf('const teamPhoneActs'), team.indexOf('  };', team.indexOf('const teamPhoneActs')));
    for (const l of ['Start', 'Pause', 'Resume']) expect(acts).toContain(`label: '${l}', `);
    expect(acts.match(/phone: true/g)).toHaveLength(3);
    expect(fnSrc('function openOverflow(')).toContain('DBAR_MENU.filter((m) => m && !m.phone)');
    expect(team).not.toContain("label: 'Chat',");
    expect(team).not.toContain('data-room=');
  });
});

describe('the title after the crumbs drops what a crumb already says', () => {
  const src = fnSrc('function titleAfterCrumbs(');
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
  const titleAfterCrumbs = new Function('esc', src + '\n}\nreturn titleAfterCrumbs;')(esc);
  const trail = (...labels: string[]) => ({ back: { label: labels.at(-1) }, crumbs: labels.map((label) => ({ label })) });
  const icon = '<svg class="i "><use href="#i-pulse"/></svg>';
  it('reads "Agents" for "Usage · Agents" under a Usage crumb, keeping the icon', () => {
    expect(titleAfterCrumbs(icon + 'Usage · Agents', trail('Home', 'Usage'))).toBe(icon + 'Agents');
  });
  it('drops a team named in a crumb further up, after the icon and an opening tag', () => {
    expect(titleAfterCrumbs(icon + '<span class="ellip">Relay Engineering · M2</span>', trail('Home', 'Relay Engineering', 'Blueprint')))
      .toBe(icon + '<span class="ellip">M2</span>');
  });
  it('keeps a title no crumb says, one that is only the crumb, and every title on a screen with no trail', () => {
    expect(titleAfterCrumbs(icon + 'Usage · Agents', trail('Home'))).toBe(icon + 'Usage · Agents');
    expect(titleAfterCrumbs(icon + 'Usage · ', trail('Home', 'Usage'))).toBe(icon + 'Usage · ');
    expect(titleAfterCrumbs('Usage · Agents', { back: null, crumbs: [{ label: 'Usage' }] })).toBe('Usage · Agents');
    expect(titleAfterCrumbs(icon + 'Usages · Agents', trail('Home', 'Usage'))).toBe(icon + 'Usages · Agents');
  });
  it('compares the crumb as the title writes it, escaped', () => {
    expect(titleAfterCrumbs('R&amp;D · Plan', trail('Home', 'R&D'))).toBe('Plan');
  });
});
