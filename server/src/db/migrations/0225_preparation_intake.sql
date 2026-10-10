-- Existing installations may already have applied the preparation migration.
ALTER TABLE projects DROP COLUMN legacy_task_intake;
UPDATE tasks SET found_from=NULL WHERE prep_migrated=1 AND found_from='team' AND found_ref IS NULL;
