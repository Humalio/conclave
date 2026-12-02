-- Signed connector releases uploaded to the hub (docs/connector.md, "Releases on the hub"): the hub is the first place a
-- release lives. The bytes are in the content-addressed blob store; these rows name them. A release is served only once
-- all five files are there and checked against the release keys the connector carries.
CREATE TABLE connector_release_files (
  version     TEXT NOT NULL,
  name        TEXT NOT NULL,
  blob_hash   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL,
  uploaded_by TEXT,
  PRIMARY KEY (version, name)
);

CREATE TABLE connector_releases (
  version     TEXT PRIMARY KEY,
  key_id      TEXT NOT NULL,
  created_at  TEXT,              -- the signed manifest's created_at, as the release script wrote it
  checked_at  INTEGER NOT NULL,  -- when the hub checked the complete set
  checked_by  TEXT
);

-- Each PC's last update attempt as its connector reported it: the version, whether it went through, the fixed reason
-- code when it did not, and where the files came from (hub, github or both).
CREATE TABLE connector_update_results (
  machine_id TEXT PRIMARY KEY REFERENCES machines(id),
  version    TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  reason     TEXT,
  source     TEXT,
  at         INTEGER NOT NULL
);
