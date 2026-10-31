-- The operator posts in team rooms (docs/connector.md, "The operator posts in a team room"). A message's human sender: set only by the console's
-- admin route, never by an agent. An operator post is the `system` kind (no agent sender) with this column set; a hub system
-- message leaves it NULL. Added with ALTER TABLE, so the large messages table is not rebuilt.
ALTER TABLE messages ADD COLUMN sender_user_id TEXT REFERENCES admin_users(id);
CREATE INDEX idx_messages_sender_user ON messages(sender_user_id, client_msg_id) WHERE sender_user_id IS NOT NULL;
