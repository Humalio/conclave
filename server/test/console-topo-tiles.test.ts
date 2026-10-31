/**
 * Topology project tiles (docs/dashboard-ux.md, Topology): at Overview each project with activity in the window is one tile (its agents,
 * how many are live, how many were active), projects with none fold into the Quiet row, and dashed lines join drawn projects that share a
 * room. topoTiles is loaded from public/app.js in vm; the page wiring is checked on the source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const js = readFileSync(join(process.cwd(), 'public', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const slice = (from: string, to: string) => { const a = js.indexOf(from), b = js.indexOf(to, a); if (a < 0 || b < 0) throw new Error('missing ' + from); return js.slice(a, b); };
const ctx: Record<string, any> = {};
vm.createContext(ctx);
vm.runInContext("const NO_PROJECT = 'No project';\n" + slice('function topoTiles(', '/* "Quiet:') + '\nthis.topoTiles = topoTiles;', ctx);
const NOW = 1_000_000_000;
const model = (rows: { id: string; proj: string; live?: boolean; last?: number }[]) => ({
  agents: rows.map((r) => ({ id: r.id })),
  proj: new Map(rows.map((r) => [r.id, r.proj])),
  live: new Set(rows.filter((r) => r.live).map((r) => r.id)),
  act: new Map(rows.map((r) => [r.id, { last: r.last ?? 0 }])),
});
const HOUR = 3_600_000;

describe('topoTiles', () => {
  it('makes a tile of each project with activity in the window and folds the others into the quiet list', () => {
    const rows = [
      { id: 'a1', proj: 'Conclave', live: true, last: NOW - 1000 }, { id: 'a2', proj: 'Conclave', last: NOW - 2 * HOUR },
      { id: 'b1', proj: 'Echo', last: NOW - 10 * HOUR }, { id: 'c1', proj: 'Alpha' }, { id: 'd1', proj: 'No project' },
    ];
    const T = ctx.topoTiles(model(rows), [], 24 * HOUR, NOW);
    expect(T.tiles).toEqual([{ name: 'Conclave', agents: 2, live: 1, active: 2 }, { name: 'Echo', agents: 1, live: 0, active: 1 }]);
    expect(T.quiet).toEqual(['Alpha', 'No project']);
    expect(ctx.topoTiles(model(rows), [], HOUR, NOW).tiles.map((t: any) => t.name)).toEqual(['Conclave']);
  });
  it('counts a message in a room as activity and links the drawn projects that share the room', () => {
    const rows = [{ id: 'a1', proj: 'A' }, { id: 'b1', proj: 'B' }, { id: 'c1', proj: 'C' }, { id: 'q1', proj: 'Quiet' }];
    const comm = [{ from: 'a1', to: 'b1', room_id: 'r1', last_at: NOW - 1000 }, { from: 'c1', to: 'room:r2', room_id: 'r2', last_at: NOW - 1000 }, { from: 'q1', to: 'a1', room_id: 'r3', last_at: NOW - 30 * HOUR }];
    const T = ctx.topoTiles(model(rows), comm, 24 * HOUR, NOW);
    expect(T.tiles.map((t: any) => t.name)).toEqual(['A', 'B', 'C']);
    expect(T.quiet).toEqual(['Quiet']);
    expect(T.links).toEqual([['A', 'B']]);
  });
  it('lists 20 active projects as 20 tiles, with No project last', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: 'x' + i, proj: i === 7 ? 'No project' : 'P' + String(i).padStart(2, '0'), last: NOW - i * 1000 }));
    const T = ctx.topoTiles(model(rows), [], 24 * HOUR, NOW);
    expect(T.tiles).toHaveLength(20);
    expect(T.tiles.at(-1).name).toBe('No project');
    expect(T.quiet).toEqual([]);
  });
});

describe('the Overview draws tiles, not every agent', () => {
  it('the page has the tiles box, a tile opens the project focus, and Details or the slider bring the agent graph back', () => {
    expect(js).toContain('id="tgTiles"');
    expect(js).toMatch(/topoFocus\(\{ kind: 'project', id: t\.dataset\.tile \}\)/);
    expect(js).toContain('const topoTilesOn = () => DR.type === \'topology\' && !TG_S.focus && !EGO.focus && TZ.z < TZ_DET;');
    expect(js).toContain("const up = 'Projects';");
  });
  it('keeps the button role (the list item is its wrapper) and redraws the dashed lines when the window width changes', () => {
    expect(js).toContain('<div class="tg-ti" role="listitem"><button type="button" class="tg-tile');
    expect(js).not.toMatch(/<button[^>]*class="tg-tile[^>]*role="listitem"/);
    expect(js).toContain("topoTilesOn() ? 't' + innerWidth : 'g'");
  });
});
