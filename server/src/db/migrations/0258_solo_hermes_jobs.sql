ALTER TABLE solo_jobs ADD COLUMN coding_client TEXT CHECK (coding_client = 'hermes');
ALTER TABLE connector_reports ADD COLUMN solo_hermes_jobs INTEGER NOT NULL DEFAULT 0;
