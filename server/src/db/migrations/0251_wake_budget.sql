CREATE TABLE team_wake_budgets (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  daily_input INTEGER NOT NULL,
  reserve_input INTEGER NOT NULL,
  max_launches INTEGER NOT NULL,
  max_turn_ms INTEGER NOT NULL,
  denied_at INTEGER,
  denial TEXT
);

CREATE TABLE wake_token_runs (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  task_id TEXT,
  request_id TEXT,
  day INTEGER NOT NULL,
  reserved_input INTEGER NOT NULL,
  opened_at INTEGER NOT NULL,
  ended_at INTEGER,
  counters TEXT CHECK (counters IS NULL OR json_valid(counters))
);

CREATE INDEX wake_token_team_day ON wake_token_runs(team_id, day);
