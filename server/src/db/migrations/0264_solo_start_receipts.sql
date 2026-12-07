-- New submissions look up a receipt across PCs. A non-unique index preserves
-- any older duplicates so an upgrade cannot discard a job or its cleanup state.
CREATE INDEX idx_solo_jobs_start_key ON solo_jobs(start_key, created_at);
