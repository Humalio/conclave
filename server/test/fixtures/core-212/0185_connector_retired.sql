-- A connector version can be retired: only the newest approved version is supported. The row stays for the record.
CREATE TABLE connector_versions_new (
  version       TEXT PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','refused','retired')),
  first_seen_at INTEGER NOT NULL,
  first_seen_pc TEXT REFERENCES machines(id),
  decided_at    INTEGER,
  decided_by    TEXT
);
INSERT INTO connector_versions_new SELECT version, status, first_seen_at, first_seen_pc, decided_at, decided_by FROM connector_versions;
DROP TABLE connector_versions;
ALTER TABLE connector_versions_new RENAME TO connector_versions;
