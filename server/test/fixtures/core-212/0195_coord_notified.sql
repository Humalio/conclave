-- A task that did not reach its holder: the coordinator is told once when the pickup time passes (docs/specification.md, Delivery order).
ALTER TABLE task_turns ADD COLUMN coord_notified_at INTEGER;
