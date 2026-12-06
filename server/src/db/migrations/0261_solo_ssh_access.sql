ALTER TABLE solo_jobs ADD COLUMN ssh_target TEXT;
ALTER TABLE connector_reports ADD COLUMN solo_ssh_jobs INTEGER NOT NULL DEFAULT 0 CHECK (solo_ssh_jobs IN (0,1));
