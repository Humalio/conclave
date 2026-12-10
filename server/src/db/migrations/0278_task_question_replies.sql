ALTER TABLE task_questions ADD COLUMN reply_to TEXT REFERENCES task_questions(id) ON DELETE SET NULL;
