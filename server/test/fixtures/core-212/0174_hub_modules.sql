-- Modules (modules design, M2): which built-in modules an administrator switched, and their sub-feature settings. A module
-- with no row is on with its default settings. Switching never touches a module's own tables.
CREATE TABLE hub_modules (
  id          TEXT PRIMARY KEY,
  enabled     INTEGER NOT NULL CHECK (enabled IN (0,1)),
  settings    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(settings)),
  updated_at  INTEGER NOT NULL,
  updated_by  TEXT
);
