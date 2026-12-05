ALTER TABLE requests ADD COLUMN answer_only INTEGER NOT NULL DEFAULT 0 CHECK(answer_only IN(0,1));

CREATE TABLE team_answer_only (
  team_id TEXT PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE
);

CREATE TABLE answer_only_receipts (
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  reply_id TEXT NOT NULL REFERENCES request_replies(id) ON DELETE CASCADE,
  PRIMARY KEY(request_id,attempt)
);
