-- Agents onboarded before this release were labelled "<team> <role key>" (for example "Leadership head_of_operations"). The label is now the
-- role's name in words. This renames only a label that still has that generated form (the team name, a space, a role key with an underscore,
-- and the number onboarding added for a second agent of a role): a label someone edited by hand is left alone. Labels only: ids, keys,
-- pairing, session variables, folders and history do not change.
-- The team name is compared without regard to case (a team may be written LEADERSHIP while its labels read Leadership).
-- Leadership's roles get the names the operator chose; any other such label becomes the key in words (underscores to spaces, first letter capital).
CREATE TEMP TABLE _role_label AS
  SELECT a.id AS id, a.role AS role, t.name AS team, substr(a.label, length(t.name || ' ' || a.role) + 1) AS suffix
  FROM agents a JOIN team_members m ON m.agent_id = a.id JOIN teams t ON t.id = m.team_id
  WHERE a.role IS NOT NULL AND instr(a.role, '_') > 0 AND (lower(a.label) = lower(t.name || ' ' || a.role) OR lower(a.label) GLOB lower(t.name || ' ' || a.role) || ' [0-9]*');
UPDATE agents SET label = (
  SELECT CASE
    WHEN lower(r.team) = 'leadership' AND r.role = 'head_of_operations' THEN 'Head of Operations'
    WHEN lower(r.team) = 'leadership' AND r.role IN ('head_of_quality_assurance', 'head_of_qa') THEN 'Head of QA'
    WHEN lower(r.team) = 'leadership' AND r.role LIKE '%engineer%' THEN 'Principal Engineer'
    ELSE upper(substr(replace(r.role, '_', ' '), 1, 1)) || substr(replace(r.role, '_', ' '), 2)
  END || r.suffix FROM _role_label r WHERE r.id = agents.id LIMIT 1)
WHERE id IN (SELECT id FROM _role_label);
DROP TABLE _role_label;
