ALTER TABLE solo_jobs ADD COLUMN work_kind TEXT NOT NULL DEFAULT 'answer' CHECK (work_kind IN ('answer', 'files'));
ALTER TABLE solo_jobs ADD COLUMN outputs TEXT;
ALTER TABLE solo_jobs ADD COLUMN keep_outputs TEXT;
ALTER TABLE connector_reports ADD COLUMN solo_file_jobs INTEGER NOT NULL DEFAULT 0;
