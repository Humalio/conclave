-- Evidence that challenges a paper claim is a distinct Blueprint link.
CREATE TABLE bp_links_next (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_key TEXT NOT NULL,
  to_key TEXT NOT NULL,
  rel TEXT NOT NULL CHECK (rel IN ('delivers','ships','governs','supersedes','threatens','blocks','evidence','studies','contradicts')),
  created_by_kind TEXT NOT NULL,
  created_by_id TEXT,
  created_at INTEGER NOT NULL,
  pin TEXT CHECK (pin IS NULL OR json_valid(pin)),
  PRIMARY KEY (project_id, from_key, to_key, rel)
);

INSERT INTO bp_links_next SELECT project_id, from_key, to_key, rel, created_by_kind, created_by_id, created_at, pin FROM bp_links;
DROP TABLE bp_links;
ALTER TABLE bp_links_next RENAME TO bp_links;
CREATE INDEX bp_links_to ON bp_links(project_id, to_key);
