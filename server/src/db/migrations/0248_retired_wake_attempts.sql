-- Remember superseded attempts so delayed connector reports cannot make them current again.
CREATE TABLE retired_wake_attempts (
  sequence INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  UNIQUE (agent_id, run_id)
);
CREATE INDEX idx_retired_wake_attempts_agent_sequence ON retired_wake_attempts(agent_id, sequence DESC);
