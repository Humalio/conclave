CREATE INDEX IF NOT EXISTS audit_action_time ON audit_events(action, created_at);
CREATE INDEX IF NOT EXISTS audit_time ON audit_events(created_at);
