-- Pin to top (docs/dashboard-ux.md "Needs you order"): one viewer putting one Needs you row first, kept beside Later in the
-- dismissals table. For a pin, `record` is the row's id and `episode` its version, so a pin ends when the version changes,
-- as Later does. A row is never both pinned and set aside for the same viewer: setting one clears the other.
-- The CHECK on `kind` cannot be altered in place, so the table is rebuilt with the same columns.
CREATE TABLE attention_dismissals_new (
  user_id      TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  record       TEXT NOT NULL,
  episode      TEXT NOT NULL,
  dismissed_at INTEGER NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'dismiss' CHECK (kind IN ('dismiss','later','pin')),
  until        INTEGER,
  PRIMARY KEY (user_id, record, episode)
);
INSERT INTO attention_dismissals_new (user_id, record, episode, dismissed_at, kind, until) SELECT user_id, record, episode, dismissed_at, kind, until FROM attention_dismissals;
DROP TABLE attention_dismissals;
ALTER TABLE attention_dismissals_new RENAME TO attention_dismissals;
