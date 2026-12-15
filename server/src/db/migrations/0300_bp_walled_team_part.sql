-- Walled parts (ADR-016): a decision, risk, issue or reference an agent of a walled team wrote without naming a team was
-- left at the project level, outside that team's part, so the team could no longer edit it ("Walled part ... Nothing was
-- proposed"). Forward only: such an item goes to the part of the team its creator was in, when that was exactly one team
-- of the project and that team is walled now. Items of teams that are not walled keep the project level.
UPDATE bp_items SET team_id = (
    SELECT DISTINCT m.team_id FROM team_members m JOIN teams t ON t.id = m.team_id
    WHERE m.agent_id = bp_items.created_by_id AND t.project_id = bp_items.project_id)
  WHERE kind IN ('decision', 'risk', 'issue', 'reference') AND team_id IS NULL AND parent_key IS NULL AND created_by_kind = 'agent'
    AND (SELECT COUNT(DISTINCT m.team_id) FROM team_members m JOIN teams t ON t.id = m.team_id
         WHERE m.agent_id = bp_items.created_by_id AND t.project_id = bp_items.project_id) = 1
    AND EXISTS (SELECT 1 FROM team_members m JOIN teams t ON t.id = m.team_id JOIN projects p ON p.id = t.project_id, json_each(p.walls) w
         WHERE m.agent_id = bp_items.created_by_id AND t.project_id = bp_items.project_id AND w.value = m.team_id);
