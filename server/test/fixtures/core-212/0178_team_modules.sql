-- Modules (modules design, M6): a team can turn off a module the hub allows. Only "off" is stored; no row means the team
-- follows the hub (inherit). Switching never touches a module's own tables.
CREATE TABLE team_modules (
  team_id     TEXT NOT NULL REFERENCES teams(id),
  module_id   TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('off')),
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT,
  PRIMARY KEY (team_id, module_id)
);
