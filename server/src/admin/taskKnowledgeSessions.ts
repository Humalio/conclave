import type { Db } from '../db/db.js';
import { KeyError, type Credential, type Keys } from '../keys/keys.js';
import type { Cap, Rule } from '../policy/engine.js';
import type { KnowledgeSession } from '../teams/taskKnowledge.js';

type Inspect = (credential: Credential, app: Credential) => {
  rules: Rule[];
  cap: Cap;
  check: (action: string, resource: string) => { allowed: boolean };
};

/** Live login pairs only. Inspecting a task never renews a token or changes an agent's last-seen time. */
export function knowledgeSessions(db: Db, keys: Keys, agentId: string, inspect: Inspect): KnowledgeSession[] {
  const now = Date.now();
  const logins = db.prepare(`SELECT DISTINCT t.session_credential_id AS credential, t.app_credential_id AS app, t.task_launch_id AS launch
    FROM session_tokens t JOIN credentials c ON c.id=t.session_credential_id
    WHERE c.agent_id=? AND t.suspended_at IS NULL AND t.revoked_at IS NULL AND t.expires_at>?`)
    .all(agentId, now) as { credential: string; app: string; launch: string | null }[];
  const result = new Map<string, KnowledgeSession>();
  for (const login of logins) {
    const pair = login.credential + '/' + login.app;
    if (result.has(pair)) continue;
    const c = keys.credential(login.credential), app = keys.credential(login.app);
    if (!c || !app || keys.effectiveStatus(c, now) !== 'active' || keys.effectiveStatus(app, now) !== 'active') continue;
    if (c.kind !== 'session_key' || app.kind !== 'app_key' || !app.machine_id || keys.machine(app.machine_id)?.status !== 'active') continue;
    if (login.launch) {
      try { keys.turnLaunchGuard?.(login.launch, app, c, false); }
      catch (e) { if (e instanceof KeyError && e.code === 'login_required') continue; throw e; }
    }
    const { rules, cap, check } = inspect(c, app);
    result.set(pair, { who: { agentId, rules, cap }, permits: (action, resource) => check(action, resource).allowed });
  }
  return [...result.values()];
}
