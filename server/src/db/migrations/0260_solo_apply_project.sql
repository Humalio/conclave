ALTER TABLE solo_jobs ADD COLUMN apply_project INTEGER NOT NULL DEFAULT 0 CHECK (apply_project IN (0,1));
