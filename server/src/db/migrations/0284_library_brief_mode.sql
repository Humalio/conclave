ALTER TABLE library_items ADD COLUMN brief_mode TEXT NOT NULL DEFAULT 'inline' CHECK (brief_mode IN ('inline','reference'));
ALTER TABLE library_item_versions ADD COLUMN brief_mode TEXT NOT NULL DEFAULT 'inline' CHECK (brief_mode IN ('inline','reference'));
