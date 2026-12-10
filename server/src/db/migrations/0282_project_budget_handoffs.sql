CREATE TABLE project_budget_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  snapshot TEXT NOT NULL,
  instructions TEXT NOT NULL,
  proposal TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','proposed','applied','dismissed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX project_budget_handoffs_project ON project_budget_handoffs(project_id, status, created_at);
