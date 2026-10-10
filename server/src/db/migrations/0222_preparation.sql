ALTER TABLE projects ADD COLUMN prep_found_cap INTEGER NOT NULL DEFAULT 5 CHECK(prep_found_cap BETWEEN 0 AND 20);
ALTER TABLE projects ADD COLUMN legacy_task_intake TEXT NOT NULL DEFAULT 'backlog' CHECK(legacy_task_intake IN ('backlog','open'));
UPDATE projects SET legacy_task_intake=task_intake;
ALTER TABLE tasks ADD COLUMN prep_stage TEXT CHECK(prep_stage IN ('request','design','review','ready'));
ALTER TABLE tasks ADD COLUMN prep_rank INTEGER;
ALTER TABLE tasks ADD COLUMN prep_stage_at INTEGER;
ALTER TABLE tasks ADD COLUMN prep_size TEXT CHECK(prep_size IN ('S','M','L'));
ALTER TABLE tasks ADD COLUMN prep_review_ref TEXT;
ALTER TABLE tasks ADD COLUMN prep_drop_reason TEXT;
ALTER TABLE tasks ADD COLUMN prep_assignee TEXT;
ALTER TABLE tasks ADD COLUMN found_from TEXT CHECK(found_from IN ('team','feedback','message','share','hub'));
ALTER TABLE tasks ADD COLUMN found_ref TEXT;
ALTER TABLE tasks ADD COLUMN prep_migrated INTEGER NOT NULL DEFAULT 0;

UPDATE tasks SET prep_stage='ready', prep_rank=rowid, prep_stage_at=updated_at,
  found_from=CASE WHEN operator_request_source IS NULL AND created_by_agent IS NOT NULL THEN 'team' ELSE NULL END,
  prep_migrated=1 WHERE status='backlog';
CREATE INDEX tasks_preparation_team ON tasks(team_id,prep_stage,prep_rank) WHERE status='backlog';
CREATE INDEX tasks_unstarted_findings ON tasks(team_id,found_from,status) WHERE found_from IS NOT NULL;

CREATE TRIGGER prep_backlog_insert AFTER INSERT ON tasks WHEN NEW.status='backlog' AND NEW.prep_stage IS NULL
BEGIN
  UPDATE tasks SET prep_stage='request', prep_rank=NEW.rowid, prep_stage_at=NEW.created_at WHERE id=NEW.id;
END;

CREATE TRIGGER prep_backlog_enter AFTER UPDATE OF status ON tasks WHEN NEW.status='backlog' AND OLD.status<>'backlog'
BEGIN
  UPDATE tasks SET prep_stage='ready', prep_rank=NEW.rowid, prep_stage_at=NEW.updated_at WHERE id=NEW.id;
END;

CREATE TRIGGER prep_backlog_exit AFTER UPDATE OF status ON tasks WHEN OLD.status='backlog' AND NEW.status<>'backlog'
BEGIN
  UPDATE tasks SET prep_stage=NULL, prep_rank=NULL, prep_stage_at=NULL, prep_migrated=0 WHERE id=NEW.id;
END;
