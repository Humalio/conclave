-- A setup request may name a curator (docs/roles.md#a-curator): an onboarding slot's team role takes curator too.
-- migrate: foreign_keys off
CREATE TABLE onboarding_slots_new (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES onboarding_requests(id),
  slot TEXT NOT NULL,                 -- <role> or <role>_<n>, the key the approval names
  agent_id TEXT NOT NULL REFERENCES agents(id),
  role TEXT NOT NULL,                 -- the request's role name (playbook role)
  team_role TEXT NOT NULL CHECK (team_role IN ('coordinator','worker','reviewer','stakeholder','curator')),
  label TEXT NOT NULL,
  session_var TEXT NOT NULL,
  folder TEXT NOT NULL,
  bound INTEGER NOT NULL DEFAULT 1,
  template_id TEXT REFERENCES permission_policies(id),
  ceiling TEXT NOT NULL,              -- snapshot of the ceiling rules applied at pickup
  credential_id TEXT REFERENCES credentials(id),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','issued','confirmed','closed')),
  created_at INTEGER NOT NULL,
  staged_key_id TEXT,
  staged_verifier TEXT,
  UNIQUE (request_id, slot)
);
INSERT INTO onboarding_slots_new SELECT id,request_id,slot,agent_id,role,team_role,label,session_var,folder,bound,template_id,ceiling,credential_id,status,created_at,staged_key_id,staged_verifier FROM onboarding_slots;
DROP TABLE onboarding_slots;
ALTER TABLE onboarding_slots_new RENAME TO onboarding_slots;
CREATE INDEX onboarding_slots_request ON onboarding_slots(request_id);
