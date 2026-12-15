-- ADR-035: a revision applied for a collaborator by their own agent without asking names that agent (null for every other
-- revision). The item's history says so, and the admin's Undo is offered on it while it is the item's latest revision.
ALTER TABLE bp_revisions ADD COLUMN auto_agent TEXT;
