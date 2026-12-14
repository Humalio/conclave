-- A private checkpoint lives as long as one of its owner's attachments for that project and branch. When the last one goes
-- (detached, or removed with its person, PC, project or repository access), the checkpoint goes too, and stops counting toward
-- the project's storage limit. Shared history (owner '') is never removed here.
CREATE TRIGGER repository_checkpoint_lifetime AFTER DELETE ON repository_attachments
WHEN NOT EXISTS (SELECT 1 FROM repository_attachments WHERE project_id=OLD.project_id AND branch=OLD.branch AND owner=OLD.owner)
BEGIN
  DELETE FROM repository_bundles WHERE project_id=OLD.project_id AND branch=OLD.branch AND owner=OLD.owner AND owner<>'';
END;
-- Checkpoints left before this rule by an attachment or a person already gone.
DELETE FROM repository_bundles WHERE owner<>'' AND NOT EXISTS (SELECT 1 FROM repository_attachments a
  WHERE a.project_id=repository_bundles.project_id AND a.branch=repository_bundles.branch AND a.owner=repository_bundles.owner);
