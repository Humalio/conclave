import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const script = fileURLToPath(new URL('./moved-columns-compare.mjs', import.meta.url));

// The moved columns' tables, reduced to their keys and the columns 0234 and 0238 move.
const BEFORE = `
CREATE TABLE admin_users (id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'admin', external INTEGER NOT NULL DEFAULT 0, org TEXT, expires_at INTEGER);
CREATE TABLE agents (id TEXT PRIMARY KEY, owner_user_id TEXT);
CREATE TABLE checkouts (id TEXT PRIMARY KEY, delegate_user_id TEXT);
CREATE TABLE projects (id TEXT PRIMARY KEY, member_board INTEGER NOT NULL DEFAULT 0);
CREATE TABLE audit_events (id INTEGER PRIMARY KEY, actor_role TEXT, action TEXT, target_id TEXT, details TEXT);
CREATE TABLE vault_folder_flags (path TEXT PRIMARY KEY, owner_user_id TEXT);
CREATE TABLE vault_readers (id TEXT PRIMARY KEY, owner_user_id TEXT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, idea_id TEXT, origin_owner_id TEXT);
INSERT INTO admin_users VALUES ('usr_a','admin',0,NULL,NULL), ('usr_m','member',1,'Orchard Lab',99), ('usr_x','member',0,NULL,NULL);
INSERT INTO agents VALUES ('agt_1','usr_m'), ('agt_2','usr_m'), ('agt_3',NULL);
INSERT INTO checkouts VALUES ('chk_1','usr_m');
INSERT INTO projects VALUES ('prj_1',1), ('prj_2',0);
INSERT INTO audit_events(id,actor_role) VALUES (1,'member'), (2,'admin');
INSERT INTO vault_folder_flags VALUES ('/Orchard/','usr_m');
INSERT INTO vault_readers VALUES ('rdr_1','usr_m');
INSERT INTO tasks VALUES ('tsk_1','idea_1','usr_m'), ('tsk_2',NULL,'usr_x');`;

const AFTER = `
CREATE TABLE admin_users (id TEXT PRIMARY KEY);
CREATE TABLE agents (id TEXT PRIMARY KEY);
CREATE TABLE checkouts (id TEXT PRIMARY KEY);
CREATE TABLE projects (id TEXT PRIMARY KEY);
CREATE TABLE audit_events (id INTEGER PRIMARY KEY, action TEXT, target_id TEXT, details TEXT);
CREATE TABLE vault_folder_flags (path TEXT PRIMARY KEY);
CREATE TABLE vault_readers (id TEXT PRIMARY KEY);
CREATE TABLE tasks (id TEXT PRIMARY KEY);
CREATE TABLE module_parking (module TEXT, table_name TEXT, row_key TEXT, column_name TEXT, value, PRIMARY KEY (table_name, row_key, column_name));
CREATE TABLE user_accounts (user_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'admin', external INTEGER NOT NULL DEFAULT 0, org TEXT, expires_at INTEGER);
CREATE TABLE user_agent_owners (agent_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE user_checkout_delegates (checkout_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE user_shared_boards (project_id TEXT PRIMARY KEY);
CREATE TABLE user_member_events (event_id INTEGER PRIMARY KEY);
CREATE TABLE user_folder_owners (path TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE user_reader_owners (reader_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
CREATE TABLE user_task_origins (task_id TEXT PRIMARY KEY, user_id TEXT NOT NULL);
INSERT INTO admin_users VALUES ('usr_a'), ('usr_m');
INSERT INTO agents VALUES ('agt_1'), ('agt_3');
INSERT INTO checkouts VALUES ('chk_1');
INSERT INTO projects VALUES ('prj_1'), ('prj_2');
INSERT INTO audit_events(id) VALUES (1), (2);
INSERT INTO vault_folder_flags VALUES ('/Orchard/');
INSERT INTO vault_readers VALUES ('rdr_1');
INSERT INTO tasks VALUES ('tsk_1'), ('tsk_2');
INSERT INTO user_accounts VALUES ('usr_a','admin',0,NULL,NULL), ('usr_m','member',1,'Orchard Lab',99);
INSERT INTO user_agent_owners VALUES ('agt_1','usr_m');
INSERT INTO user_checkout_delegates VALUES ('chk_1','usr_m');
INSERT INTO user_shared_boards VALUES ('prj_1');
INSERT INTO user_member_events VALUES (1);
INSERT INTO user_folder_owners VALUES ('/Orchard/','usr_m');
INSERT INTO user_reader_owners VALUES ('rdr_1','usr_m');
INSERT INTO user_task_origins VALUES ('tsk_1','usr_m');
INSERT INTO module_parking VALUES ('ideas','tasks','tsk_1','idea_id','idea_1');
INSERT INTO audit_events(action,target_id,details) VALUES ('module.parked_dropped','users','{"rows":3}');`;

