ALTER TABLE solo_jobs ADD COLUMN run_as TEXT NOT NULL DEFAULT 'agent' CHECK (run_as IN ('agent','team'));
ALTER TABLE solo_jobs ADD COLUMN team_receipt TEXT;
