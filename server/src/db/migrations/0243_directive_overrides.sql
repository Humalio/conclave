-- Clash hints (docs/directives.md, Clash hints): an Overrides link the operator sets from one directive to another that it
-- replaces where both apply. A link is a hint only: agents still get both rules and precedence decides. Removing one sets
-- removed_at; rows are never deleted. One active row per pair.
-- Upgrade in place: one new table, no row changes.

CREATE TABLE directive_overrides (
  id           TEXT PRIMARY KEY,                   -- dov_…
  directive_id TEXT NOT NULL REFERENCES directives(id),  -- the rule that overrides
  overrides_id TEXT NOT NULL REFERENCES directives(id),  -- the rule it overrides
  note         TEXT,
  created_by   TEXT,
  created_at   INTEGER NOT NULL,
  removed_by   TEXT,
  removed_at   INTEGER
);
CREATE UNIQUE INDEX idx_directive_overrides_active ON directive_overrides(directive_id, overrides_id) WHERE removed_at IS NULL;
CREATE INDEX idx_directive_overrides_target ON directive_overrides(overrides_id);
