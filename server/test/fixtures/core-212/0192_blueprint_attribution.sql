ALTER TABLE bp_proposals ADD COLUMN member_user_id TEXT;
ALTER TABLE projects ADD COLUMN walls TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(walls));
ALTER TABLE bp_links ADD COLUMN pin TEXT CHECK (pin IS NULL OR json_valid(pin));
ALTER TABLE vault_folder_flags ADD COLUMN owner_user_id TEXT;