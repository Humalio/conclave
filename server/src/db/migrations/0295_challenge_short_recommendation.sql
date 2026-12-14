-- The lead's recommendation may carry a one-line summary and up to 4 labelled points (JSON), shown first on the challenge page.
ALTER TABLE challenge_messages ADD COLUMN in_short TEXT;
ALTER TABLE challenge_messages ADD COLUMN points TEXT;
