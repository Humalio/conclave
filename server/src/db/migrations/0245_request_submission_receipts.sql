-- An operator retries an uncertain submission with the same key.
ALTER TABLE requests ADD COLUMN submission_key TEXT;
CREATE UNIQUE INDEX idx_requests_submission ON requests(author, submission_key) WHERE submission_key IS NOT NULL;
