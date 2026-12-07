-- A route remains stale after a team binding moves away and back.
CREATE TABLE task_wake_route_epochs (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  PRIMARY KEY (team_id, agent_id)
);

CREATE TRIGGER task_wake_route_credential_changed
AFTER UPDATE OF bound_machine_id, status, succession, expires_at, agent_id, kind ON credentials
WHEN OLD.bound_machine_id IS NOT NEW.bound_machine_id OR OLD.status IS NOT NEW.status
  OR OLD.succession IS NOT NEW.succession OR OLD.expires_at IS NOT NEW.expires_at
  OR OLD.agent_id IS NOT NEW.agent_id OR OLD.kind IS NOT NEW.kind
BEGIN
  INSERT INTO task_wake_route_epochs (team_id, agent_id, epoch)
    SELECT DISTINCT m.team_id, m.agent_id, 1 FROM team_members m WHERE m.credential_id=NEW.id AND m.removed_at IS NULL
      -- A first pairing has no earlier route to retire. Existing receipts also protect upgrades after an old unpair.
      AND (OLD.bound_machine_id IS NOT NULL OR NEW.bound_machine_id IS NULL OR OLD.status IS NOT NEW.status
        OR OLD.succession IS NOT NEW.succession OR OLD.expires_at IS NOT NEW.expires_at
        OR OLD.agent_id IS NOT NEW.agent_id OR OLD.kind IS NOT NEW.kind
        OR EXISTS (SELECT 1 FROM task_wake_route_epochs e WHERE e.team_id=m.team_id AND e.agent_id=m.agent_id)
        OR EXISTS (SELECT 1 FROM pc_actions p, json_each(p.payload,'$.items') i JOIN tasks t ON t.id=json_extract(i.value,'$.task')
          WHERE p.kind='deliver' AND p.agent_id=m.agent_id AND t.team_id=m.team_id))
    ON CONFLICT (team_id, agent_id) DO UPDATE SET epoch=epoch+1;
END;

CREATE TRIGGER task_wake_route_membership_changed
AFTER UPDATE OF team_id, agent_id, credential_id, removed_at ON team_members
WHEN (OLD.removed_at IS NULL OR NEW.removed_at IS NULL)
  AND (OLD.team_id IS NOT NEW.team_id OR OLD.agent_id IS NOT NEW.agent_id
    OR OLD.credential_id IS NOT NEW.credential_id OR OLD.removed_at IS NOT NEW.removed_at)
BEGIN
  INSERT INTO task_wake_route_epochs (team_id, agent_id, epoch)
    SELECT team_id, agent_id, 1 FROM (
      SELECT OLD.team_id AS team_id, OLD.agent_id AS agent_id WHERE OLD.removed_at IS NULL
      UNION SELECT NEW.team_id, NEW.agent_id WHERE NEW.removed_at IS NULL
    ) WHERE true
    ON CONFLICT (team_id, agent_id) DO UPDATE SET epoch=epoch+1;
END;

CREATE TRIGGER task_wake_route_membership_removed
AFTER DELETE ON team_members WHEN OLD.removed_at IS NULL
  AND EXISTS (SELECT 1 FROM teams WHERE id=OLD.team_id)
  AND EXISTS (SELECT 1 FROM agents WHERE id=OLD.agent_id)
BEGIN
  INSERT INTO task_wake_route_epochs (team_id, agent_id, epoch) VALUES (OLD.team_id, OLD.agent_id, 1)
    ON CONFLICT (team_id, agent_id) DO UPDATE SET epoch=epoch+1;
END;
