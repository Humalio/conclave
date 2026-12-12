import { z } from 'zod';
import { tx, type Db } from '../db/db.js';
import { Audit } from '../audit/audit.js';
import { KeyError } from '../keys/keys.js';

export const CHALLENGE_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'mistral',
  'openrouter',
  'gateway',
  'local',
] as const;
const routeId = z.string().min(1).max(100);
const routeSchema = z
  .object({
    credential_id: routeId,
    app_credential_id: routeId,
    machine_id: routeId,
    client: routeId,
    model: z.string().min(1).max(240),
  })
  .strict();
type Route = z.infer<typeof routeSchema>;
type Binding = Route & { provider: string; effort: string | null; confirmed_by: string; confirmed_at: number };
export const providerUpdate = z
  .object({
    route: routeSchema.nullable(),
    provider: z.enum(CHALLENGE_PROVIDERS).nullable(),
    effort: z.string().trim().min(1).max(32).nullable().optional(),
  })
  .strict();

function currentRoute(db: Db, agentId: string): Route | null {
  // A connector app key can host several different clients. Its label and a model's spelling are never vendor evidence.
  const now = Date.now();
  const routes = db
    .prepare(
      `SELECT DISTINCT sk.id credential_id, ak.id app_credential_id, pc.id machine_id,
      COALESCE(a.client, 'Setup default · ' || COALESCE((SELECT json_extract(j.value,'$.client') FROM json_each(r.approved_body,'$.roles') j
        WHERE json_extract(j.value,'$.name')=s.role LIMIT 1), json_extract(r.approved_body,'$.client'), 'claude')) client,
      COALESCE(a.model_choice,CASE WHEN COALESCE(a.model_label,'')='' THEN 'PC default' ELSE 'PC default · ' || a.model_label END) model
    FROM agents a JOIN onboarding_slots s ON s.agent_id=a.id AND s.status='confirmed'
    JOIN credentials sk ON sk.id=s.credential_id AND sk.agent_id=a.id AND sk.kind='session_key' AND sk.status='active'
    JOIN onboarding_requests r ON r.id=s.request_id AND r.machine_id=sk.bound_machine_id AND r.state='collected'
    JOIN machines pc ON pc.id=r.machine_id AND pc.status='active'
    JOIN connector_reports cr ON cr.machine_id=pc.id
    JOIN credentials ak ON ak.id=cr.app_credential_id AND ak.machine_id=pc.id AND ak.kind='app_key' AND ak.status='active'
    WHERE a.id=? AND a.archived_at IS NULL
      AND (sk.expires_at IS NULL OR sk.expires_at>?) AND (ak.expires_at IS NULL OR ak.expires_at>?) LIMIT 2`,
    )
    .all(agentId, now, now) as Route[];
  return routes.length === 1 ? routes[0]! : null;
}
function sameRoute(a: Route | null, b: Route | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.credential_id === b.credential_id &&
    a.app_credential_id === b.app_credential_id &&
    a.machine_id === b.machine_id &&
    a.client === b.client &&
    a.model === b.model
  );
}
export function providerSetup(db: Db, agentId: string) {
  const agent = db.prepare('SELECT client,model_choice FROM agents WHERE id=?').get(agentId) as
    | { client: string | null; model_choice: string | null }
    | undefined;
  if (!agent) throw new KeyError('not_found', 'Seat not found.');
  const route = currentRoute(db, agentId);
  const old = db.prepare('SELECT * FROM challenge_provider_bindings WHERE agent_id=?').get(agentId) as
    | Binding
    | undefined;
  const valid = !!route && !!old && sameRoute(route, old);
  const binding = valid
    ? { provider: old.provider, effort: old.effort, confirmed_by: old.confirmed_by, confirmed_at: old.confirmed_at }
    : null;
  return {
    agent_id: agentId,
    route,
    binding,
    status: valid ? 'confirmed' : old ? 'changed' : 'unconfirmed',
    providers: CHALLENGE_PROVIDERS,
    client: route?.client ?? agent.client,
    model: route?.model ?? agent.model_choice,
  };
}
export function setChallengeProvider(db: Db, agentId: string, change: z.infer<typeof providerUpdate>, adminId: string) {
  return tx(db, () => {
    const current = providerSetup(db, agentId);
    if (!sameRoute(current.route, change.route))
      throw new KeyError('conflict', 'The seat route changed. Review it again before confirming.');
    if (change.provider === null) db.prepare('DELETE FROM challenge_provider_bindings WHERE agent_id=?').run(agentId);
    else {
      const r = current.route;
      if (!r)
        throw new KeyError('invalid_state', 'Confirm a single connector-bound seat with a live app credential first.');
      db.prepare(
        `INSERT INTO challenge_provider_bindings(agent_id,credential_id,app_credential_id,machine_id,client,model,provider,effort,confirmed_by,confirmed_at) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(agent_id) DO UPDATE SET credential_id=excluded.credential_id,app_credential_id=excluded.app_credential_id,machine_id=excluded.machine_id,client=excluded.client,
        model=excluded.model,provider=excluded.provider,effort=excluded.effort,confirmed_by=excluded.confirmed_by,confirmed_at=excluded.confirmed_at`,
      ).run(
        agentId,
        r.credential_id,
        r.app_credential_id,
        r.machine_id,
        r.client,
        r.model,
        change.provider,
        change.effort ?? null,
        adminId,
        Date.now(),
      );
    }
    new Audit(db).event(
      { kind: 'admin', id: adminId },
      'challenge.provider',
      { kind: 'agent', id: agentId },
      { provider: change.provider, machine: current.route?.machine_id },
    );
    return providerSetup(db, agentId);
  });
}
export function challengeIdentity(db: Db, agentId: string, credentialId?: string) {
  const s = providerSetup(db, agentId);
  const binding = credentialId && s.route?.credential_id !== credentialId ? null : s.binding;
  return { provider: binding?.provider ?? null, effort: binding?.effort ?? null, client: s.client, model: s.model };
}
export function matchChallengeSession(db: Db, agentId: string, credentialId: string, appCredentialId: string) {
  const { binding, route } = providerSetup(db, agentId);
  return !!binding && route?.credential_id === credentialId && route.app_credential_id === appCredentialId;
}
