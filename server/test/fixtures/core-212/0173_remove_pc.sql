-- Remove PC (docs/operations.md, "Remove a PC") removes a PC's bridge keys too: their tombstones keep them recognised.
CREATE TABLE key_tombstones_new (
  key_id      TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('app_key','session_key','bridge_key')),
  verifier    TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  agent_id    TEXT,
  machine_id  TEXT,
  label       TEXT,
  status_reason TEXT,
  revoked_at  INTEGER,
  removed_at  INTEGER NOT NULL
);
INSERT INTO key_tombstones_new SELECT key_id, kind, verifier, credential_id, agent_id, machine_id, label, status_reason, revoked_at, removed_at FROM key_tombstones;
DROP TABLE key_tombstones;
ALTER TABLE key_tombstones_new RENAME TO key_tombstones;

-- The run history records Remove PC runs too.
CREATE TABLE db_health_runs_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('rule','check','compact','rule_set','remove_pc')),
  rule        TEXT,
  trigger     TEXT NOT NULL CHECK (trigger IN ('manual','scheduled')),
  ok          INTEGER NOT NULL,
  rows        INTEGER NOT NULL DEFAULT 0,
  backup      TEXT,
  details     TEXT CHECK (details IS NULL OR json_valid(details)),
  actor_id    TEXT,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER NOT NULL
);
INSERT INTO db_health_runs_new SELECT id, kind, rule, trigger, ok, rows, backup, details, actor_id, started_at, finished_at FROM db_health_runs;
DROP TABLE db_health_runs;
ALTER TABLE db_health_runs_new RENAME TO db_health_runs;
CREATE INDEX db_health_runs_started ON db_health_runs(started_at);
