/**
 * The end of a project at the foot of Project settings (docs/blueprint.md §3, Deleting a project): Delete project… for a project
 * that holds nothing, with a confirm naming it; else Close project…, with what holds it. Static, like console-nav.test.ts: it
 * reads public/app.js and runs prjEndActions with stubs.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const fnSrc = (() => { const i = js.indexOf('function prjEndActions('); expect(i).toBeGreaterThan(-1); return js.slice(i, js.indexOf('\n}\n', i) + 2); })();

const load = () => {
  const sheets: any[] = [], calls: [string, string, unknown][] = [], toasts: string[] = [], opened: unknown[][] = [], steps: string[] = [];
  const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const location = { hash: '#projects' }; // the Projects list, where an empty project is usually edited
  const api = async (p: string, m: string, b?: unknown) => { calls.push([p, m, b]); return m === 'DELETE' ? { backup: { name: 'project-delete-DSR-20261126-120000.db' } } : {}; };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const refresh = async () => { steps.push('refresh'); };
  const openD = (...a: unknown[]) => { steps.push('openD'); opened.push(a); };
  const f = new Function('fbSheet', 'esc', 'api', 'toast', 'location', 'bpP', 'refresh', 'openD', `${fnSrc}\nreturn prjEndActions;`);
  const acts = f((o: any) => sheets.push(o), esc, api, (t: string) => toasts.push(t), location, (id: string) => '/projects/' + id, refresh, openD);
  return { acts, sheets, calls, toasts, location, opened, steps };
};
const dsr = { id: 'prj_j', key: 'DSR', name: "Dana's research", status: 'active' };

describe('Project settings: delete or close a project', () => {
  it('offers Delete project… for an empty project; its confirm names it, and deleting redraws Projects even from Projects itself', async () => {
    const t = load();
    const m = t.acts(dsr, { deletable: true, holds: [], text: '' }, () => {});
    expect(m.map((x: any) => x.label)).toEqual(['Delete project…']);
    expect(m[0].meta).toBe('It holds nothing. A database backup is written first.');
    m[0].fn();
    expect(t.sheets[0].title).toBe("Delete Dana's research?");
    expect(t.sheets[0].label).toBe('Delete project');
    expect(t.sheets[0].tone).toBe('bad');
    expect(t.sheets[0].fields).toContain('<b>Dana&#39;s research</b> (DSR) holds nothing');
    expect(t.sheets[0].fields).toContain('writes a backup of its database first');
    await t.sheets[0].onGo();
    expect(t.calls).toEqual([['/projects/prj_j', 'DELETE', undefined]]);
    expect(t.toasts).toEqual(["Deleted Dana's research · backup project-delete-DSR-20261126-120000.db"]);
    // Already on #projects, setting the address would do nothing: the data is refreshed, then Projects is drawn again in place.
    expect(t.steps).toEqual(['refresh', 'openD']);
    expect(t.opened).toEqual([['projects', undefined, true]]);
  });

  it('offers Close project… with what holds it for a project in use, and no delete', async () => {
    const t = load();
    let re = 0;
    const holds = { deletable: false, holds: [{ what: 'teams', count: 2, label: '2 teams' }, { what: 'rules', count: 1, label: '1 project rule' }], text: '2 teams and 1 project rule' };
    const m = t.acts(dsr, holds, () => re++);
    expect(m.map((x: any) => [x.label, x.meta])).toEqual([['Close project…', "Can't be deleted: it holds 2 teams and 1 project rule."]]);
    m[0].fn();
    expect(t.sheets[0].title).toBe("Close Dana's research?");
    expect(t.sheets[0].fields).toContain("can't be deleted: it holds 2 teams and 1 project rule");
    await t.sheets[0].onGo();
    expect(t.calls).toEqual([['/projects/prj_j', 'PATCH', { status: 'closed' }]]);
    expect(re).toBe(1);
  });

  it('offers neither to a member (no holds) or Close for a closed project', () => {
    const t = load();
    expect(t.acts(dsr, null, () => {})).toEqual([]);
    expect(t.acts({ ...dsr, status: 'closed' }, { deletable: false, holds: [{ what: 'teams', count: 1, label: '1 team' }], text: '1 team' }, () => {})).toEqual([]);
  });

  it('sits at the foot of Project settings, and no longer in the Blueprint view', () => {
    const sheet = js.slice(js.indexOf('function admPrjSheet('), js.indexOf('\nfunction admPrjNew('));
    expect(sheet).toContain('<div class="kd-card kd-danger prj-end" id="admPend" hidden></div>');
    expect(sheet).toContain("prjEndZone($('#admPend', sh), p);");
    const v = js.slice(js.indexOf('VIEWS.blueprint = async'), js.indexOf('\nVIEWS.', js.indexOf('VIEWS.blueprint = async') + 10));
    expect(v).not.toContain('/holds');
    expect(js).not.toContain('bpPrjEndMenu');
  });
});
