CREATE TABLE project_external_ids (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  system TEXT NOT NULL,
  external_id TEXT NOT NULL,
  PRIMARY KEY (project_id, system, external_id)
);

CREATE INDEX project_external_ids_lookup ON project_external_ids(system, external_id, project_id);
