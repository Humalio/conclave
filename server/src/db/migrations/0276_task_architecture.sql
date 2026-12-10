ALTER TABLE tasks ADD COLUMN architecture_requested INTEGER NOT NULL DEFAULT 0 CHECK (architecture_requested IN (0, 1));
ALTER TABLE tasks ADD COLUMN architecture_note TEXT;
