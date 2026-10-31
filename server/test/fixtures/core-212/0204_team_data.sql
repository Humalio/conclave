-- Soul and data (docs/checkout.md §2.2): each Soul and data member's pack, the target's public key per transfer, the sealed
-- chunks staged in the blob store, and the hub's own order kinds "transfer_key" and "pack" (docs/connector.md, "PC actions").
-- migrate: foreign_keys off
ALTER TABLE checkout_members ADD COLUMN pack_state TEXT CHECK (pack_state IN ('stopping','packing','staged','unpacked','failed','expired'));
ALTER TABLE checkout_members ADD COLUMN pack_error TEXT;      -- a fixed word (not_bound, no_folder, too_big, denied, git_failed, upload_failed, bad_pack, no_key)
ALTER TABLE checkout_members ADD COLUMN stop_due INTEGER;     -- when the clean point times out (10 minutes after start)
ALTER TABLE checkout_members ADD COLUMN stopped_at INTEGER;   -- when the agent reported checkout_progress stopped
ALTER TABLE checkout_members ADD COLUMN pack_at INTEGER;      -- when the pack order went out (the old key held from then)
ALTER TABLE checkout_members ADD COLUMN staged_at INTEGER;    -- when the sealed pack was staged
ALTER TABLE checkout_members ADD COLUMN held_credential_id TEXT; -- the old key held while packing and staged
ALTER TABLE checkout_members ADD COLUMN pack TEXT;            -- JSON: the pack result the target needs (size, sha256, chunks, ephemeral, salt, branch, memory_files, branches)

-- The target's public key for one transfer (base64url, never the private half).
CREATE TABLE transfer_keys (
  checkout_id TEXT PRIMARY KEY REFERENCES checkouts(id),
  machine_id  TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- One row per sealed chunk; the bytes are a blob, deleted with the row (resume, cancel, expiry, 24 hours).
CREATE TABLE transfer_pack_chunks (
  checkout_id TEXT NOT NULL,
  agent_id    TEXT NOT NULL,
  idx         INTEGER NOT NULL CHECK (idx >= 0),
  blob_hash   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  PRIMARY KEY (checkout_id, agent_id, idx)
);
CREATE INDEX transfer_pack_chunks_blob ON transfer_pack_chunks(blob_hash);

CREATE TABLE pc_actions_new (
  id           TEXT PRIMARY KEY,
  machine_id   TEXT NOT NULL REFERENCES machines(id),
  kind         TEXT NOT NULL CHECK (kind IN ('check','restore','update','disconnect','deliver','reach','release','transfer_key','pack')),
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
