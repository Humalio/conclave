-- Each agent's context readings over time (design "telemetry insights", part 1): one row per connector check-in that reports
-- the agent's context, at most one a minute, under the same usage opt-in as agent_context. Numbers and a model id only, never
-- message text. Kept as long as daily usage (400 days) and removed with the PC's data.
CREATE TABLE agent_context_history (
  agent_id       TEXT NOT NULL REFERENCES agents(id),
  machine_id     TEXT NOT NULL REFERENCES machines(id),
  reported_at    INTEGER NOT NULL,
  context_tokens INTEGER NOT NULL,
  window_tokens  INTEGER,
  turn_tokens    INTEGER NOT NULL,
  model          TEXT NOT NULL,
  compacts       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, reported_at)
);
CREATE INDEX agent_context_history_machine ON agent_context_history(machine_id);
CREATE INDEX agent_context_history_time ON agent_context_history(reported_at);
