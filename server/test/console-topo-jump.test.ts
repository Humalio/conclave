/** The Work Map's search options and operator-only machine view. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const mk = () => {
  const ctx: Record<string, any> = {};
  vm.createContext(ctx);
  vm.runInContext(`const NO_PROJECT = 'No project';
const S = { agents: [], teams: [] };
const projectOf = (a) => a.project || NO_PROJECT;
${slice('function topoJumpList', 'const TG_LEGEND')}
this.S = S; Object.assign(this, { topoJumpList, topoJumpFind });`, ctx);
  return ctx;
};
const agents = [
  { id: 'a1', label: 'Echo · Dev 1', project: 'Echo', status: 'active' }, { id: 'a2', label: 'Acme · Dev 1', project: 'Conclave', status: 'active' },
  { id: 'a3', label: 'Old', project: 'Gone', status: 'archived' }, { id: 'a4', label: 'Echo', status: 'active' },
];

describe('Jump to', () => {
  const c = mk();
  c.S.agents = agents; c.S.teams = [{ id: 't1', name: 'Core' }];
  it('lists every live agent, project and team by name, with the kind in the text, and leaves archived agents out', () => {
    expect(c.topoJumpList().map((e: any) => e.value)).toEqual(['Echo · Dev 1 · agent', 'Acme · Dev 1 · agent', 'Echo · agent', 'Conclave · project', 'Echo · project', 'No project · project', 'Core · team']);
  });
  it('finds the picked option, or the only entry with that name, and nothing for an unknown or ambiguous name', () => {
    expect(c.topoJumpFind('Acme · Dev 1 · agent')).toMatchObject({ kind: 'agent', id: 'a2' });
    expect(c.topoJumpFind('core')).toMatchObject({ kind: 'team', id: 't1' });
    expect(c.topoJumpFind('Echo')).toBeNull(); // an agent and a project share the name
    expect(c.topoJumpFind('nothing')).toBeNull();
    expect(c.topoJumpFind('  ')).toBeNull();
  });
});

it('connects search to the graph routes and offers PCs and apps only to operators', () => {
  const view = slice('VIEWS.topology = async', '/* Task deadline');
  expect(view).toContain('id="workMapJump" type="search" list="workMapOptions"');
  expect(view).toContain('route(`${hit.kind}:${hit.id}`)');
  expect(view).toContain("arg === 'machines' && S.me?.role === 'admin'");
  expect(view).toContain('${admin ?');
});
