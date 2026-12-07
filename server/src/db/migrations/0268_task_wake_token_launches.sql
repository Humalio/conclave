-- A named wake's lease is independent of the team's use of token metering.
CREATE TABLE task_wake_launches (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  route_epoch INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX task_wake_launches_created ON task_wake_launches(created_at);

-- Keep ended tokens scoped even when their launch is settled or its task is removed.
ALTER TABLE session_tokens ADD COLUMN task_launch_id TEXT;
CREATE INDEX session_tokens_task_launch ON session_tokens(task_launch_id) WHERE task_launch_id IS NOT NULL;
