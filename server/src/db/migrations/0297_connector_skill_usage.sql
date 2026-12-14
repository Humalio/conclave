-- Skill calls the connector counted per PC, agent, skill and UTC day, from the same session files as the token usage.
-- A day's counts replace the earlier report of that day, as the token rows do; only skills the hub delivered show in the console.
CREATE TABLE IF NOT EXISTS connector_skill_usage (
  machine_id  TEXT NOT NULL REFERENCES machines(id),
  day         TEXT NOT NULL,                      -- YYYY-MM-DD
  agent_id    TEXT NOT NULL,
  skill       TEXT NOT NULL,
  calls       INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, day, agent_id, skill)
);
CREATE INDEX IF NOT EXISTS connector_skill_usage_agent ON connector_skill_usage(agent_id, day);
