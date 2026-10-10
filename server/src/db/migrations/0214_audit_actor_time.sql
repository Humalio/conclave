CREATE INDEX IF NOT EXISTS audit_actor_time ON audit_events(actor_kind, actor_id, created_at);
