-- Transfer members to another PC or app (docs/checkout.md §2.1): a checkout's mode, the repository a transfer clones, the
-- members a transfer moves, and the hub's own order kind "release" that cleans the moved agents off the old PC (§8,
-- docs/connector.md "PC actions").
-- migrate: foreign_keys off
ALTER TABLE checkouts ADD COLUMN mode TEXT NOT NULL DEFAULT 'bring' CHECK (mode IN ('bring','transfer'));
ALTER TABLE checkouts ADD COLUMN clone_repo TEXT;  -- JSON {url, branch} from the transfer sheet, or NULL for empty folders

-- One row per member a transfer moves (§3). Soul and data (soul_data) is a later part: the hub refuses it until then.
CREATE TABLE checkout_members (
  checkout_id TEXT NOT NULL REFERENCES checkouts(id),
  agent_id    TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('soul','soul_data')),
  provider    TEXT NOT NULL CHECK (provider IN ('claude_code','codex')),
  profile     TEXT,
  PRIMARY KEY (checkout_id, agent_id)
);

CREATE TABLE pc_actions_new (
  id           TEXT PRIMARY KEY,
  machine_id   TEXT NOT NULL REFERENCES machines(id),
  kind         TEXT NOT NULL CHECK (kind IN ('check','restore','update','disconnect','deliver','reach','release')),
  state        TEXT NOT NULL CHECK (state IN ('queued','fetched','done','failed','expired','access_revoked','cleanup_pending','removed','needs_attention')),
  payload      TEXT NOT NULL DEFAULT '{}',
  result       TEXT,
  created_at   INTEGER NOT NULL,
  created_by   TEXT,
  fetched_at   INTEGER,
  finished_at  INTEGER,
  expires_at   INTEGER NOT NULL,
  receipt_key_id   TEXT UNIQUE,
  receipt_verifier TEXT,
  ended_at     INTEGER,
  agent_id     TEXT,
  order_reason TEXT,
  release_at   INTEGER,
  handed_at    INTEGER
);
INSERT INTO pc_actions_new SELECT id,machine_id,kind,state,payload,result,created_at,created_by,fetched_at,finished_at,expires_at,receipt_key_id,receipt_verifier,ended_at,agent_id,order_reason,release_at,handed_at FROM pc_actions;
DROP TABLE pc_actions;
ALTER TABLE pc_actions_new RENAME TO pc_actions;
CREATE INDEX pc_actions_machine ON pc_actions(machine_id, created_at);
CREATE INDEX pc_actions_kind_state ON pc_actions(kind, state);
CREATE INDEX pc_actions_agent ON pc_actions(agent_id) WHERE agent_id IS NOT NULL;
