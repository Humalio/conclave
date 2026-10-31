-- Preserve the existing task row shape and index used by historical task records.
ALTER TABLE tasks ADD COLUMN idea_id TEXT;

CREATE INDEX idx_tasks_idea ON tasks(idea_id) WHERE idea_id IS NOT NULL;
