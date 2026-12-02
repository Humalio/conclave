-- migrate: foreign_keys off
-- Account, ownership and idea columns leave the core tables (docs/modules.md, "Module data parked by core").
-- Each value that differs from the column's default is kept in module_parking, by primary key and with its type, under
-- the module that adopts it (users, ideas). The module's own migration copies its rows out and deletes them; a start
-- with parked rows for a module that is not loaded is refused. Columns are dropped in place, which keeps each table,
-- its rowids and its triggers. agents and checkouts are rebuilt, because their columns carry a foreign key.

CREATE TABLE module_parking (
  module      TEXT NOT NULL,
  table_name  TEXT NOT NULL,
  row_key     TEXT NOT NULL,
  column_name TEXT NOT NULL,
  value,
  PRIMARY KEY (table_name, row_key, column_name)
);
CREATE INDEX module_parking_module ON module_parking(module);

INSERT INTO module_parking SELECT 'users', 'admin_users', id, 'role', role FROM admin_users WHERE role = 'member';
INSERT INTO module_parking SELECT 'users', 'admin_users', id, 'external', external FROM admin_users WHERE external = 1;
INSERT INTO module_parking SELECT 'users', 'admin_users', id, 'org', org FROM admin_users WHERE org IS NOT NULL;
INSERT INTO module_parking SELECT 'users', 'admin_users', id, 'expires_at', expires_at FROM admin_users WHERE expires_at IS NOT NULL;
INSERT INTO module_parking SELECT 'users', 'agents', id, 'owner_user_id', owner_user_id FROM agents WHERE owner_user_id IS NOT NULL;
INSERT INTO module_parking SELECT 'users', 'checkouts', id, 'delegate_user_id', delegate_user_id FROM checkouts WHERE delegate_user_id IS NOT NULL;
INSERT INTO module_parking SELECT 'users', 'projects', id, 'member_board', member_board FROM projects WHERE member_board = 1;
INSERT INTO module_parking SELECT 'users', 'audit_events', CAST(id AS TEXT), 'actor_role', actor_role FROM audit_events WHERE actor_role = 'member';
INSERT INTO module_parking SELECT 'users', 'vault_folder_flags', path, 'owner_user_id', owner_user_id FROM vault_folder_flags WHERE owner_user_id IS NOT NULL;
INSERT INTO module_parking SELECT 'users', 'vault_readers', id, 'owner_user_id', owner_user_id FROM vault_readers WHERE owner_user_id IS NOT NULL;
INSERT INTO module_parking SELECT 'ideas', 'tasks', id, 'idea_id', idea_id FROM tasks WHERE idea_id IS NOT NULL;

ALTER TABLE admin_users DROP COLUMN role;
ALTER TABLE admin_users DROP COLUMN external;
ALTER TABLE admin_users DROP COLUMN org;
ALTER TABLE admin_users DROP COLUMN expires_at;
ALTER TABLE projects DROP COLUMN member_board;
ALTER TABLE audit_events DROP COLUMN actor_role;
DROP INDEX idx_tasks_idea;
ALTER TABLE tasks DROP COLUMN idea_id;
ALTER TABLE vault_folder_flags DROP COLUMN owner_user_id;
ALTER TABLE vault_readers DROP COLUMN owner_user_id;

DROP INDEX agents_owner;
CREATE TABLE agents_new (
  id            TEXT PRIMARY KEY,                 -- agent-…
  label         TEXT NOT NULL,                    -- not unique, never used for authz
  project       TEXT,
  model_label   TEXT,
  role          TEXT,
  role_detail   TEXT,
  role_source   TEXT CHECK (role_source IS NULL OR role_source IN ('agent','admin')),
  role_note     TEXT,                             -- agent's own statement when admin set the role
  status_text   TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
, archived_at INTEGER, recruited_team_id TEXT, recruited_by TEXT, connected_at INTEGER, last_active_at INTEGER, client TEXT CHECK (client IS NULL OR client IN ('claude','codex','hermes')), model_choice TEXT, model_chosen_at INTEGER);
INSERT INTO agents_new (id, label, project, model_label, role, role_detail, role_source, role_note, status_text, status, created_at,
  last_seen_at, archived_at, recruited_team_id, recruited_by, connected_at, last_active_at, client, model_choice, model_chosen_at)
