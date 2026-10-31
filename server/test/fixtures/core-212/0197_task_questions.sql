-- Questions about a task (docs/task-questions.md): the operator asks the assignee, reviewer or creator of a task a question, the agent answers on the task.
-- An operator row says who it went to (to_agent_id), why nobody was woken, and when the PC took the wake or why not; an agent row is the answer.
CREATE TABLE task_questions (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  to_agent_id     TEXT NOT NULL,
  author_kind     TEXT NOT NULL CHECK (author_kind IN ('operator','agent')),
  author_id       TEXT,
  body            TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  wake_why        TEXT,
  delivered_at    INTEGER,
  delivery_reason TEXT
);
CREATE INDEX idx_task_questions_task ON task_questions(task_id, created_at);
-- When each agent last read a task's questions (task_question_read): the Seen step.
CREATE TABLE task_question_seen (
  task_id  TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (task_id, agent_id)
);
