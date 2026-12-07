ALTER TABLE assistant_requests ADD COLUMN submission_key TEXT;
CREATE UNIQUE INDEX assistant_requests_submission ON assistant_requests(admin_id, submission_key) WHERE submission_key IS NOT NULL;
