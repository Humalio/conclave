ALTER TABLE requests ADD COLUMN dismissed_closed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed_closed IN (0, 1));

-- Preserve Undo for existing dismissed requests when their original audit record is still available.
UPDATE requests
SET dismissed_closed = COALESCE((
  SELECT CASE WHEN json_valid(details) THEN json_extract(details, '$.closed') = 1 ELSE 0 END
  FROM audit_events
  WHERE target_kind = 'request' AND target_id = requests.id AND action = 'request.dismiss'
  ORDER BY id DESC LIMIT 1
), 0)
WHERE dismissed_at IS NOT NULL;
