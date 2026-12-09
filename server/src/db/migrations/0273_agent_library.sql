-- Agent library and the agent brief (docs/agent-library.md, ADR-007). Directives keep their own tables; the brief builder reads both.
CREATE TABLE library_items (
  id          TEXT PRIMARY KEY,                    -- lib_…
  kind        TEXT NOT NULL CHECK (kind IN ('role','guide','subagent')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,                       -- a subagent's prompt
  name        TEXT,                                -- a subagent's file name: conclave-<name>.md
  description TEXT,                                -- a subagent's description
  model       TEXT,                                -- a subagent's optional model
  version     INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  category    TEXT CHECK (category IS NULL OR category IN ('access','communication','tokens','reporting','sources','process','tooling')),
  tags        TEXT NOT NULL DEFAULT '[]',
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK ((kind = 'subagent') = (name IS NOT NULL))
);
CREATE UNIQUE INDEX idx_library_items_subagent_name ON library_items(name) WHERE name IS NOT NULL AND status = 'active';

CREATE TABLE library_item_versions (
  item_id     TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  description TEXT,
  model       TEXT,
  change_note TEXT,
  changed_by  TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (item_id, version)
);

CREATE TABLE library_assignments (
  id          TEXT PRIMARY KEY,                    -- lia_…
  item_id     TEXT NOT NULL REFERENCES library_items(id),
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('hub','project','team','team_role','agent')),
  scope_ref   TEXT,                                -- project id, team id, "<team id>|<role>", agent id; NULL for hub
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  removed_by  TEXT,
  removed_at  INTEGER
);
CREATE INDEX idx_library_assignments_item ON library_assignments(item_id) WHERE removed_at IS NULL;

CREATE TABLE library_exemptions (
  id          TEXT PRIMARY KEY,                    -- lix_…
  item_id     TEXT NOT NULL REFERENCES library_items(id),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('agent','team','project')),
  target_ref  TEXT NOT NULL,
  note        TEXT,
  created_by  TEXT,
  created_at  INTEGER NOT NULL,
  removed_by  TEXT,
  removed_at  INTEGER
);
CREATE INDEX idx_library_exemptions_item ON library_exemptions(item_id) WHERE removed_at IS NULL;

-- One row per agent: the brief as last built, what the PC last wrote, and what the agent last read with brief_read {ack: true}.
CREATE TABLE agent_briefs (
  agent_id          TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  version           TEXT NOT NULL,
  built_at          INTEGER NOT NULL,
  delivered_version TEXT,
  delivered_at      INTEGER,
  size              INTEGER NOT NULL,
  shortened         TEXT NOT NULL DEFAULT '[]',     -- ids of the items shortened to fit the budget
  items             TEXT NOT NULL DEFAULT '[]',     -- [{id, version}] of the directives in this version, for the acknowledgement at start
  seen_version      TEXT,
  seen_at           INTEGER
);
