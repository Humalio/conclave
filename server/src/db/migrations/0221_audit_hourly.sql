CREATE TABLE IF NOT EXISTS audit_hourly (
  stream TEXT NOT NULL,
  hour INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  credential TEXT NOT NULL,
  app_credential TEXT NOT NULL,
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  origin TEXT NOT NULL,
  folder TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  PRIMARY KEY (stream, hour, actor_kind, actor_id, credential, app_credential, action, result, origin, folder)
);

CREATE TABLE IF NOT EXISTS audit_hourly_cursor (
  stream TEXT PRIMARY KEY,
  last_row INTEGER NOT NULL CHECK (last_row >= 0)
);

CREATE TABLE IF NOT EXISTS audit_hourly_totals (
  stream TEXT NOT NULL,
  hour INTEGER NOT NULL,
  total INTEGER NOT NULL,
  problems INTEGER NOT NULL,
  denied INTEGER NOT NULL,
  PRIMARY KEY (stream,hour)
);

CREATE TABLE IF NOT EXISTS audit_hourly_leaders (
  stream TEXT NOT NULL,
  hour INTEGER NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  total INTEGER NOT NULL,
  problems INTEGER NOT NULL,
  PRIMARY KEY (stream,hour,kind,value)
);
