import { auditActions, auditEntry, securityActions, type AuditCategory } from './categories.js';

/** Only for a recorded action no longer in the category map (a record from an older release): the old name rule. */
const PREFIXES = ['key', 'auth', 'admin', 'policy', 'access', 'lockdown', 'reset', 'security', 'connector', 'relay', 'audit', 'user', 'assistant'];
const ACTIONS = ['pc.remove', 'project.delete', 'team.delete', 'vault.file.delete'];
const sqlList = (L: readonly string[]) => L.map((a) => "'" + a.replace(/'/g, "''") + "'").join(',');
export const CALL_FAILURES = ['denied','error','conflict','rate_limited','incident'];
export const CALL_FAILURES_SQL = CALL_FAILURES.map((result) => "'" + result + "'").join(',');
/** A security problem in SQL: an action the map marks (categories.ts), an older action by the old rule, or the Assistant's. */
export const securitySql = (action: string, assistant: string) =>
  "(" + action + " IN (" + sqlList(securityActions()) + ") OR (" + action + " NOT IN (" + sqlList(auditActions()) + ") AND (" +
    PREFIXES.map((prefix) => action + " GLOB '" + prefix + ".*'").join(' OR ') + " OR " + action + " IN (" + sqlList(ACTIONS) + "))) OR " + assistant + ")";
export const revisionProblem = (op: string, origin: string) => '(' + op + "='delete' OR " + origin + "='external_observed')";
const FILE_WRITES = ['fs.create', 'fs.update', 'fs.delete', 'fs.rename', 'fs.restore'];
/**
 * Which access records Files lists, counts and exports (docs/dashboard-ux.md, Auditing workspace). A change is one row,
 * its revision, so the record that an agent was allowed to write is left out. Reads and every refusal stay.
 */
export const fileAccessListed = (action: string, decision: string) =>
  '(' + decision + "='deny' OR " + action + ' NOT IN (' + FILE_WRITES.map((write) => "'" + write + "'").join(',') + '))';

/** An audit row's category (from the map; null for an action no longer in it) and whether it is a security problem. */
export function auditCategory(action: string, assistant: boolean): { category: AuditCategory | null; security: boolean } {
  const e = auditEntry(action);
  return { category: e?.category ?? null, security: assistant || (e ? e.security : PREFIXES.includes(action.split('.', 1)[0]!) || ACTIONS.includes(action)) };
}

export function logProblem(stream: string, action: string, result: string, origin: string): boolean {
  switch (stream) {
    case 'audit': return auditCategory(action, origin === 'assistant').security;
    case 'calls': return CALL_FAILURES.includes(result);
    case 'revisions': return action === 'delete' || origin === 'external_observed';
    case 'access': return result === 'deny';
    default: return false;
  }
}
