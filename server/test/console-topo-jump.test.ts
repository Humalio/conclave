/**
 * Topology Jump to… and the PCs layer (docs/dashboard-ux.md, Topology). The pure parts (topoJumpList, topoJumpFind, topoJump, topoPcs,
 * the operator-only layer list) are loaded from public/app.js in vm; the page wiring is checked on the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const mk = (role: string) => {
  const ctx: Record<string, any> = { calls: [] };
  vm.createContext(ctx);
  vm.runInContext(`const NO_PROJECT = 'No project';
const S = { me: { role: '${role}' }, agents: [], teams: [], top: null };
const TG_S = { layers: { team: true, msg: true, link: true, pcs: true } };
const projectOf = (a) => a.project || NO_PROJECT;
const topoFocus = (f, agent) => calls.push([f, agent]);
const TG_LAYERS = [['team', 'Teams', 'team'], ['msg', 'Messages', 'chat'], ['link', 'Links', 'link']];
${slice('const topoLayers =', 'function renderTopoPcs')}
${slice('function topoJumpList', 'const TG_STATES')}
this.S = S; this.TG_S = TG_S; Object.assign(this, { topoLayers, topoPcsOn, topoPcs, topoJumpList, topoJumpFind, topoJump });`, ctx);
  return ctx;
};
const agents = [
  { id: 'a1', label: 'Echo · Dev 1', project: 'Echo', status: 'active' }, { id: 'a2', label: 'Conclave · Dev 1', project: 'Conclave', status: 'active' },
  { id: 'a3', label: 'Old', project: 'Gone', status: 'archived' }, { id: 'a4', label: 'Echo', status: 'active' },
];

describe('Jump to', () => {
  const c = mk('admin');
  c.S.agents = agents; c.S.teams = [{ id: 't1', name: 'Core' }];
  it('lists every live agent, project and team by name, with the kind in the text, and leaves archived agents out', () => {
    expect(c.topoJumpList().map((e: any) => e.value)).toEqual(['Echo · Dev 1 · agent', 'Conclave · Dev 1 · agent', 'Echo · agent', 'Conclave · project', 'Echo · project', 'No project · project', 'Core · team']);
  });
  it('finds the picked option, or the only entry with that name, and nothing for an unknown or ambiguous name', () => {
    expect(c.topoJumpFind('Conclave · Dev 1 · agent')).toMatchObject({ kind: 'agent', id: 'a2' });
    expect(c.topoJumpFind('core')).toMatchObject({ kind: 'team', id: 't1' });
    expect(c.topoJumpFind('Echo')).toBeNull(); // an agent and a project share the name
    expect(c.topoJumpFind('nothing')).toBeNull();
    expect(c.topoJumpFind('  ')).toBeNull();
  });
  it('opens an agent in its project with the agent focused, and a project or team at its own level', () => {
    c.topoJump(c.topoJumpFind('Echo · Dev 1 · agent')); c.topoJump(c.topoJumpFind('Conclave · project')); c.topoJump(c.topoJumpFind('Core · team'));
    expect(c.calls).toEqual([[{ kind: 'project', id: 'Echo' }, 'a1'], [{ kind: 'project', id: 'Conclave' }, undefined], [{ kind: 'team', id: 't1' }, undefined]]);
  });
});

describe('the PCs layer', () => {
  const top = { pcs: [
    { id: 'p1', name: 'Zed', status: 'active', bridge: { online: false }, app_keys: [] },
    { id: 'p2', name: 'Alpha', status: 'active', bridge: { online: true }, app_keys: [
      { sessions: [{ agent_id: 'a2', label: 'x' }, { agent_id: 'a1', label: 'Echo · Dev 1' }] }, { sessions: [{ agent_id: 'a2', label: 'x' }, { agent_id: null }] }] },
  ] };
  it('shows each PC with the agents signed in through it, once each, connected PCs first', () => {
    const c = mk('admin'); c.S.agents = agents; c.S.top = top;
    expect(c.topoPcs(c.S.top, agents).map((p: any) => [p.name, p.online, p.agents.map((a: any) => a.label)])).toEqual([['Alpha', true, ['Conclave · Dev 1', 'Echo · Dev 1']], ['Zed', false, []]]);
  });
  it('offers the PCs toggle to the operator only, so a member never sees it', () => {
    expect(mk('admin').topoLayers().map((l: any) => l[0])).toEqual(['team', 'msg', 'link', 'pcs']);
    expect(mk('admin').topoPcsOn()).toBe(true);
    expect(mk('member').topoLayers().map((l: any) => l[0])).toEqual(['team', 'msg', 'link']);
    expect(mk('member').topoPcsOn()).toBe(false);
  });
  it('an empty or missing PC list is an empty result', () => {
    expect(mk('admin').topoPcs({ pcs: [] }, agents)).toEqual([]);
    expect(mk('admin').topoPcs(null, agents)).toEqual([]);
  });
});

describe('the page wiring', () => {
  it('has the search box with its list, the PCs section, and the redraw key follows the layer', () => {
    expect(js).toContain('id="tgJump" type="search" list="tgJumpL"');
    expect(js).toContain('<datalist id="tgJumpL">');
    expect(js).toContain('id="tgPcs"');
    expect(js).toContain("topoPcsOn(), topoPcsOn() ? JSON.stringify(topoPcs(S.top)) : ''");
    expect(js).toMatch(/topoLayers\(\)\.map\(\(\[k, l, icn\]\) => `<button class="tog/);
  });
});
