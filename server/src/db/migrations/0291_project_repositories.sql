CREATE TABLE project_repositories (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  repository_members TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE repository_attachments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project_repositories(project_id) ON DELETE CASCADE,
  owner TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  machine_label TEXT NOT NULL, destination_id TEXT NOT NULL, destination_label TEXT NOT NULL, approval TEXT NOT NULL,
  branch TEXT NOT NULL, resume_head TEXT, head TEXT, status TEXT NOT NULL DEFAULT 'waiting', observed_at INTEGER,
  UNIQUE(machine_id,destination_id)
);
CREATE INDEX repository_attachments_project ON repository_attachments(project_id,owner);
-- The empty owner denotes shared history. Checkpoint bytes always have an owner.
CREATE TABLE repository_bundles (
  project_id TEXT NOT NULL REFERENCES project_repositories(project_id) ON DELETE CASCADE,
  branch TEXT NOT NULL, owner TEXT NOT NULL, head TEXT NOT NULL, bundle BLOB NOT NULL,
  PRIMARY KEY(project_id,branch,owner)
);
