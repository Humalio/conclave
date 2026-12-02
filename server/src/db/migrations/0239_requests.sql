-- Requests (docs/workflow-reference.md, "Requests"): one thing the operator asks one agent of a team, and the hub objects
-- that answer it. A request holds only who was asked, the operator's words and when it was closed or reopened; its state is
-- worked out from what links back to it (tasks, team questions, coordinator reports and short replies), never stored.
-- Upgrade in place: two new tables and a nullable link column on each answering table, no row changes.

CREATE TABLE requests (
  id          TEXT PRIMARY KEY,                    -- req_…
  project_id  TEXT REFERENCES projects(id),
  team_id     TEXT NOT NULL REFERENCES teams(id),
  agent_id    TEXT NOT NULL REFERENCES agents(id), -- the recipient (the team's coordinator unless the operator picked another member)
  author      TEXT NOT NULL,                       -- the operator: an admin id or a console user id
  text        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  closed_at   INTEGER,
  closed_by   TEXT,
  reopened_at INTEGER                              -- the last reopen: what came before it no longer makes the request done
);
CREATE INDEX idx_requests_team ON requests(team_id, created_at);
CREATE INDEX idx_requests_agent ON requests(agent_id, closed_at);

CREATE TABLE request_replies (
  id          TEXT PRIMARY KEY,                    -- rqr_…
  request_id  TEXT NOT NULL REFERENCES requests(id),
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  text        TEXT NOT NULL,
  final       INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0,1)),
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_request_replies ON request_replies(request_id, created_at);

ALTER TABLE tasks ADD COLUMN request_id TEXT REFERENCES requests(id);
ALTER TABLE decisions ADD COLUMN request_id TEXT REFERENCES requests(id);
ALTER TABLE bp_items ADD COLUMN request_id TEXT REFERENCES requests(id);
CREATE INDEX idx_tasks_request ON tasks(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_decisions_request ON decisions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_bp_items_request ON bp_items(request_id) WHERE request_id IS NOT NULL;
