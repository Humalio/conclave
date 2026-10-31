-- A project's lead team (docs/blueprint.md §3, FR-PLAN-12): the team whose coordinator keeps the project-level Blueprint
-- items when several teams work on the project. NULL, the default, is no lead team. The hub clears it when that team is
-- stopped or moves to another project.
ALTER TABLE projects ADD COLUMN lead_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
