-- A follow-up can be planned while the preceding task is still open.
ALTER TABLE tasks ADD COLUMN follows_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
CREATE INDEX tasks_follows ON tasks(follows_task_id) WHERE follows_task_id IS NOT NULL;
