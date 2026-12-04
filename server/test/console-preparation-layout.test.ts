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
/* The board with the given cards per stage; every other stage is empty. Top-level data (relayed, migrated) comes from the last argument. */
const render = (stages: Record<string, ReturnType<typeof card>[]>, arg = '', top: object = page) => board(
  (url: string) => { const s = /stage=(\w+)/.exec(url)?.[1]; return s ? { tasks: stages[s] || [], total: (stages[s] || []).length } : top; },
  String, (name: string) => `<svg:${name}>`, () => '1m', (t: string, n?: number, x = '') => `${t}${n === undefined || n === null ? '' : ' · ' + n}${x}`,
  (_i: string, label: string) => `<div class="empty">${label}</div>`,
  { teams: [{ id: 'team-1', project_name: 'Atlas' }, { id: 'team-2', project_name: '' }] },
)(arg);
const sectionIds = (b: string) => [...b.matchAll(/<section class="pcard prep-sec" id="prep-(\w+)"/g)].map((m) => m[1]);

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

it('has no stage count tiles, and lists three sections in order, each with its count and one line on why', async () => {
  const { b } = await render({ request: [card('r1', 'request')], ready: [card('k1', 'ready')] });
  expect(b).not.toMatch(/prep-strip|prep-tile|data-prep-tile/);
  expect(source).not.toMatch(/prep-strip|prep-tile/);
  expect(sectionIds(b)).toEqual(['ready', 'waiting']);
  expect(b).toContain('<h2 class="prep-sec-t">Ready for your Go</h2><span class="prep-n">1</span><span class="prep-why">Designed and reviewed. One click starts it.</span>');
  expect(b).toContain('<h2 class="prep-sec-t">Waiting for a design</h2><span class="prep-n">1</span>');
  expect(b).toContain('data-prep-batch="team-1">Go on all…</button>');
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

it('lists a relayed request in its own section with a status chip, and holds Back to backlog in its ⋯ menu', async () => {
  const relayed = { ...card('q1', 'ready', 'Export the report'), operator_request: { by_label: 'Ana', source: 'Chat', at: 0 }, status: 'working' };
  const { b } = await render({ request: [card('r1', 'request')] }, '', { ...page, relayed: [relayed] });
  expect(sectionIds(b)).toEqual(['requests', 'waiting']);
  const row = b.slice(b.indexOf('data-prep-card="q1"'));
  const body = row.slice(0, row.indexOf('</section>'));
  expect(body).toContain('data-prep-relayed="1"');
  expect(body).toContain('<span class="prep-chip work">Working</span>');
  expect(body).toContain('Relayed by Ana from Chat');
  expect(body).not.toContain('data-prep-go="q1"');
  expect(body).toContain('data-prep-more="q1"');
  const menu = definition('async function preparationBoard(');
  expect(menu).toContain("label:'Back to backlog'");
  expect(menu).toContain("'demote|'+ref");
});

it('groups Waiting for a design by project, opens the first group, and folds the rest behind Show N more', async () => {
  const many = Array.from({ length: 7 }, (_, i) => card('w' + i, 'design', 'Design task ' + i));
  const other = [{ ...card('o1', 'request', 'Other team task'), team_id: 'team-2' }];
  const { b } = await render({ request: [...many, ...other] });
  expect(b).toContain('<span class="prep-grp-n">Atlas</span><span class="prep-n">7</span>');
  expect(b).toContain('<span class="prep-grp-n">No project</span><span class="prep-n">1</span>');
  expect(b.match(/class="prep-grp open"/g)).toHaveLength(1);
  expect(b.match(/class="prep-more" hidden/g)).toHaveLength(2);
  expect(b).toContain('data-prep-showmore>Show 2 more</button>');
});

it('joins Ready and Parked rows without commas between them', async () => {
  const ready = (await render({ ready: [card('a1', 'ready'), card('a2', 'ready')] })).b;
  expect(ready).not.toMatch(/<\/div>,/);
  const parked = board(
    () => ({ tasks: [card('p1', 'ready'), card('p2', 'ready')], total: 2, projects: [], postponed_total: 2 }),
    String, (name: string) => `<svg:${name}>`, () => '1m', (t: string) => t, (_i: string, label: string) => label,
    { teams: [] },
  )('l=postponed');
  const out = (await parked).b;
  expect(out).toContain('data-prep-card="p1"');
  expect(out).not.toMatch(/<\/div>,/);
});

it('gives Design and Review their own sections between Requests and Waiting for a design', async () => {
  const { b } = await render({ review: [card('v1', 'review')], design: [card('d1', 'design')], request: [card('r1', 'request')] });
  expect(sectionIds(b)).toEqual(['design', 'review', 'waiting']);
  expect(b).toContain('<h2 class="prep-sec-t">In design</h2>');
});

it('shows an empty state when no stage has tasks', async () => {
  const { b } = await render({});
  expect(sectionIds(b)).toEqual([]);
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