SELECT id, label, project, model_label, role, role_detail, role_source, role_note, status_text, status, created_at,
  last_seen_at, archived_at, recruited_team_id, recruited_by, connected_at, last_active_at, client, model_choice, model_chosen_at FROM agents;
DROP TABLE agents;
ALTER TABLE agents_new RENAME TO agents;

CREATE TABLE checkouts_new (
  id TEXT PRIMARY KEY,                                  -- cko_...
  team_id TEXT NOT NULL REFERENCES teams(id),
  status TEXT NOT NULL CHECK (status IN ('collecting','ready','rendered','restoring','restored','cancelled','expired')),
  source_machine_id TEXT REFERENCES machines(id),       -- the PC the team runs on (from its onboarding request), if known
  target_machine_id TEXT REFERENCES machines(id),       -- set at render
  request_id TEXT REFERENCES onboarding_requests(id),   -- the checkout onboarding request created at render
  choices TEXT,                                         -- JSON from render: target, rotate_agent_keys, per agent {provider, model, permissions}
  handout_hashes TEXT,                                  -- JSON {agent_id: sha256}, stored at render
  paused_team INTEGER NOT NULL DEFAULT 0,               -- 1 when this checkout paused the team at ready (and so lifts the pause)
  missing TEXT NOT NULL DEFAULT '[]',                   -- JSON agent ids whose handout the hub built at ready (no notes, work left on the source)
  end_reason TEXT,                                      -- cancel note, 'team_ended', 'expired'
  requested_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ready_at INTEGER,
  rendered_at INTEGER,
  restoring_at INTEGER,
  restored_at INTEGER,
  ended_at INTEGER,                                     -- cancelled or expired
  expires_at INTEGER NOT NULL,                          -- 48 h after start, reset at render
  overdue_at INTEGER                                    -- set once when it passed expires_at while restoring (an Attention item)
, scope TEXT NOT NULL DEFAULT 'team' CHECK (scope IN ('team','agent')), agent_id TEXT REFERENCES agents(id), delegate_render TEXT, prompt_opened_at INTEGER, pc_confirmed_at INTEGER, pc_refused_at INTEGER, released_at INTEGER, released_by TEXT, release_reason TEXT, drafts_path TEXT, mode TEXT NOT NULL DEFAULT 'bring' CHECK (mode IN ('bring','transfer')), clone_repo TEXT);
INSERT INTO checkouts_new (id, team_id, status, source_machine_id, target_machine_id, request_id, choices, handout_hashes, paused_team,
  missing, end_reason, requested_by, created_at, updated_at, ready_at, rendered_at, restoring_at, restored_at, ended_at, expires_at,
  overdue_at, scope, agent_id, delegate_render, prompt_opened_at, pc_confirmed_at, pc_refused_at, released_at, released_by,
  release_reason, drafts_path, mode, clone_repo)
SELECT id, team_id, status, source_machine_id, target_machine_id, request_id, choices, handout_hashes, paused_team,
  missing, end_reason, requested_by, created_at, updated_at, ready_at, rendered_at, restoring_at, restored_at, ended_at, expires_at,
  overdue_at, scope, agent_id, delegate_render, prompt_opened_at, pc_confirmed_at, pc_refused_at, released_at, released_by,
  release_reason, drafts_path, mode, clone_repo FROM checkouts;
DROP TABLE checkouts;
ALTER TABLE checkouts_new RENAME TO checkouts;
CREATE INDEX checkouts_team ON checkouts(team_id, status);
CREATE INDEX checkouts_due ON checkouts(status, expires_at);
CREATE INDEX checkouts_request ON checkouts(request_id);
CREATE UNIQUE INDEX checkouts_one_open ON checkouts(team_id) WHERE scope='team' AND status IN ('collecting','ready','rendered','restoring');
CREATE UNIQUE INDEX checkouts_one_open_agent ON checkouts(agent_id) WHERE scope='agent' AND status IN ('collecting','ready','rendered','restoring');
CREATE INDEX checkouts_agent ON checkouts(agent_id, status);
