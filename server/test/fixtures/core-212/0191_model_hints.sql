-- What the hub knows about models an agent may run on, as data the operator can update (the Model sheet marks them).
-- level: works (drives the task tools), small (too small to drive them reliably), unserved (the gateway lists it but its endpoint answers 400).
CREATE TABLE model_hints (
  name TEXT PRIMARY KEY,
  level TEXT NOT NULL CHECK (level IN ('works','small','unserved')),
  note TEXT,
  updated_at INTEGER NOT NULL
);
INSERT INTO model_hints(name, level, note, updated_at) VALUES
  ('vm003/qwen3.8-27b-nothink', 'works', 'The smallest model that drove the task tools in the demo test', 0),
  ('vm003/qwen3.5:4b', 'small', 'Answered in prose and never called the task tools', 0),
  ('vm003/qwen3.5:9b', 'unserved', 'Listed by the gateway, but its endpoint answers 400', 0),
  ('vm003/llama3.1:8b', 'unserved', 'Listed by the gateway, but its endpoint answers 400', 0),
  ('vm003/gemma4:12b', 'unserved', 'Listed by the gateway, but its endpoint answers 400', 0),
  ('vm003/gpt-oss:20b', 'unserved', 'Listed by the gateway, but its endpoint answers 400', 0),
  ('vm003/mistral-small3.2:24b', 'unserved', 'Listed by the gateway, but its endpoint answers 400', 0);
