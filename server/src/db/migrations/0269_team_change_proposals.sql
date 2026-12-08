ALTER TABLE decisions ADD COLUMN team_change TEXT CHECK (team_change IS NULL OR json_valid(team_change));
