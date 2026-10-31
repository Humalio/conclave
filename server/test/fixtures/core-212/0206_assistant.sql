-- The Assistant (docs/assistant.md): who holds the role, the operator's requests and the replies, the changes made under a
-- request (held, applied, undone), the cards that wait on the operator, and the hourly read counts.
-- No foreign keys: these rows are history, and removing a PC or an agent must not be blocked or cascaded by them.
CREATE TABLE assistant_roles (
  id          TEXT PRIMARY KEY,                       -- asr_…
  agent_id    TEXT NOT NULL,
  granted_by  TEXT NOT NULL,                          -- the administrator
  granted_at  INTEGER NOT NULL,
  renewed_at  INTEGER,
  expires_at  INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,                          -- of that administrator's password and two-factor
  ended_at    INTEGER,
  end_reason  TEXT
);
-- One holder at a time.
CREATE UNIQUE INDEX assistant_roles_one ON assistant_roles(ifnull(ended_at, 0)) WHERE ended_at IS NULL;

CREATE TABLE assistant_requests (
  id            TEXT PRIMARY KEY,                     -- req_…
  role_id       TEXT NOT NULL,
  agent_id      TEXT NOT NULL,
  admin_id      TEXT NOT NULL,
  session_hash  BLOB NOT NULL,                        -- the console session that sent it
  text          TEXT NOT NULL,
  allow_changes INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  delivered_at  INTEGER,
  changes       INTEGER NOT NULL DEFAULT 0,
  voided_at     INTEGER,
  void_reason   TEXT
);
CREATE INDEX assistant_requests_role ON assistant_requests(role_id, created_at);

CREATE TABLE assistant_replies (
  id         TEXT PRIMARY KEY,                        -- asp_…
  request_id TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX assistant_replies_request ON assistant_replies(request_id, created_at);

CREATE TABLE assistant_changes (
  id         TEXT PRIMARY KEY,                        -- chg_…
  request_id TEXT NOT NULL,
  role_id    TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  route      TEXT NOT NULL,                           -- "METHOD /api/pattern"
  url        TEXT NOT NULL,
  body       TEXT,
  summary    TEXT NOT NULL,
  target     TEXT NOT NULL,                           -- what it changes, "<kind>:<id>"
  before     TEXT,                                    -- the earlier state, for the panel and for Undo
  after      TEXT,
  undo       TEXT,                                    -- what Undo needs
  marker     TEXT,                                    -- the target's state Undo (or a held change) expects to find
  status     TEXT NOT NULL CHECK (status IN ('held','applied','undone','failed','cancelled')),
  created_at INTEGER NOT NULL,
  release_at INTEGER,
  applied_at INTEGER,
  undone_at  INTEGER,
  undone_by  TEXT,
  note       TEXT
);
CREATE INDEX assistant_changes_request ON assistant_changes(request_id, created_at);
CREATE INDEX assistant_changes_status ON assistant_changes(status, release_at);

CREATE TABLE assistant_cards (
  id         TEXT PRIMARY KEY,                        -- card_…
  request_id TEXT NOT NULL,
  role_id    TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  route      TEXT NOT NULL,
  method     TEXT NOT NULL,
  url        TEXT NOT NULL,
  body       TEXT,
  summary    TEXT NOT NULL,
  state_hash TEXT NOT NULL,                           -- of what the call changes, when the card was made
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','confirming','confirmed','declined','withdrawn','expired','failed')),
  decided_at INTEGER,
  decided_by TEXT,
  outcome    TEXT
);
CREATE INDEX assistant_cards_status ON assistant_cards(status, expires_at);

CREATE TABLE assistant_reads (
  hour     INTEGER NOT NULL,
  role_id  TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  route    TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  flushed  INTEGER NOT NULL DEFAULT 0,                -- written to the audit
  PRIMARY KEY (hour, agent_id, route)
);
