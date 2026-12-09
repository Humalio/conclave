import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BROWSER, drawn } from './headless-browser.js';

const source = readFileSync('public/app.js', 'utf8');
const take = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const fixture = new Function(`${take('const MAP_REL =', 'function workMapLines(')}
  const NO_PROJECT = 'No project', agState = () => 'idle', AG_STATE = { idle: 'Idle' }, plural = (n, w) => n + ' ' + w;
  return { map: workMapModel, set: (layer, selected, expandedTeam = null, expandedProject = null) => Object.assign(WORK_MAP, { layer, selected, expandedTeam, expandedProject }) };`)();
const agents = Array.from({ length: 60 }, (_, i) => ({ id: 'a' + i, label: 'Long display name for an agent in a crowded team ' + i }));
const model = {
  agents, act: new Map(agents.map((a) => [a.id, {}])), proj: new Map(agents.map((a) => [a.id, 'One'])), rooms: new Map(),
  teams: [{ id: 't1', name: 'Team One', project_id: 'p1', project_name: 'One', agent_ids: agents.slice(0, 59).map((a) => a.id) },
    { id: 't2', name: 'Team Two', project_id: 'p2', project_name: 'Two', agent_ids: ['a59'] }],
  edges: [{ a: 'a0', b: 'a59', kind: 'msg', count: 4 }],
};

describe('Work Map graph', () => {
  it('drills from projects to teams to agents without flattening every agent onto the first view', () => {
    fixture.set('team', null);
    expect(fixture.map(model, null).groups[0].map((n: { id: string }) => n.id)).toEqual(['project:p1', 'project:p2']);
    const project = fixture.map(model, { kind: 'project', id: 'p1' });
    expect([...project.nodes.keys()]).toEqual(['team:t1']);
    const team = fixture.map(model, { kind: 'team', id: 't1' });
    expect(team.nodes.size).toBe(59);
    expect(team.up).toBe('project:p1');
    expect(team.relations).toHaveLength(59);
  });

  it('shows cross-project messages and includes an outside agent when an endpoint is selected', () => {
    fixture.set('msg', null);
    expect(fixture.map(model, null).relations).toEqual([{ a: 'project:p1', b: 'project:p2', count: 4 }]);
    fixture.set('msg', 'a0');
    const team = fixture.map(model, { kind: 'team', id: 't1' });
    expect(team.relations).toEqual([{ a: 'a0', b: 'a59', count: 4 }]);
    expect(team.nodes.has('a59')).toBe(true);
  });

  it('expands one team in its project while keeping siblings and connecting members to the team', () => {
    const projectModel = { ...model, teams: [model.teams[0], { ...model.teams[1], project_id: 'p1', project_name: 'One' }] };
    fixture.set('team', null, 't2');
    const open = fixture.map(projectModel, { kind: 'project', id: 'p1' });
    expect([...open.nodes.keys()]).toEqual(['team:t1', 'team:t2', 'a59']);
    expect(open.relations).toContainEqual({ a: 'team:t2', b: 'a59', membership: true });
    fixture.set('team', null);
    expect(fixture.map(projectModel, { kind: 'project', id: 'p1' }).nodes.has('a59')).toBe(false);
  });

  it('expands a project at the Hub level, keeps its siblings, and connects its teams and agents in place', () => {
    fixture.set('team', null, null, 'p1');
    const project = fixture.map(model, null);
    expect(project.root.label).toBe('Hub');
    expect([...project.nodes.keys()]).toEqual(['project:p1', 'project:p2', 'team:t1']);
    expect(project.relations).toContainEqual({ a: 'project:p1', b: 'team:t1', membership: true });
    fixture.set('team', null, 't1', 'p1');
    const team = fixture.map(model, null);
    expect(team.nodes.has('project:p2')).toBe(true);
    expect(team.relations).toContainEqual({ a: 'team:t1', b: 'a0', membership: true });
  });

  it.skipIf(!BROWSER)('keeps dense graph nodes and the Home team row inside their cards in light and dark', async () => {
    const toolbar = await new Function(`const VIEWS = {}, S = { me: { role: 'admin' } }, EGO = {}, WORK_MAP = { layer: 'msg' };
      const TG_S = { win: 3600000 }, TGW = [['5m', 300000], ['1h', 3600000], ['24h', 86400000], ['7d', 604800000]];
      const MAP_REL = [['team', 'Membership'], ['msg', 'Messages'], ['link', 'Links']];
      const topoPrep = async () => {}, topoJumpList = () => [], ic = () => '';
      ${take('VIEWS.topology = async', '/* Task deadline')}
      return VIEWS.topology('');`)();
    const row = '<div class="tl-row"><button class="pinbtn">•</button><div class="tl-nm"><b>A long team name for a crowded dashboard</b><span class="meta">Team lead and recent token use</span></div><div class="tl-at"><span class="pill">Waiting for a response</span><span class="pill">11 in backlog</span></div><div class="tl-pg only-d"><span class="pb"></span><span class="n">1000/1001</span></div><div class="tl-wh">15d</div></div>';
    const markup = `<div style="max-width:740px"><div class="pcard tl"><div class="tl-list">${row}</div></div>${toolbar.b.replace('aria-label="Connections graph"></div>', 'aria-label="Connections graph"><div class="map-nodes">' + agents.map((a) => `<button class="map-node"><span><b>${a.label}</b><small>Waiting</small></span></button>`).join('') + '</div></div>')}</div>`;
    const frames = await drawn<{ overflow: boolean; overlap: boolean; windows: string[]; touch: number; columns: number }>(markup, [360, 390, 1242, 1440], `(d, w) => {
      const box = d.querySelector('.tl').getBoundingClientRect();
      const rectangles = [...d.querySelectorAll('.map-node')].map((e) => e.getBoundingClientRect());
      return { overflow: d.documentElement.scrollWidth > d.documentElement.clientWidth || [...d.querySelectorAll('.tl-row > div')].some((e) => e.getClientRects().length && e.getBoundingClientRect().right > box.right + 1),
        overlap: rectangles.some((a, i) => rectangles.slice(i + 1).some((b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)),
        columns: w.getComputedStyle(d.querySelector('.tl-row')).gridTemplateColumns.split(' ').length,
        windows: [...d.querySelectorAll('#workMapWindow option')].map((e) => e.textContent),
        touch: Math.min(...[...d.querySelectorAll('.map-tools input, .map-tools select')].map((e) => e.getBoundingClientRect().height)) };
    }`);
    expect(frames).toHaveLength(8);
    for (const frame of frames) {
      expect(frame, `${frame.theme} at ${frame.width}px`).toMatchObject({ overflow: false, overlap: false, windows: ['Last 5m', 'Last 1h', 'Last 24h', 'Last 7d'] });
      expect(frame.columns).toBe(frame.width < 768 ? 3 : 5);
      if (frame.width < 768) expect(frame.touch).toBeGreaterThanOrEqual(44);
    }
  }, 120_000);
});
