-- A team setting: wake every member on every room message (docs/connector.md, who a room message wakes). Off by default: a message wakes only the
-- members it addresses, the holders of the tasks it names, or, with neither, the team's coordinators.
ALTER TABLE teams ADD COLUMN wake_all INTEGER NOT NULL DEFAULT 0 CHECK (wake_all IN (0,1));
