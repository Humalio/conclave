-- Onboarding: which coding client an agent runs on (claude, codex or hermes). Null means claude, the default.
-- Set from the role's `client` at approval and changed by the operator (PUT /api/agents/:id/client, audited); the connector
-- reads it at pickup and on `conclave setup retry`, so it builds the folder for that client.
ALTER TABLE agents ADD COLUMN client TEXT CHECK (client IS NULL OR client IN ('claude','codex','hermes'));
