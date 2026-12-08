ALTER TABLE solo_jobs ADD COLUMN model TEXT CHECK (model IS NULL OR (coding_client IS 'hermes' AND work_kind = 'files'));
