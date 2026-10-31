-- Where an access request was asked from (docs/authorization.md, "Asking from a turn"): a login session or a connector turn,
-- the PC and run of that turn (the task it is for goes in the existing task_ref, now filled). Shown to the decider; it never changes what an approval grants.
ALTER TABLE access_requests ADD COLUMN asked_via TEXT NOT NULL DEFAULT 'login' CHECK (asked_via IN ('login','turn'));
ALTER TABLE access_requests ADD COLUMN machine_id TEXT;
ALTER TABLE access_requests ADD COLUMN run_ref TEXT;
CREATE INDEX idx_access_requests_agent_created ON access_requests(agent_id, created_at);
