CREATE TABLE challenge_defaults (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  allowed_providers TEXT NOT NULL,
  dynamic TEXT NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  source_team TEXT NOT NULL REFERENCES teams(id),
  host_team TEXT NOT NULL REFERENCES teams(id),
  question TEXT NOT NULL,
  return_wake_due INTEGER NOT NULL DEFAULT 1 CHECK (return_wake_due IN (0,1)),
  allowed_providers TEXT NOT NULL,
  selection TEXT NOT NULL CHECK (selection IN ('chief','manual')),
  participant_ids TEXT NOT NULL,
  dynamic TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX challenge_source ON challenges(source_team,created_at);
CREATE INDEX challenge_host ON challenges(host_team,created_at);
CREATE TABLE challenge_messages (
  id INTEGER PRIMARY KEY,
  challenge_id TEXT NOT NULL REFERENCES challenges(id),
  author_kind TEXT NOT NULL CHECK (author_kind IN ('admin','agent')),
  author_id TEXT NOT NULL,
  author_label TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX challenge_message_order ON challenge_messages(challenge_id,id);

CREATE TABLE challenge_provider_bindings (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  credential_id TEXT NOT NULL,
  app_credential_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  client TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  effort TEXT,
  confirmed_by TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL
);
