-- Dismissed requests (docs/workflow-reference.md, "Requests"): the operator can take a request out of the Requests list and
-- bring it back. Dismissing is a flag, never a delete: the request, its answers and its links to tasks, questions and
-- reports stay, and the audit records both steps.
-- Upgrade in place: two nullable columns, no row changes.

ALTER TABLE requests ADD COLUMN dismissed_at INTEGER;
ALTER TABLE requests ADD COLUMN dismissed_by TEXT;
