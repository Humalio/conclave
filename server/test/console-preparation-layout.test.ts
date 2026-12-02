import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const definition = (start: string) => {
  const at = source.indexOf(start);
  return source.slice(at, source.indexOf('\n}', at) + 2);
};
const declarations = source.split('\n').filter((line) => /^const (txt|PREPARATION_STAGES) =/.test(line));
const board = new Function('api', 'esc', 'ic', 'ago', 'overline', 'none', 'S',
  `${declarations.join('\n')}\n${definition('function row(')}\n${definition('async function preparationBoard(')}\nreturn preparationBoard;`);
const page = { total: 0, tasks: [], projects: [{ id: 'project-1', name: 'Project' }], postponed_total: 0 };
const card = (id: string, stage: string, title = 'Task ' + id) => ({ id, team_id: 'team-1', team_name: 'Team', title, version: 1, preparation: { stage, since: 0 } });
/* The board with the given cards per stage; every other stage is empty. */
const render = (stages: Record<string, ReturnType<typeof card>[]>, arg = '', top: object = page) => board(
  (url: string) => { const s = /stage=(\w+)/.exec(url)?.[1]; return s ? { tasks: stages[s] || [], total: (stages[s] || []).length } : top; },
  String, (name: string) => `<svg:${name}>`, () => '1m', (t: string, n?: number, x = '') => `${t}${n === undefined || n === null ? '' : ' · ' + n}${x}`,
  (_i: string, label: string) => `<div class="empty">${label}</div>`,
  { teams: [{ id: 'team-1', project_name: 'Atlas' }] },
)(arg);

it('keeps the console filter controls and makes the whole card title the task link', async () => {
  const title = 'Review the handoff for a long-running task with several dependencies';
  const { b } = await render({ ready: [card('task-1', 'ready', title)] }, 'p=project-1');
  expect(b).toContain('<input type="search" class="inp" aria-label="Search tasks"');
  expect(b).toContain('<select class="sel" aria-label="Project" data-prep-project>');
  expect(b).toContain('<option value="project-1" selected>Project</option>');
  expect(b).toContain(`<button type="button" class="prep-title" data-task="team-1|task-1">${title}</button>`);
  expect(b).toContain('<span class="tag">Atlas</span>');
  expect(b).not.toContain('>Open</button>');
});

it('counts every stage in the strip and lists only stages with tasks, Ready first', async () => {
  const { b } = await render({ request: [card('r1', 'request')], ready: [card('k1', 'ready')] });
  const tiles = [...b.matchAll(/data-prep-tile="(\w+)"([^>]*)>.*?prep-tile-n">(\d+)</g)].map((m) => [m[1], m[3], m[2].includes('disabled')]);
  expect(tiles).toEqual([['request', '1', false], ['design', '0', true], ['review', '0', true], ['ready', '1', false]]);
  const sections = [...b.matchAll(/<section class="prep-stage" id="prep-(\w+)"/g)].map((m) => m[1]);
  expect(sections).toEqual(['ready', 'request']);
  expect(b).toContain('<div class="prep-stage-head">Ready to start · 1<button type="button" class="btn sm" data-prep-batch="team-1">Go on all…</button>');
  expect(b).toContain('next: Design');
  expect(b).not.toContain('No tasks.');
});

it('gives a Ready card one visible button, with Order, Park and Discard in its ⋯ menu', async () => {
  const { b } = await render({ ready: [card('k1', 'ready')] });
  const one = b.slice(b.indexOf('data-prep-card="k1"'));
  const acts = one.slice(one.indexOf('class="prep-acts"'), one.indexOf('</div></div>'));
  expect([...acts.matchAll(/<button /g)]).toHaveLength(2);
  expect(acts).toContain('data-prep-go="k1"');
  expect(acts).toContain('data-prep-more="k1" aria-label="More actions for Task k1"');
  expect(acts).not.toMatch(/data-bl=|data-prep-order/);
  const menu = definition('async function preparationBoard(').split('\n').filter((l) => /label:'(Order…|Park|Discard)'/.test(l)).join('\n');
  for (const label of ['Order…', 'Park', 'Discard']) expect(menu).toContain(`label:'${label}'`);
  expect(menu).toMatch(/label:'Discard'[^}]*bad:true[^}]*'discard\|'/);
});

it('shows an empty state when no stage has tasks', async () => {
  const { b } = await render({});
  expect(b).not.toContain('<section class="pcard prep-stage"');
  expect(b).toContain('<div class="empty">No tasks in Preparation.</div>');
});

it('offers Hide on the earlier-tasks note only while it has no found tasks to open', async () => {
  const plain = (await render({}, '', { ...page, migrated: { n: 12, found: 0 } })).b;
  expect(plain).toContain('12 earlier tasks moved to Ready and wait for your Go.');
  expect(plain).toContain('data-prep-migrated-hide>Hide</button>');
  const found = (await render({}, '', { ...page, migrated: { n: 12, found: 3 } })).b;
  expect(found).toContain('Open all 3 found tasks now');
  expect(found).not.toContain('data-prep-migrated-hide');
});
