-- Work on this machine (docs/connector.md, "Work on this machine"): what an agent reports doing on a registered machine,
-- from task_progress with machine. One row per task and machine while it is open; a later report updates it. Only the
-- task's assignee writes rows, and only while the task is in progress. Rows follow the PC (removal, stale PCs) and are kept
-- as long as the daily usage beside them on the PC page (retention.usage_days).
-- Upgrade in place: one new table, no row changes.

CREATE TABLE machine_work (
  id          TEXT PRIMARY KEY,                     -- mw_…
  machine_id  TEXT NOT NULL REFERENCES machines(id),
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  team_id     TEXT NOT NULL REFERENCES teams(id),
  what        TEXT,                                 -- the last note, one line, at most 120 characters (agent text)
  started_at  INTEGER NOT NULL,                     -- the first report naming this machine for this task
  reported_at INTEGER NOT NULL,                     -- the last report
  ends_at     INTEGER,                              -- the agent's own estimate for this work (machine_until); never the check-in time
  ended_at    INTEGER,
  end_reason  TEXT CHECK (end_reason IN ('done','task','no_report'))
);
CREATE INDEX idx_machine_work_machine ON machine_work(machine_id, ended_at);
CREATE UNIQUE INDEX idx_machine_work_open ON machine_work(task_id, machine_id) WHERE ended_at IS NULL;
