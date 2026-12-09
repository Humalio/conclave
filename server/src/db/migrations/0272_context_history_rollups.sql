ALTER TABLE agent_context_history ADD COLUMN sample_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agent_context_history ADD COLUMN fill_count INTEGER;
ALTER TABLE agent_context_history ADD COLUMN fill_sum REAL;
ALTER TABLE agent_context_history ADD COLUMN fill_min REAL;
ALTER TABLE agent_context_history ADD COLUMN fill_max REAL;
ALTER TABLE agent_context_history ADD COLUMN compacts_min INTEGER;
ALTER TABLE agent_context_history ADD COLUMN compacts_max INTEGER;
