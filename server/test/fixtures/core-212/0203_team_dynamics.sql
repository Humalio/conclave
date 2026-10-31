-- Team dynamics (docs/team-dynamics.md): a team's way of working, which the operator switches. Nothing changes on
-- upgrade: a team with no applied dynamic (dyn_applied NULL) is Development, Balanced, which is how teams work today.
-- dyn_id: the saved dynamic in use; dyn_applied: what was applied (JSON); dyn_base: the team's own settings from before
-- its first switch (JSON), which "as today" restores.
ALTER TABLE teams ADD COLUMN dyn_id TEXT;
ALTER TABLE teams ADD COLUMN dyn_applied TEXT;
ALTER TABLE teams ADD COLUMN dyn_base TEXT;
-- Standby is away with no end (away_reason), kept apart from a checkout's away so neither clears the other.
-- standby_deadline: the end of the time to write a handout; standby_at: when standby took effect;
-- standby_tasks: whether the member's tasks are held or returned to the open queue.
ALTER TABLE team_members ADD COLUMN away_reason TEXT CHECK (away_reason IS NULL OR away_reason IN ('checkout', 'standby'));
ALTER TABLE team_members ADD COLUMN standby_deadline INTEGER;
ALTER TABLE team_members ADD COLUMN standby_at INTEGER;
ALTER TABLE team_members ADD COLUMN standby_tasks TEXT CHECK (standby_tasks IS NULL OR standby_tasks IN ('hold', 'return'));
UPDATE team_members SET away_reason='checkout' WHERE away_until IS NOT NULL;
-- The operator's own dynamics, saved per project.
CREATE TABLE team_dynamics (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  pace TEXT NOT NULL,
  def TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by TEXT
);
CREATE UNIQUE INDEX team_dynamics_name ON team_dynamics(project_id, lower(name));
-- The model each member had before a switch set another one, to restore it later.
CREATE TABLE team_dynamic_models (
  team_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  model_choice TEXT,
  model_chosen_at INTEGER,
  PRIMARY KEY (team_id, agent_id)
);
-- The dynamic a project's new teams start with (JSON {kind, pace} or {dynamic_id}); NULL: Development, Balanced.
ALTER TABLE projects ADD COLUMN default_dynamic TEXT;
