const PREFIXES = ['key', 'auth', 'admin', 'policy', 'access', 'lockdown', 'reset', 'security', 'connector', 'relay', 'audit', 'user', 'assistant'];
const ACTIONS = ['pc.remove', 'project.delete', 'team.delete', 'vault.file.delete'];
export const CALL_FAILURES = ['denied','error','conflict','rate_limited','incident'];
export const CALL_FAILURES_SQL = CALL_FAILURES.map((result) => "'" + result + "'").join(',');
export const securitySql = (action: string, assistant: string) =>
  "(" + PREFIXES.map((prefix) => action + " GLOB '" + prefix + ".*'").join(' OR ') +
    " OR " + action + " IN (" + ACTIONS.map((key) => "'" + key + "'").join(',') + ") OR " + assistant + ")";
export const revisionProblem = (op: string, origin: string) => '(' + op + "='delete' OR " + origin + "='external_observed')";
const FILE_WRITES = ['fs.create', 'fs.update', 'fs.delete', 'fs.rename', 'fs.restore'];
/**
 * Which access records Files lists, counts and exports (docs/dashboard-ux.md, Auditing workspace). A change is one row,
 * its revision, so the record that an agent was allowed to write is left out. Reads and every refusal stay.
 */
export const fileAccessListed = (action: string, decision: string) =>
  '(' + decision + "='deny' OR " + action + ' NOT IN (' + FILE_WRITES.map((write) => "'" + write + "'").join(',') + '))';

export function auditCategory(action: string, assistant: boolean): 'security' | 'work' | 'system' {
  if (assistant || PREFIXES.includes(action.split('.',1)[0]!) || ACTIONS.includes(action)) return 'security';
  return /^(task|team|blueprint|work|project|decision)\./.test(action) ? 'work' : 'system';
}

export function logProblem(stream: string, action: string, result: string, origin: string): boolean {
  switch (stream) {
    case 'audit': return auditCategory(action, origin === 'assistant') === 'security';
    case 'calls': return CALL_FAILURES.includes(result);
    case 'revisions': return action === 'delete' || origin === 'external_observed';
    case 'access': return result === 'deny';
    default: return false;
  }
}
