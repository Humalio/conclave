CREATE TABLE task_note_identities (
  reference_id TEXT PRIMARY KEY REFERENCES task_knowledge(id) ON DELETE CASCADE,
  portable_id TEXT NOT NULL,
  last_path TEXT NOT NULL,
  physical_id TEXT,
  verified_revision TEXT
);
CREATE INDEX task_knowledge_by_file ON task_knowledge(file_id);
CREATE INDEX task_note_identities_by_marker ON task_note_identities(portable_id);
-- Keep former enrolled file histories separate even after a task confirms a different file.
CREATE TABLE portable_note_histories (file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE);
CREATE TABLE vault_note_markers (
  file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  portable_id TEXT NOT NULL,
  physical_id TEXT,
  revision TEXT NOT NULL,
  stat_stamp TEXT NOT NULL
);
CREATE INDEX vault_note_markers_by_marker ON vault_note_markers(portable_id);
