-- The hub wakes a curator when knowledge jobs wait for it (docs/vault.md, "Who wakes curators"): one row per curator it has
-- woken, with the last wake, its delivery order and how many wakes in a row ended with nothing submitted.
CREATE TABLE kg_curator_wakes (
  agent_id TEXT PRIMARY KEY,
  woken_at INTEGER NOT NULL,
  order_id TEXT NOT NULL,
  idle INTEGER NOT NULL DEFAULT 0
);
