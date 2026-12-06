CREATE TABLE solo_jobs (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  start_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  destination TEXT NOT NULL,
  approval TEXT NOT NULL,
  client TEXT NOT NULL CHECK (client IN ('codex', 'claude')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'ready', 'failed', 'cleanup_pending', 'removed')),
  order_id TEXT NOT NULL,
  brief TEXT,
  answer TEXT,
  problem TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (machine_id, start_key)
);
