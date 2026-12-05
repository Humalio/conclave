-- Preserve the operator's wording separately from the coordinator's task description.
ALTER TABLE tasks ADD COLUMN operator_brief TEXT;

UPDATE tasks
   SET operator_brief = (SELECT text FROM requests WHERE requests.id = tasks.request_id AND requests.team_id = tasks.team_id)
 WHERE request_id IS NOT NULL;

CREATE TRIGGER task_operator_brief_immutable
BEFORE UPDATE OF operator_brief ON tasks
FOR EACH ROW WHEN OLD.operator_brief IS NOT NULL AND NEW.operator_brief IS NOT OLD.operator_brief
BEGIN
  SELECT RAISE(ABORT, 'The original operator brief is immutable');
END;
