CREATE TABLE seat_profile_additions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  PRIMARY KEY (agent_id, item_id)
);