function run(afterExtra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'moved-columns-'));
  try {
    const make = (name, sql) => { const db = new DatabaseSync(join(dir, name)); db.exec(sql); db.close(); return join(dir, name); };
    const before = make('before.db', BEFORE);
    const after = make('after.db', AFTER + afterExtra);
    return spawnSync(process.execPath, [script, before, after], { encoding: 'utf8' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const line = (out, column) => out.split('\n').find((l) => l.startsWith(column + ' |'));

test('sorts every moved value into adopted, parked or gone, and prints no value', () => {
  // The Ideas module is not loaded in this after database, so its task link stays parked.
  const r = run().stdout;
  assert.equal(line(r, 'admin_users.role'), 'admin_users.role | 2 | 1 | 0 | 1 | 0 | 0 | 0');
  assert.equal(line(r, 'admin_users.org'), 'admin_users.org | 1 | 1 | 0 | 0 | 0 | 0 | 0');
  assert.equal(line(r, 'agents.owner_user_id'), 'agents.owner_user_id | 2 | 1 | 0 | 1 | 0 | 0 | 0');
  assert.equal(line(r, 'projects.member_board'), 'projects.member_board | 1 | 1 | 0 | 0 | 0 | 0 | 0');
  assert.equal(line(r, 'audit_events.actor_role'), 'audit_events.actor_role | 1 | 1 | 0 | 0 | 0 | 0 | 0');
  assert.equal(line(r, 'vault_readers.owner_user_id'), 'vault_readers.owner_user_id | 1 | 1 | 0 | 0 | 0 | 0 | 0');
  // A task's owner whose account is gone after (usr_x) was dropped on purpose.
  assert.equal(line(r, 'tasks.origin_owner_id'), 'tasks.origin_owner_id | 2 | 1 | 0 | 1 | 0 | 0 | 0');
  assert.match(r, /module\.parked_dropped \| users \| 3 rows/);
  assert.match(r, /^OK: /m);
  assert.doesNotMatch(r, /Orchard Lab|usr_m|agt_1|idea_1/);
});

test('counts a parked value, and fails on a changed or missing one', () => {
  const ok = run();
  assert.equal(ok.status, 0);
  assert.equal(line(ok.stdout, 'tasks.idea_id'), 'tasks.idea_id | 1 | 0 | 1 | 0 | 0 | 0 | 0');
  assert.match(ok.stdout, /still parked \| ideas \| 1/);
  const changed = run("UPDATE user_accounts SET org='Other' WHERE user_id='usr_m'; DELETE FROM user_reader_owners;");
  assert.equal(changed.status, 1);
  assert.equal(line(changed.stdout, 'admin_users.org'), 'admin_users.org | 1 | 0 | 0 | 0 | 1 | 0 | 0');
  assert.equal(line(changed.stdout, 'vault_readers.owner_user_id'), 'vault_readers.owner_user_id | 1 | 0 | 0 | 0 | 0 | 1 | 0');
  assert.match(changed.stdout, /FAULTS in \d+ column/);
});
