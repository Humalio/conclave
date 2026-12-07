const LEGACY_PREFIX = 'The operator asks you (request ';

/** Match operator request notice n to the current attempt of request r. Older notices carry the attempt only in the instructions. */
export const REQUEST_NOTICE_ATTEMPT_SQL = `(n.kind='request' AND n.agent_id=r.agent_id AND (
  (n.ref_kind='request' AND n.ref_id=r.id AND n.ref_state=CAST(COALESCE(r.reopened_at,0) AS TEXT))
  OR (n.ref_kind IS NULL AND instr(n.body, '${LEGACY_PREFIX}' || r.id || ',')=1
    AND (r.reopened_at IS NULL OR instr(n.body, 'Use request_reply {request_id: "' || r.id || '", text, reopened_at: ' || r.reopened_at || '}')>0))
))`;

/** A closed or dismissed request no longer asks the agent to start work. */
export const REQUEST_NOTICE_ID_SQL = `COALESCE(n.ref_id,substr(n.body,${LEGACY_PREFIX.length + 1},instr(n.body, ',')-${LEGACY_PREFIX.length + 1}))`;
export const CURRENT_REQUEST_NOTICE_SQL = `EXISTS (SELECT 1 FROM requests r
  WHERE r.id=${REQUEST_NOTICE_ID_SQL}
  AND r.closed_at IS NULL AND r.dismissed_at IS NULL AND ${REQUEST_NOTICE_ATTEMPT_SQL}
  AND EXISTS (SELECT 1 FROM team_members m WHERE m.team_id=r.team_id AND m.agent_id=r.agent_id AND m.removed_at IS NULL))`;
