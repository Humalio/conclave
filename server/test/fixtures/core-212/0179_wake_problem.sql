-- A woken run's problem, in fixed words: the Hermes run states "model credentials missing or invalid" (401) and "rate limited" (429).
-- Cleared by the next report that does not carry one.
ALTER TABLE wake_runs ADD COLUMN problem TEXT;
