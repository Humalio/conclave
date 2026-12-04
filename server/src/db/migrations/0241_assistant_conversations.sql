-- Assistant conversations (docs/assistant.md, "Conversations"; ADR-028): the operator's messages to the Assistant belong to
-- one conversation at a time, kept on the hub under the administrator's account so it follows them to another device. Clear
-- starts a new conversation and hides the old one; it never deletes a request, a reply or a change, because Undo and the
-- audit refer to them. A request sent before this release has no conversation and reads as an earlier chat.
-- Upgrade in place: one new table and a nullable column, no row changes.

CREATE TABLE assistant_conversations (
  id          TEXT PRIMARY KEY,                     -- conv_…
  admin_id    TEXT NOT NULL,                        -- the administrator it belongs to
  started_at  INTEGER NOT NULL,
  cleared_at  INTEGER                               -- set by Clear: hidden from the popup and the list, never deleted
);
CREATE INDEX assistant_conversations_admin ON assistant_conversations(admin_id, cleared_at);

ALTER TABLE assistant_requests ADD COLUMN conversation_id TEXT;
CREATE INDEX assistant_requests_conversation ON assistant_requests(conversation_id, created_at);
