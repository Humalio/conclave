CREATE TABLE challenge_questions (
  challenge_id TEXT PRIMARY KEY REFERENCES challenges(id),
  question_id TEXT NOT NULL UNIQUE REFERENCES decisions(id),
  linked_by TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
-- A withdrawn request leaves the recommendation available for a standalone decision.
CREATE TRIGGER challenge_question_withdrawn AFTER UPDATE OF status ON decisions
WHEN NEW.status='withdrawn' AND OLD.status<>'withdrawn'
BEGIN
  UPDATE challenges SET revision=revision+1,updated_at=NEW.updated_at
    WHERE status='open' AND id=(SELECT challenge_id FROM challenge_questions WHERE question_id=NEW.id);
  DELETE FROM challenge_questions WHERE question_id=NEW.id;
END;
