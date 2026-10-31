-- The model an operator chose for an agent in the console (the Model row on its page). model_chosen_at is null until someone chooses: the connector
-- leaves a folder's own model alone until then. A chosen model_choice of null means "PC default" (the client's own setting).
ALTER TABLE agents ADD COLUMN model_choice TEXT;
ALTER TABLE agents ADD COLUMN model_chosen_at INTEGER;
