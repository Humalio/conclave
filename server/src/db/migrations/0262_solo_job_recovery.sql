ALTER TABLE solo_jobs ADD COLUMN clarification TEXT;
ALTER TABLE solo_jobs ADD COLUMN continued_text INTEGER NOT NULL DEFAULT 0;
ALTER TABLE solo_jobs ADD COLUMN ssh_evidence TEXT;
ALTER TABLE solo_jobs ADD COLUMN folder_wait_deadline INTEGER;
ALTER TABLE connector_reports ADD COLUMN solo_ssh_evidence INTEGER NOT NULL DEFAULT 0 CHECK (solo_ssh_evidence IN (0,1));
