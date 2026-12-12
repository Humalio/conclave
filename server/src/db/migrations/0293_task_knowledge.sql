CREATE TABLE task_knowledge (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('note','decision')),
  source TEXT NOT NULL,
  file_id TEXT REFERENCES files(id) ON DELETE CASCADE,
  section TEXT NOT NULL DEFAULT '',
  revision TEXT,
  reason TEXT NOT NULL
);
CREATE UNIQUE INDEX task_knowledge_note ON task_knowledge(task_id,file_id,section) WHERE kind='note';
CREATE UNIQUE INDEX task_knowledge_decision ON task_knowledge(task_id,source) WHERE kind='decision';
