-- migrate: foreign_keys off
-- A task's original owner leaves the core tasks table (docs/modules.md, "Module data parked by core"), as the other
-- account columns did in 0234. Each owner that is set is parked under 'users', whose own migration adopts it where the
-- task and the person still exist. The column carries a foreign key, so tasks is rebuilt: every row keeps its rowid
-- (a backlog task's preparation rank is its rowid), and the indexes and triggers come back after the rows, so no
-- trigger fires on them. Other tables keep referring to tasks by name.

INSERT INTO module_parking SELECT 'users', 'tasks', id, 'origin_owner_id', origin_owner_id FROM tasks WHERE origin_owner_id IS NOT NULL;

CREATE TABLE tasks_new (
  id              TEXT PRIMARY KEY,
  room_id         TEXT REFERENCES rooms(id),
  team_id         TEXT REFERENCES teams(id),
  title           TEXT NOT NULL,
  description     TEXT,
  status          TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('backlog','open','assigned','in_progress','in_review','approved','changes_requested','blocked','done','cancelled','discarded')),
  review_rounds   INTEGER NOT NULL DEFAULT 0,
  claimable       INTEGER NOT NULL DEFAULT 0 CHECK (claimable IN (0,1)),
  assignee_agent_id TEXT REFERENCES agents(id),
  reviewer_agent_id TEXT REFERENCES agents(id),
  lease_expires_at INTEGER,
  progress_until  INTEGER,
  share_id        TEXT, share_version INTEGER,
  summary         TEXT,
  review_comments TEXT,
  blocked_reason  TEXT,
  approval_requested INTEGER NOT NULL DEFAULT 0,
  created_by_agent TEXT REFERENCES agents(id),
  version         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  dismissed_at    INTEGER,
  overdue_at      INTEGER,
  plan_refs       TEXT NOT NULL DEFAULT '[]',
  submitted_version INTEGER,
  blocked_from    TEXT,
  review          TEXT NOT NULL DEFAULT 'required' CHECK (review IN ('required', 'none')),
  operator_request_source TEXT,                       -- where the operator asked for it ("chat with operator")
  operator_request_by     TEXT REFERENCES agents(id), -- the coordinator who relayed the request
  operator_request_at     INTEGER, blocked_by_decision TEXT, tags TEXT NOT NULL DEFAULT '[]', short_summary TEXT, started_at INTEGER, postponed_at INTEGER, lapsed_from TEXT, lapsed_at INTEGER, lapsed_status TEXT, pending_refs TEXT NOT NULL DEFAULT '[]', read_notes TEXT NOT NULL DEFAULT '[]', recorded_by_kind TEXT CHECK (recorded_by_kind IS NULL OR recorded_by_kind IN ('admin','agent')), recorded_by_id TEXT, recorded_at INTEGER, fixes_task_id TEXT REFERENCES tasks(id), prep_stage TEXT CHECK(prep_stage IN ('request','design','review','ready')), prep_rank INTEGER, prep_stage_at INTEGER, prep_size TEXT CHECK(prep_size IN ('S','M','L')), prep_review_ref TEXT, prep_drop_reason TEXT, prep_assignee TEXT, found_from TEXT CHECK(found_from IN ('team','feedback','message','share','hub')), found_ref TEXT, prep_migrated INTEGER NOT NULL DEFAULT 0,
  CHECK (room_id IS NOT NULL OR team_id IS NOT NULL),
  CHECK (reviewer_agent_id IS NULL OR assignee_agent_id IS NULL OR reviewer_agent_id <> assignee_agent_id)
);
INSERT INTO tasks_new (rowid,
  id, room_id, team_id, title, description, status, review_rounds, claimable, assignee_agent_id, reviewer_agent_id,
  lease_expires_at, progress_until, share_id, share_version, summary, review_comments, blocked_reason,
  approval_requested, created_by_agent, version, created_at, updated_at, dismissed_at, overdue_at, plan_refs,
  submitted_version, blocked_from, review, operator_request_source, operator_request_by, operator_request_at,
  blocked_by_decision, tags, short_summary, started_at, postponed_at, lapsed_from, lapsed_at, lapsed_status,
  pending_refs, read_notes, recorded_by_kind, recorded_by_id, recorded_at, fixes_task_id, prep_stage, prep_rank,
  prep_stage_at, prep_size, prep_review_ref, prep_drop_reason, prep_assignee, found_from, found_ref, prep_migrated)
SELECT rowid,
  id, room_id, team_id, title, description, status, review_rounds, claimable, assignee_agent_id, reviewer_agent_id,
  lease_expires_at, progress_until, share_id, share_version, summary, review_comments, blocked_reason,
  approval_requested, created_by_agent, version, created_at, updated_at, dismissed_at, overdue_at, plan_refs,
  submitted_version, blocked_from, review, operator_request_source, operator_request_by, operator_request_at,
  blocked_by_decision, tags, short_summary, started_at, postponed_at, lapsed_from, lapsed_at, lapsed_status,
  pending_refs, read_notes, recorded_by_kind, recorded_by_id, recorded_at, fixes_task_id, prep_stage, prep_rank,
  prep_stage_at, prep_size, prep_review_ref, prep_drop_reason, prep_assignee, found_from, found_ref, prep_migrated FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX idx_tasks_team_updated ON tasks(team_id, updated_at DESC, id);
CREATE INDEX tasks_assignee ON tasks(assignee_agent_id, status);
CREATE INDEX tasks_backlog_list ON tasks(status, postponed_at, created_at) WHERE status = 'backlog';
CREATE INDEX tasks_fixes ON tasks(fixes_task_id) WHERE fixes_task_id IS NOT NULL;
CREATE INDEX tasks_lease ON tasks(lease_expires_at) WHERE lease_expires_at IS NOT NULL;
CREATE INDEX tasks_preparation_team ON tasks(team_id,prep_stage,prep_rank) WHERE status='backlog';
CREATE INDEX tasks_team_status ON tasks(team_id, status);
CREATE INDEX tasks_unstarted_findings ON tasks(team_id,found_from,status) WHERE found_from IS NOT NULL;

CREATE TRIGGER prep_backlog_enter AFTER UPDATE OF status ON tasks WHEN NEW.status='backlog' AND OLD.status<>'backlog'
BEGIN
  UPDATE tasks SET prep_stage='ready', prep_rank=NEW.rowid, prep_stage_at=NEW.updated_at WHERE id=NEW.id;
END;

CREATE TRIGGER prep_backlog_exit AFTER UPDATE OF status ON tasks WHEN OLD.status='backlog' AND NEW.status<>'backlog'
BEGIN
  UPDATE tasks SET prep_stage=NULL, prep_rank=NULL, prep_stage_at=NULL, prep_migrated=0 WHERE id=NEW.id;
END;

CREATE TRIGGER prep_backlog_insert AFTER INSERT ON tasks WHEN NEW.status='backlog' AND NEW.prep_stage IS NULL
BEGIN
  UPDATE tasks SET prep_stage='request', prep_rank=NEW.rowid, prep_stage_at=NEW.created_at WHERE id=NEW.id;
END;
