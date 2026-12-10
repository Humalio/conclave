-- Roles and subagents can bring guides into the agent's brief.
ALTER TABLE library_items ADD COLUMN required_guides TEXT NOT NULL DEFAULT '[]';
ALTER TABLE library_item_versions ADD COLUMN required_guides TEXT NOT NULL DEFAULT '[]';

-- Source references belong to the operator who saved them. They never enter a brief.
CREATE TABLE library_private_sources (
  item_id TEXT NOT NULL,
  admin_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  sources TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (item_id, admin_id)
);
CREATE TRIGGER delete_library_private_sources AFTER DELETE ON library_items BEGIN
  DELETE FROM library_private_sources WHERE item_id=OLD.id;
END;
CREATE TRIGGER delete_directive_private_sources AFTER DELETE ON directives BEGIN
  DELETE FROM library_private_sources WHERE item_id=OLD.id;
END;
