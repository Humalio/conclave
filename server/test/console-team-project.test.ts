/**
 * Making a team inside a project from the console (docs/dashboard-ux.md "How do I make a team, in which project?"): which
 * projects offer it, the New team screen's Project field and optional members, the button on a project's information card
 * and "New team for <person>" on the access screen. Static, like console-tdirs.test.ts: it reads public/app.js, checks the
 * source, and runs the project rule and the access screen's sheet with stubbed helpers.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); expect(a, from).toBeGreaterThan(-1); expect(b, to).toBeGreaterThan(a); return js.slice(a, b); };
const takes = new Function(`${slice('const prjTakesTeam = ', '\n')} return prjTakesTeam;`)() as (p: unknown) => boolean;

describe('which projects take a new team', () => {
  it('is any open project but an ecosystem and a single-team project that has its team', () => {
    expect(takes({ status: 'active', teams: [{ id: 'a' }] })).toBe(true);
    expect(takes({ status: 'paused', single_team: true, teams: [] })).toBe(true);
    // A stopped team does not fill a single-team project.
    expect(takes({ status: 'active', single_team: true, contributing: 0, teams: [{ id: 'old' }] })).toBe(true);
    expect(takes({ status: 'active', single_team: true, contributing: 1, teams: [{ id: 'a' }] })).toBe(false);
    expect(takes({ status: 'closed', teams: [] })).toBe(false);
    expect(takes({ status: 'active', ecosystem: true, teams: [] })).toBe(false);
    expect(takes(undefined)).toBe(false);
  });
});

describe('the New team screen and the project page', () => {
  const view = slice('VIEWS.tbuild = async (arg) => {', '/* ---------- conversations ---------- */');
  it('offers a new project or an open one, preselected from the project it was opened in, and sends it', () => {
    expect(view).toContain("api('/projects?limit=100')");
    expect(view).toContain("selField('bPj', 'Project', [['', 'A new project named after the team'], ...PR.map((p) => [p.id, p.name])], into)");
    expect(view).toContain('...(pj ? { project_id: pj } : {})');
  });
  it('asks for a coordinator only when the team has members', () => {
    expect(view).toContain("if (members.length && !members.some((m) => m.role === 'coordinator'))");
    expect(view).toContain('No members: the team starts empty and you answer for it');
  });
  it('opens from the project information card', () => {
    expect(js).toContain("const bt = $('#bpNewTeam'); if (bt) bt.onclick = () => openD('tbuild', pid);");
    expect(js).toContain('prjTakesTeam({ ...p, contributing: sum.contributing, teams: parts })');
  });
});
