-- What a run the connector started may do, as its connector reported it with the turn key: {"shell":bool,"folders":bool}.
-- It lives and ends with that key. NULL: a login, or a connector that does not report it.
ALTER TABLE session_tokens ADD COLUMN run_access TEXT CHECK (run_access IS NULL OR json_valid(run_access));
-- Since when the open turn waits for a session with shell or folder access: a run without either stepped back from it.
ALTER TABLE task_turns ADD COLUMN access_wait_at INTEGER;
