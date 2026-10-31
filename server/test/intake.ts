/**
 * Test fixture: the projects of teams created in this app take task_intake "open", so agents' task_create opens tasks
 * at once as before the backlog (task_rccuivx4jxcup75r). For tests whose intent is the task workflow after a task is
 * open; the backlog itself is covered by task-backlog.test.ts.
 */
import type { App } from '../src/app.js';

export function intakeOpen(app: App): void {
  // These workflow fixtures start with an open task. The explicit synthetic operator request
  // keeps that setup independent from the intake and finding-review rules tested elsewhere.
  const create = app.teams.create_task.bind(app.teams);
  app.teams.create_task = (who, input) => create(who, input.operator_request || input.found_from ? input : {
    ...input, operator_request: { source: 'Synthetic workflow fixture', start_now: true },
  });
  const made = app.teams.onTeamCreated;
  app.teams.onTeamCreated = (id) => {
    made?.(id);
    app.db.prepare("UPDATE projects SET task_intake='open' WHERE id=(SELECT project_id FROM teams WHERE id=?)").run(id);
  };
}
