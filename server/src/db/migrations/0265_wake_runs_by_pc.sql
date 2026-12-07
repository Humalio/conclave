-- A team member can use different PCs for different teams. A report replaces
-- only the previous report from that agent on the same PC.
CREATE TABLE wake_runs_by_pc (
  agent_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  state TEXT NOT NULL,
  task_id TEXT,
  session_id TEXT,
  waiting_on TEXT,
  started_at INTEGER,
  last_activity_at INTEGER,
  resumes_at INTEGER,
  updated_at INTEGER NOT NULL,
  run_id TEXT,
  problem TEXT,
  PRIMARY KEY (agent_id, machine_id)
);
CREATE INDEX idx_wake_runs_by_pc_machine ON wake_runs_by_pc(machine_id, updated_at DESC);

INSERT INTO wake_runs_by_pc
  (agent_id, machine_id, state, task_id, session_id, waiting_on, started_at, last_activity_at, resumes_at, updated_at, run_id, problem)
SELECT agent_id, machine_id, state, task_id, session_id, waiting_on, started_at, last_activity_at, resumes_at, updated_at, run_id, problem
FROM wake_runs;

CREATE TABLE retired_wake_attempts_by_pc (
  sequence INTEGER PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  UNIQUE (agent_id, machine_id, run_id)
);
CREATE INDEX idx_retired_wake_attempts_by_pc_sequence ON retired_wake_attempts_by_pc(agent_id, machine_id, sequence DESC);

-- Old retired attempts lack a reporting PC. Carry them to the last known PC
-- without letting them suppress reports from any other PC.
INSERT INTO retired_wake_attempts_by_pc (sequence, agent_id, machine_id, run_id)
SELECT a.sequence, a.agent_id, w.machine_id, a.run_id
FROM retired_wake_attempts a JOIN wake_runs w ON w.agent_id=a.agent_id;
