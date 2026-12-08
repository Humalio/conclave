/**
 * Sessions and Chats chip search (docs/dashboard-ux.md, Sessions and Chats): the link keeps the view (ROUTE_OK), the argument
 * round-trips, the search matches name, role, project, team and PC, and a picked suggestion becomes a chip. Static, like
 * console-member-topology.test.ts: the shared functions run from public/app.js with stubbed helpers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const decl = (head: string) => {
  const i = js.indexOf(head); expect(i, head).toBeGreaterThan(-1);
  const rest = js.slice(i + head.length), m = /\n(?=const |function |async function |let |\/\*|\/\/|VIEWS\.)/.exec(rest);
  return js.slice(i, i + head.length + (m ? m.index : rest.length));
};
const routeLine = (k: string) => { const i = js.indexOf('\n  ' + k + ': (a) =>'); expect(i, k).toBeGreaterThan(-1); return js.slice(i + 1, js.indexOf('\n', i + 1)); };
const ok = new Function(`const x = {\n${routeLine('sessions')}\n${routeLine('chats')}\n}; return x;`)() as Record<string, (a: string) => boolean>;
const esc = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const lib = new Function('esc', 'blDec', `${['const lsArgOf', 'const lsArg ', 'const lsHas', 'const lsSugH', 'const sesFacts', 'const sesHay', 'const sesMatch'].map(decl).join('\n')}\nreturn { lsArgOf, lsArg, lsHas, lsSugH, sesMatch };`)(esc, (v: string) => { try { return decodeURIComponent(v); } catch { return ''; } }) as Record<string, (...a: any[]) => any>;

const ses = (label: string, project: string, role: string, pc: string, teams: string[], live = true) =>
  ({ agent: { label, project, role }, live, teams: teams.map((name) => ({ id: name, name })), logins: pc ? [{ pc: { name: pc } }] : [] });

describe('the link keeps the view', () => {
  it('accepts what the views write and nothing else', () => {
    expect(ok.sessions!('')).toBe(true);
    expect(ok.sessions!('l=1&p=Conclave&t=Developers&r=developer&c=pc-one&g=team&q=dev')).toBe(true);
    expect(ok.sessions!('g=pc')).toBe(false);
    expect(ok.sessions!('z=1')).toBe(false);
    expect(ok.sessions!('x=1&y=app_key&s=suspended')).toBe(true);
    expect(ok.sessions!('y=pc_key')).toBe(false);
    expect(ok.sessions!('s=gone')).toBe(false);
    expect(ok.chats!('k=direct&p=Conclave&t=Developers&m=1&q=hello')).toBe(true);
    expect(ok.chats!('k=other')).toBe(false);
    expect(ok.chats!('r=dev')).toBe(false);
  });
  it('round-trips an argument, values encoded', () => {
    const f = { l: '1', p: 'Conclave & Co', g: 'project', q: 'dev 4' };
    const a = lib.lsArg!(f);
    expect(a).toBe('l=1&p=Conclave%20%26%20Co&g=project&q=dev%204');
    expect(lib.lsArgOf!(a)).toEqual(f);
    expect(ok.sessions!(a)).toBe(true);
  });
});

describe('the search', () => {
  const dev3 = ses('Acme · Developer 3', 'Conclave', 'developer', 'pc-one', ['Developers']);
  const rev = ses('Acme · Reviewer', 'Conclave', 'reviewer', 'pc-one', ['Reviewers'], false);
  const other = ses('Echo · Scout', 'Echo', 'worker', 'laptop', []);
  it('matches name, role, project, team and PC as you type, and every word must match', () => {
    const m = (q: string) => [dev3, rev, other].filter((s) => lib.sesMatch!(s, { q })).map((s) => s.agent.label);
    expect(m('dev')).toEqual(['Acme · Developer 3']);
    expect(m('pc-one')).toHaveLength(2);
    expect(m('reviewers')).toEqual(['Acme · Reviewer']);
    expect(m('echo laptop')).toEqual(['Echo · Scout']);
    expect(m('echo pc-one')).toEqual([]);
  });
  it('combines chips and live-only with the text', () => {
    const all = [dev3, rev, other];
    const m = (f: Record<string, string>) => all.filter((s) => lib.sesMatch!(s, f)).map((s) => s.agent.label);
    expect(m({ p: 'Conclave', l: '1' })).toEqual(['Acme · Developer 3']);
    expect(m({ p: 'Conclave', t: 'Developers', q: 'dev' })).toEqual(['Acme · Developer 3']);
    expect(m({ c: 'laptop' })).toEqual(['Echo · Scout']);
  });
  it('gives the suggestion buttons a full tap target on a phone', () => {
    const css = readFileSync(join(process.cwd(), 'public', 'style.css'), 'utf8');
    const desktop = css.indexOf('.cs-sug-i{height:var(--h-ctl)'), phone = css.indexOf('@media (max-width:767.98px){.cs-sug-i{height:var(--h-touch);min-width:var(--h-touch)}}');
    expect(desktop).toBeGreaterThan(-1);
    expect(phone, 'after the desktop size, so it wins').toBeGreaterThan(desktop);
    expect(css).toMatch(/--h-touch:44px/);
  });
  it('offers suggestions that become a chip in the link', () => {
    const facets = [['p', 'Project', ['Conclave', 'Echo']], ['t', 'Team', ['Developers']]];
    const h = lib.lsSugH!('sessions', { l: '1' }, facets, 'con');
    expect(h).toContain('Project: <b>Conclave</b>');
    expect(h).not.toContain('Echo');
    expect(h).toContain('data-cs-nav="sessions|l=1&amp;p=Conclave"');
    expect(lib.lsSugH!('sessions', { p: 'Conclave' }, facets, 'con')).toBe(''); // already a chip
    expect(lib.lsSugH!('sessions', {}, facets, '')).toBe('');
  });
});
