import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const definition = (start: string) => {
  const at = source.indexOf(start);
  return source.slice(at, source.indexOf('\n}', at) + 2);
};

it('uses console filter controls and makes the complete Preparation card title the task link', async () => {
  const title = 'Review the handoff for a long-running task with several dependencies';
  const card = { id: 'task-1', team_id: 'team-1', team_name: 'Team', title, preparation: { stage: 'ready', since: 0 } };
  const page = { total: 0, tasks: [], projects: [{ id: 'project-1', name: 'Project' }], postponed_total: 0 };
  const declarations = source.split('\n').filter((line) => /^const (txt|PREPARATION_STAGES) =/.test(line));
  const render = new Function('api', 'esc', 'ic', 'ago', 'overline',
    `${declarations.join('\n')}\n${definition('function row(')}\n${definition('async function preparationBoard(')}\nreturn preparationBoard;`,
  )((url: string) => url.includes('stage=ready') ? { tasks: [card], total: 1 } : page, String, () => '', () => '1m', String);

  const { b } = await render('p=project-1');
  expect(b).toContain('<input type="search" class="inp" aria-label="Search tasks"');
  expect(b).toContain('<select class="sel" aria-label="Project" data-prep-project>');
  expect(b).toContain('<option value="project-1" selected>Project</option>');
  expect(b).toContain(`<button class="lrow" type="button" data-task="team-1|task-1"><span class="lrow-main"><span class="lrow-title">${title}</span>`);
  expect(b).toContain('data-prep-go="task-1"');
  expect(b).toContain('<div class="prep-stage-head">Ready<button type="button" class="btn sm" data-prep-batch="team-1">');
  expect(b).toContain('<div class="prep-stage-head">Request</div>');
  expect(b).toContain('class="meta prep-empty">No tasks.');
  expect(b).not.toContain('>Open</button>');
});
