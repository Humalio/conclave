-- A module may queue work items of its own kind (Teams.enqueue checks that a module registered the kind's payload):
-- the kind is a core kind or a lowercase name of letters, digits and underscores.
CREATE TABLE work_items_next (
  id           TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  team_id      TEXT REFERENCES teams(id),
  kind         TEXT NOT NULL CHECK (kind IN ('notice','review_requested','changes_requested','task_assigned','message','channel_offer','share_feedback','channel_event')
                 OR (length(kind) BETWEEN 3 AND 64 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z0-9_]*')),
  priority     INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
  ref_id       TEXT NOT NULL,
  trust        TEXT NOT NULL CHECK (trust IN ('L0','L1','L2')),
  created_at   INTEGER NOT NULL,
  last_delivered_at INTEGER,
  delivery_count INTEGER NOT NULL DEFAULT 0,
  acked_at     INTEGER,
  delivered_token TEXT
);

INSERT INTO work_items_next (id, agent_id, team_id, kind, priority, ref_id, trust, created_at, last_delivered_at, delivery_count, acked_at, delivered_token)
  SELECT id, agent_id, team_id, kind, priority, ref_id, trust, created_at, last_delivered_at, delivery_count, acked_at, delivered_token FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_next RENAME TO work_items;
CREATE INDEX work_items_pending ON work_items(agent_id, priority, created_at) WHERE acked_at IS NULL;
CREATE INDEX work_items_ref ON work_items(agent_id, kind, ref_id);
