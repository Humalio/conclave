import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate, migrationChecksum, validateCoreMigrations, RELEASE_2_0 } from '../src/db/db.js';
import { checkParkedData, ModuleDataError } from '../src/modules/moduleData.js';
import { buildApp } from '../src/app.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { ModuleRegistry } from '../src/modules/registry.js';
import { testConfig } from './hub.js';

const shipped = fileURLToPath(new URL('../src/db/migrations/', import.meta.url));
const baseline = '0230_core_baseline.sql';

describe('the packaged core baseline', () => {
  it('recovers the latest Undo intent for requests dismissed before the receipt column existed', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE requests (id TEXT PRIMARY KEY, dismissed_at INTEGER);
        CREATE TABLE audit_events (id INTEGER PRIMARY KEY, target_kind TEXT, target_id TEXT, action TEXT, details TEXT);
        INSERT INTO requests VALUES ('opened', 1), ('already-done', 2), ('audit-expired', 3), ('visible', NULL);
        INSERT INTO audit_events VALUES
          (1, 'request', 'opened', 'request.dismiss', '{"closed":false}'),
          (2, 'request', 'opened', 'request.dismiss', '{"closed":true}'),
          (3, 'request', 'already-done', 'request.dismiss', '{"closed":false}'),
          (4, 'request', 'visible', 'request.dismiss', '{"closed":true}');
      `);
      db.exec(readFileSync(join(shipped, '0249_request_dismiss_receipts.sql'), 'utf8'));
      expect(db.prepare('SELECT id, dismissed_closed FROM requests ORDER BY id').all()).toEqual([
        { id: 'already-done', dismissed_closed: 0 }, { id: 'audit-expired', dismissed_closed: 0 },
        { id: 'opened', dismissed_closed: 1 }, { id: 'visible', dismissed_closed: 0 },
      ]);
    } finally { db.close(); }
  });

  it('backfills an original brief only from a linked request in the same team', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE requests (id TEXT PRIMARY KEY, team_id TEXT, text TEXT);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, team_id TEXT, request_id TEXT, description TEXT);
        INSERT INTO requests VALUES ('req_fixture', 'team_a', 'Exact field: at');
        INSERT INTO tasks VALUES ('linked', 'team_a', 'req_fixture', 'Editable notes'),
          ('other-team', 'team_b', 'req_fixture', 'Other task'), ('unlinked', 'team_a', NULL, 'Unlinked task');`);
      db.exec(readFileSync(join(shipped, '0250_task_operator_brief.sql'), 'utf8'));
      expect(db.prepare('SELECT operator_brief FROM tasks ORDER BY id').all()).toEqual([
        { operator_brief: 'Exact field: at' }, { operator_brief: null }, { operator_brief: null },
      ]);
      db.prepare("UPDATE tasks SET description='New notes' WHERE id='linked'").run();
      expect(() => db.prepare("UPDATE tasks SET operator_brief=NULL WHERE id='linked'").run()).toThrow(/immutable/);
    } finally { db.close(); }
  });

  it('initializes a fresh database and preserves its ledger and data on the next start', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      const ledger = db.prepare('SELECT * FROM schema_migrations').all();
      expect(ledger).toEqual([
        expect.objectContaining({ module: '', version: 230, name: baseline }),
        expect.objectContaining({ module: '', version: 231, name: '0231_knowledge_section_progress.sql' }),
        expect.objectContaining({ module: '', version: 232, name: '0232_blueprint_contrary_evidence.sql' }),
        expect.objectContaining({ module: '', version: 233, name: '0233_connector_hub_releases.sql' }),
        expect.objectContaining({ module: '', version: 234, name: '0234_account_columns_parked.sql' }),
        expect.objectContaining({ module: '', version: 235, name: '0235_hardware_opt_in_parked.sql' }),
        expect.objectContaining({ module: '', version: 236, name: '0236_module_work_items.sql' }),
        expect.objectContaining({ module: '', version: 237, name: '0237_machine_folder_agent.sql' }),
        expect.objectContaining({ module: '', version: 238, name: '0238_task_origin_owner_parked.sql' }),
        expect.objectContaining({ module: '', version: 239, name: '0239_requests.sql' }),
        expect.objectContaining({ module: '', version: 240, name: '0240_machine_work.sql' }),
        expect.objectContaining({ module: '', version: 241, name: '0241_assistant_conversations.sql' }),
        expect.objectContaining({ module: '', version: 242, name: '0242_request_dismissed.sql' }),
        expect.objectContaining({ module: '', version: 243, name: '0243_directive_overrides.sql' }),
        expect.objectContaining({ module: '', version: 244, name: '0244_coordinator_stale_questions.sql' }),
        expect.objectContaining({ module: '', version: 245, name: '0245_request_submission_receipts.sql' }),
        expect.objectContaining({ module: '', version: 246, name: '0246_task_required_artifacts.sql' }),
        expect.objectContaining({ module: '', version: 247, name: '0247_task_creation_receipts.sql' }),
        expect.objectContaining({ module: '', version: 248, name: '0248_retired_wake_attempts.sql' }),
        expect.objectContaining({ module: '', version: 249, name: '0249_request_dismiss_receipts.sql' }),
        expect.objectContaining({ module: '', version: 250, name: '0250_task_operator_brief.sql' }),
        expect.objectContaining({ module: '', version: 251, name: '0251_wake_budget.sql' }),
        expect.objectContaining({ module: '', version: 252, name: '0252_answer_only.sql' }),
        expect.objectContaining({ module: '', version: 253, name: '0253_solo_jobs.sql' }),
        expect.objectContaining({ module: '', version: 254, name: '0254_solo_file_jobs.sql' }),
        expect.objectContaining({ module: '', version: 255, name: '0255_solo_folder_access.sql' }),
        expect.objectContaining({ module: '', version: 256, name: '0256_solo_project_review.sql' }),
        expect.objectContaining({ module: '', version: 257, name: '0257_solo_claude_jobs.sql' }),
        expect.objectContaining({ module: '', version: 258, name: '0258_solo_hermes_jobs.sql' }),
        expect.objectContaining({ module: '', version: 259, name: '0259_solo_team_jobs.sql' }),
        expect.objectContaining({ module: '', version: 260, name: '0260_solo_apply_project.sql' }),
        expect.objectContaining({ module: '', version: 261, name: '0261_solo_ssh_access.sql' }),
        expect.objectContaining({ module: '', version: 262, name: '0262_solo_job_recovery.sql' }),
        expect.objectContaining({ module: '', version: 263, name: '0263_solo_prior_folder.sql' }),
        expect.objectContaining({ module: '', version: 264, name: '0264_solo_start_receipts.sql' }),
        expect.objectContaining({ module: '', version: 265, name: '0265_wake_runs_by_pc.sql' }),
        expect.objectContaining({ module: '', version: 266, name: '0266_assistant_submission_receipts.sql' }),
        expect.objectContaining({ module: '', version: 267, name: '0267_task_wake_route_epochs.sql' }),
        expect.objectContaining({ module: '', version: 268, name: '0268_task_wake_token_launches.sql' }),
        expect.objectContaining({ module: '', version: 269, name: '0269_team_change_proposals.sql' }),
        expect.objectContaining({ module: '', version: 270, name: '0270_solo_hermes_model.sql' }),
        expect.objectContaining({ module: '', version: 271, name: '0271_limited_run_access.sql' }),
        expect.objectContaining({ module: '', version: 272, name: '0272_context_history_rollups.sql' }),
        expect.objectContaining({ module: '', version: 273, name: '0273_agent_library.sql' }),
        expect.objectContaining({ module: '', version: 274, name: '0274_library_required_guides.sql' }),
        expect.objectContaining({ module: '', version: 275, name: '0275_task_followups.sql' }),
        expect.objectContaining({ module: '', version: 276, name: '0276_task_architecture.sql' }),
        expect.objectContaining({ module: '', version: 277, name: '0277_completed_board_restore.sql' }),
        expect.objectContaining({ module: '', version: 278, name: '0278_task_question_replies.sql' }),
        expect.objectContaining({ module: '', version: 279, name: '0279_project_budgets.sql' }),
        expect.objectContaining({ module: '', version: 280, name: '0280_budget_managers.sql' }),
        expect.objectContaining({ module: '', version: 281, name: '0281_project_external_ids.sql' }),
        expect.objectContaining({ module: '', version: 282, name: '0282_project_budget_handoffs.sql' }),
        expect.objectContaining({ module: '', version: 283, name: '0283_library_resources.sql' }),
        expect.objectContaining({ module: '', version: 284, name: '0284_library_brief_mode.sql' }),
        expect.objectContaining({ module: '', version: 285, name: '0285_agent_brief_team.sql' }),
        expect.objectContaining({ module: '', version: 286, name: '0286_seat_profile_additions.sql' }),
        expect.objectContaining({ module: '', version: 287, name: '0287_brief_receipt_text.sql' }),
        expect.objectContaining({ module: '', version: 288, name: '0288_team_challenges.sql' }),
        expect.objectContaining({ module: '', version: 289, name: '0289_challenge_turns.sql' }),
        expect.objectContaining({ module: '', version: 290, name: '0290_challenge_questions.sql' }),
        expect.objectContaining({ module: '', version: 291, name: '0291_project_repositories.sql' }),
        expect.objectContaining({ module: '', version: 292, name: '0292_repository_status.sql' }),
        expect.objectContaining({ module: '', version: 293, name: '0293_task_knowledge.sql' }),
        expect.objectContaining({ module: '', version: 294, name: '0294_portable_note_identity.sql' }),
        expect.objectContaining({ module: '', version: 295, name: '0295_challenge_short_recommendation.sql' }),
        expect.objectContaining({ module: '', version: 296, name: '0296_repository_checkpoint_lifetime.sql' }),
        expect.objectContaining({ module: '', version: 297, name: '0297_connector_skill_usage.sql' }),
        expect.objectContaining({ module: '', version: 298, name: '0298_kg_explorer.sql' }),
        expect.objectContaining({ module: '', version: 299, name: '0299_bp_auto_agent.sql' }),
        expect.objectContaining({ module: '', version: 300, name: '0300_bp_walled_team_part.sql' }),
      ]);
      db.exec("INSERT INTO machines(id,name,created_at) VALUES ('test-pc','Test PC',1)");
      migrate(db);
      expect(db.prepare('SELECT * FROM schema_migrations').all()).toEqual(ledger);
      expect(db.prepare('SELECT id FROM machines').all()).toEqual([{ id: 'test-pc' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });

  it('reopens a section recorded as complete after receiving only its prefix', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const sql = readFileSync(join(shipped, baseline), 'utf8');
      db.exec(`CREATE TABLE schema_migrations (
        version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
        module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version)
      );`);
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES (?,?,?,?,?)')
        .run('', 230, baseline, 1, migrationChecksum(sql));
      db.exec(`
        INSERT INTO kg_sections(file_id,anchor,heading,rev,hash,start,"end",tokens_est,indexed_hash)
          VALUES ('file','split','Split','rev','h1',0,26000,6500,'h1'),
                 ('file','whole','Whole','rev','h2',26000,26004,1,'h2');
        INSERT INTO kg_note_state(file_id,coverage) VALUES ('file','current');
        INSERT INTO projects(id,key,name,kind,created_by_kind,created_at,updated_at)
          VALUES ('prj_legacy','LEGACY','Legacy','research','operator',1,1);
        INSERT INTO bp_links(project_id,from_key,to_key,rel,created_by_kind,created_at,pin)
          VALUES ('prj_legacy','F-L1-01','PAP-1/C1','evidence','operator',2,'{"rev":1}');
      `);
      db.prepare("INSERT INTO kg_jobs(id,type,priority,tier,scope_ref,dedupe_key,state,input_json,created_at,updated_at) VALUES ('job','index_note',1,'light','file','index_note:file','done',?,1,1)")
        .run(JSON.stringify({ sections: [{ anchor: 'split', hash: 'h1', truncated: true }] }));
      migrate(db);
      expect(db.prepare("SELECT anchor,indexed_hash,indexed_offset FROM kg_sections ORDER BY anchor").all())
        .toEqual([{ anchor: 'split', indexed_hash: null, indexed_offset: 0 }, { anchor: 'whole', indexed_hash: 'h2', indexed_offset: 0 }]);
      expect(db.prepare("SELECT coverage FROM kg_note_state WHERE file_id='file'").get()).toEqual({ coverage: 'stale' });
      expect(db.prepare("SELECT rel,created_at,pin FROM bp_links WHERE project_id='prj_legacy'").all())
        .toEqual([{ rel: 'evidence', created_at: 2, pin: '{"rev":1}' }]);
    } finally { db.close(); }
  });

  it('refuses a pre-baseline ledger without applying the baseline', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER, name TEXT, checksum TEXT, module TEXT);
        INSERT INTO schema_migrations VALUES (224, 'prior.sql', 'prior', '');
      `);
      expect(() => migrate(db)).toThrow(/predates the supported core schema 230/);
      expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 224 }]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='machines'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('refuses a ledger that claims 225 without the release 2.0.0 schema, changing nothing', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE schema_migrations (version INTEGER, name TEXT, checksum TEXT, module TEXT);
        INSERT INTO schema_migrations VALUES (225, 'prior.sql', 'prior', '');
      `);
      expect(() => migrate(db)).toThrow(/records release 2\.0\.0 \(core schema 225\) but does not match it[\s\S]*Nothing was changed/);
      expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 225 }]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='machines'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('refuses an untracked database without changing it', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec("CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES ('kept')");
      expect(() => migrate(db)).toThrow(/no recorded migrations/);
      expect(db.prepare('SELECT value FROM sample').get()).toEqual({ value: 'kept' });
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it('refuses missing and altered SQL in the packaged migration directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conclave-migrations-'));
    try {
      cpSync(shipped, dir, { recursive: true });
      expect(() => validateCoreMigrations(dir)).not.toThrow();
      rmSync(join(dir, baseline));
      expect(() => validateCoreMigrations(dir)).toThrow(/missing core baseline/);
      writeFileSync(join(dir, baseline), 'SELECT 1;\n');
      expect(() => validateCoreMigrations(dir)).toThrow(/does not match its manifest checksum/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('uses the same checksum with LF and CRLF', () => {
    expect(migrationChecksum('SELECT 1;\r\n')).toBe(migrationChecksum('SELECT 1;\n'));
  });
});

/** 0235 parks the measuring switch for the Hardware module (docs/connector.md, "Measure-only mode") and drops core's column. */
describe('0235: the measuring switch leaves the connector report', () => {
  /** A database as the hub before 0235 left it; `reported` adds three reports (on, off, never set). */
  const before235 = (reported: boolean) => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE schema_migrations (
      version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
      module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version));`);
    for (const f of readdirSync(shipped).filter((f) => /^\d{4}_.+\.sql$/.test(f) && f < '0235').sort()) {
      const sql = readFileSync(join(shipped, f), 'utf8');
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (?,?,?,?)').run(Number(f.slice(0, 4)), f, 1, migrationChecksum(sql));
    }
    if (reported) db.exec(`INSERT INTO machines(id,name,created_at) VALUES ('pc-on','On',1), ('pc-off','Off',1), ('pc-unknown','Unknown',1);
      INSERT INTO connector_reports(machine_id,hardware_opt_in,first_check_in_at,last_check_in_at)
        VALUES ('pc-on',1,1,2), ('pc-off',0,1,2), ('pc-unknown',NULL,1,2);`);
    return db;
  };
  it('on a hub where no PC reported the switch, parks nothing and still drops the column', () => {
    const db = before235(false);
    try {
      migrate(db);
      expect(db.prepare('SELECT COUNT(*) n FROM module_parking').get()).toEqual({ n: 0 });
      expect((db.prepare('PRAGMA table_info(connector_reports)').all() as { name: string }[]).map((c) => c.name)).not.toContain('hardware_opt_in');
    } finally { db.close(); }
  });
  it('parks only the values that were reported, 1 and 0 as integers, and drops the column', () => {
    const db = before235(true);
    try {
      migrate(db);
      expect(db.prepare("SELECT module, table_name, row_key, column_name, value, typeof(value) type FROM module_parking WHERE module='hardware' ORDER BY row_key").all()).toEqual([
        { module: 'hardware', table_name: 'connector_reports', row_key: 'pc-off', column_name: 'hardware_opt_in', value: 0, type: 'integer' },
        { module: 'hardware', table_name: 'connector_reports', row_key: 'pc-on', column_name: 'hardware_opt_in', value: 1, type: 'integer' },
      ]);
      expect((db.prepare('PRAGMA table_info(connector_reports)').all() as { name: string }[]).map((c) => c.name)).not.toContain('hardware_opt_in');
      expect(db.prepare('SELECT machine_id FROM connector_reports ORDER BY machine_id').all()).toEqual([{ machine_id: 'pc-off' }, { machine_id: 'pc-on' }, { machine_id: 'pc-unknown' }]);
      expect(db.prepare("SELECT name FROM schema_migrations WHERE module='' AND version=235").get()).toEqual({ name: '0235_hardware_opt_in_parked.sql' });
    } finally { db.close(); }
  });
});

/**
 * A release 2.0.0 database (core schema 225) upgrades in place (docs/getting-started.md, "Upgrading the hub schema").
 * 0230 creates the same schema as 2.0.0's 0212 to 0225, so a 2.0.0 database is the baseline's schema with 2.0.0's ledger.
 */
describe('a release 2.0.0 database', () => {
  const sql = readFileSync(join(shipped, baseline), 'utf8');
  /** `upgraded`: a hub that came from 1.0.36 (retired rows before the retired 0212); otherwise one created on 2.0.0. */
  function release20(opts: { upgraded?: boolean; moduleLedger?: boolean } = {}): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(sql);
    db.exec(opts.moduleLedger === false
      ? 'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL)'
      : `CREATE TABLE schema_migrations (version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
          module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version))`);
    const add = db.prepare('INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (?,?,?,?)');
    if (opts.upgraded) for (const v of [100, 150, 211]) add.run(v, `${v}_retired.sql`, 1, 'f'.repeat(64));
    for (const [v, sums] of RELEASE_2_0) add.run(v, `0${v}_release_2_0.sql`, 2, v === 212 && opts.upgraded ? sums[1]! : sums[0]!);
    if (opts.moduleLedger !== false) {
      db.exec("CREATE TABLE orchard_notes(id TEXT PRIMARY KEY, machine_id TEXT REFERENCES machines(id))");
      db.prepare('INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES (?,?,?,?,?)').run('orchard', 1, 'orchard/0001_notes.sql', 3, 'a'.repeat(64));
    }
    db.exec("INSERT INTO machines(id,name,created_at) VALUES ('orchard-pc','Orchard PC',1)");
    if (opts.moduleLedger !== false) db.exec("INSERT INTO orchard_notes VALUES ('n1','orchard-pc')");
    return db;
  }
  const ledger = (db: DatabaseSync) => db.prepare('SELECT module, version, name, checksum FROM schema_migrations ORDER BY module, version').all();

  it('records 0230 in place of the 2.0.0 core rows, keeps every row and module, and does nothing on the next start', () => {
    const db = release20({ upgraded: true });
    try {
      migrate(db);
      const after = ledger(db);
      expect(after).toEqual([
        { module: '', version: 230, name: baseline, checksum: migrationChecksum(sql) },
        expect.objectContaining({ module: '', version: 231 }),
        expect.objectContaining({ module: '', version: 232 }),
        expect.objectContaining({ module: '', version: 233 }),
        expect.objectContaining({ module: '', version: 234 }),
        expect.objectContaining({ module: '', version: 235 }),
        expect.objectContaining({ module: '', version: 236 }),
        expect.objectContaining({ module: '', version: 237 }),
        expect.objectContaining({ module: '', version: 238 }),
        expect.objectContaining({ module: '', version: 239 }),
        expect.objectContaining({ module: '', version: 240 }),
        expect.objectContaining({ module: '', version: 241 }),
        expect.objectContaining({ module: '', version: 242 }),
        expect.objectContaining({ module: '', version: 243 }),
        expect.objectContaining({ module: '', version: 244 }),
        expect.objectContaining({ module: '', version: 245 }),
        expect.objectContaining({ module: '', version: 246 }),
        expect.objectContaining({ module: '', version: 247 }),
        expect.objectContaining({ module: '', version: 248 }),
        expect.objectContaining({ module: '', version: 249 }),
        expect.objectContaining({ module: '', version: 250 }),
        expect.objectContaining({ module: '', version: 251 }),
        expect.objectContaining({ module: '', version: 252 }),
        expect.objectContaining({ module: '', version: 253 }),
        expect.objectContaining({ module: '', version: 254 }),
        expect.objectContaining({ module: '', version: 255 }),
        expect.objectContaining({ module: '', version: 256 }),
        expect.objectContaining({ module: '', version: 257 }),
        expect.objectContaining({ module: '', version: 258 }),
        expect.objectContaining({ module: '', version: 259 }),
        expect.objectContaining({ module: '', version: 260 }),
        expect.objectContaining({ module: '', version: 261 }),
        expect.objectContaining({ module: '', version: 262 }),
        expect.objectContaining({ module: '', version: 263 }),
        expect.objectContaining({ module: '', version: 264 }),
        expect.objectContaining({ module: '', version: 265 }),
        expect.objectContaining({ module: '', version: 266 }),
        expect.objectContaining({ module: '', version: 267 }),
        expect.objectContaining({ module: '', version: 268 }),
        expect.objectContaining({ module: '', version: 269 }),
        expect.objectContaining({ module: '', version: 270 }),
        expect.objectContaining({ module: '', version: 271 }),
        expect.objectContaining({ module: '', version: 272 }),
        expect.objectContaining({ module: '', version: 273 }),
        expect.objectContaining({ module: '', version: 274 }),
        expect.objectContaining({ module: '', version: 275 }),
        expect.objectContaining({ module: '', version: 276 }),
        expect.objectContaining({ module: '', version: 277 }),
        expect.objectContaining({ module: '', version: 278 }),
        expect.objectContaining({ module: '', version: 279 }),
        expect.objectContaining({ module: '', version: 280 }),
        expect.objectContaining({ module: '', version: 281 }),
        expect.objectContaining({ module: '', version: 282 }),
        expect.objectContaining({ module: '', version: 283 }),
        expect.objectContaining({ module: '', version: 284 }),
        expect.objectContaining({ module: '', version: 285 }),
        expect.objectContaining({ module: '', version: 286 }),
        expect.objectContaining({ module: '', version: 287 }),
        expect.objectContaining({ module: '', version: 288 }),
        expect.objectContaining({ module: '', version: 289 }),
        expect.objectContaining({ module: '', version: 290 }),
        expect.objectContaining({ module: '', version: 291 }),
        expect.objectContaining({ module: '', version: 292 }),
        expect.objectContaining({ module: '', version: 293 }),
        expect.objectContaining({ module: '', version: 294 }),
        expect.objectContaining({ module: '', version: 295 }),
        expect.objectContaining({ module: '', version: 296 }),
        expect.objectContaining({ module: '', version: 297 }),
        expect.objectContaining({ module: '', version: 298 }),
        expect.objectContaining({ module: '', version: 299 }),
        expect.objectContaining({ module: '', version: 300 }),
        { module: 'orchard', version: 1, name: 'orchard/0001_notes.sql', checksum: 'a'.repeat(64) },
      ]);
      expect(db.prepare('SELECT id FROM machines').all()).toEqual([{ id: 'orchard-pc' }]);
      expect(db.prepare('SELECT * FROM orchard_notes').all()).toEqual([{ id: 'n1', machine_id: 'orchard-pc' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      migrate(db);
      expect(ledger(db)).toEqual(after);
    } finally { db.close(); }
  });

  it('rebuilds tasks that came through the 1.0 chain with two columns in another order, keeping rows, rowids and indexes', () => {
    const db = release20({ upgraded: true });
    try {
      const schema = (d: DatabaseSync) => d.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name='tasks' ORDER BY type, name").all();
      // What the shipped chain gives a new hub: 0234 later drops tasks.idea_id and its index, 0238 tasks.origin_owner_id.
      const fresh = new DatabaseSync(':memory:');
      migrate(fresh);
      const want = schema(fresh);
      fresh.close();
      const sqlOf = (db.prepare("SELECT sql FROM sqlite_master WHERE name='tasks'").get() as { sql: string }).sql;
      const dependents = (db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='tasks' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as { sql: string }[]).map((r) => r.sql);
      const older = sqlOf.replace('postponed_at INTEGER, origin_owner_id TEXT REFERENCES admin_users(id)', 'origin_owner_id TEXT REFERENCES admin_users(id), postponed_at INTEGER');
      expect(older).not.toBe(sqlOf);
      db.exec('PRAGMA foreign_keys=OFF; DROP TABLE tasks;');
      db.exec(older);
      for (const s of dependents) db.exec(s);
      db.exec('PRAGMA foreign_keys=ON');
      db.exec(`INSERT INTO teams(id,name,goal,created_at,updated_at) VALUES ('team_orchard','Orchard','Keep the trees',1,1);
        INSERT INTO tasks(id,team_id,title,postponed_at,created_at,updated_at) VALUES ('task_orchard','team_orchard','Prune the orchard',7,1,1);
        INSERT INTO tasks(id,team_id,title,created_at,updated_at) VALUES ('task_orchard_gap','team_orchard','Water the trees',2,2);
        INSERT INTO tasks(id,team_id,title,fixes_task_id,created_at,updated_at) VALUES ('task_orchard_fix','team_orchard','Fix the pruning','task_orchard',3,3);
        DELETE FROM tasks WHERE id='task_orchard_gap';
        INSERT INTO tasks(id,team_id,title,status,created_at,updated_at) VALUES ('task_orchard_backlog','team_orchard','Plant a row',  'backlog',4,4);
        UPDATE tasks SET prep_stage=NULL, prep_rank=NULL, prep_stage_at=NULL WHERE id='task_orchard_backlog';`);
      // Whole rows, read by column name since the order changes. A backlog task with no preparation stage is a normal
      // state; the baseline's insert trigger would give it one if it fired while the rows are copied back.
      const all = () => db.prepare('SELECT rowid AS adopt_rowid, * FROM tasks ORDER BY id').all() as Record<string, unknown>[];
      const rows = all();
      expect(rows.find((r) => r.id === 'task_orchard_backlog')).toMatchObject({ status: 'backlog', prep_stage: null, prep_rank: null, prep_stage_at: null });
      migrate(db);
      expect(schema(db)).toEqual(want);
      expect(all()).toEqual(rows.map(({ idea_id: _, origin_owner_id: __, ...r }) => ({ ...r, request_id: null, required_artifacts: '[]', operator_brief: null, follows_task_id: null, architecture_requested: 0, architecture_note: null, restored_to_board_at: null })));
      expect(rows.map((r) => r.adopt_rowid)).toEqual([1, 4, 3]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
      expect(db.prepare("SELECT version FROM schema_migrations WHERE module='' ORDER BY version").all()).toEqual(Array.from({ length: 71 }, (_, i) => ({ version: 230 + i })));
    } finally { db.close(); }
  });

  it('adopts a core-only 2.0.0 ledger and gives it the module column', () => {
    const db = release20({ moduleLedger: false });
    try {
      migrate(db);
      expect((ledger(db) as { module: string; version: number }[]).map((r) => `${r.module}:${r.version}`)).toEqual(Array.from({ length: 71 }, (_, i) => `:${230 + i}`));
    } finally { db.close(); }
  });

  it('refuses, changing nothing, when a core object or a recorded checksum differs from release 2.0.0', () => {
    const changed = release20();
    const other = release20();
    try {
      changed.exec('DROP INDEX permission_rules_policy');
      const before = ledger(changed);
      expect(() => migrate(changed)).toThrow(/does not match it, so this release does not adopt it\. Nothing was changed\.\n  missing index permission_rules_policy/);
      expect(ledger(changed)).toEqual(before);
      other.exec("UPDATE schema_migrations SET checksum='0' WHERE version=220");
      expect(() => migrate(other)).toThrow(/migration 220 is recorded with another checksum than in release 2\.0\.0/);
      expect(other.prepare("SELECT 1 FROM schema_migrations WHERE version=230").get()).toBeUndefined();
    } finally { changed.close(); other.close(); }
  });

  it('refuses rows before the 2.0.0 baseline on a hub created on 2.0.0', () => {
    const db = release20();
    try {
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at,checksum) VALUES (?,?,?,?)').run(150, 'stray.sql', 1, 'x');
      expect(() => migrate(db)).toThrow(/migration 150 is recorded before the 2\.0\.0 baseline/);
    } finally { db.close(); }
  });
});

/** A database at the baseline, as a hub before 0234 left it: the account, ownership and idea columns still in core tables. */
function atBaseline(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const sql = readFileSync(join(shipped, baseline), 'utf8');
  db.exec(`CREATE TABLE schema_migrations (
    version INTEGER NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT NOT NULL,
    module TEXT NOT NULL DEFAULT '', PRIMARY KEY (module, version)
  );`);
  db.exec(sql);
  db.prepare('INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES (?,?,?,?,?)').run('', 230, baseline, 1, migrationChecksum(sql));
  return db;
}

/** Core migration 0234 (docs/modules.md, "Module data parked by core"). */
describe('core migration 0234', () => {
  it('parks every value that differs from its default for the module that adopts it, and keeps the rows', () => {
    const db = atBaseline();
    try {
      db.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO admin_users(id,username,password_hash,created_at,role,external,org,expires_at)
          VALUES ('adm_op','operator','x',1,'admin',0,NULL,NULL), ('usr_m','member','x',1,'member',1,'Orchard',99);
        INSERT INTO machines(id,name,created_at) VALUES ('pc-1','PC',1);
        INSERT INTO agents(id,label,created_at,owner_user_id) VALUES ('agent-a','Scribe',1,'usr_m'), ('agent-b','Clerk',1,NULL);
        INSERT INTO teams(id,name,goal,created_at,updated_at) VALUES ('team_1','Team','Goal',1,1);
        INSERT INTO checkouts(id,team_id,status,created_at,updated_at,expires_at,delegate_user_id)
          VALUES ('cko_1','team_1','cancelled',1,1,2,'usr_m'), ('cko_2','team_1','expired',1,1,2,NULL);
        INSERT INTO projects(id,key,name,kind,created_by_kind,created_at,updated_at,member_board)
          VALUES ('prj_1','ONE','One','research','operator',1,1,1), ('prj_2','TWO','Two','research','operator',1,1,0);
        INSERT INTO audit_events(id,actor_kind,actor_id,actor_role,action,created_at)
          VALUES (7,'admin','usr_m','member','user.login',1), (8,'admin','adm_op','admin','user.login',1);
        INSERT INTO tasks(id,team_id,title,created_at,updated_at,idea_id) VALUES ('tsk_1','team_1','Do',1,1,'idea_1'), ('tsk_2','team_1','Do',1,1,NULL);
        INSERT INTO vault_folder_flags(path,set_at,owner_user_id) VALUES ('/Projects/A/',1,'usr_m'), ('/Projects/B/',1,NULL);
        INSERT INTO vault_readers(id,agent_id,credential_id,machine_id,name,created_at,owner_user_id) VALUES ('rdr_1','agent-a','crd_1','pc-1','Reader',1,'usr_m');
        PRAGMA foreign_keys=ON;`);
      const broken = db.prepare('PRAGMA foreign_key_check').all();
      const tables = ['admin_users', 'agents', 'checkouts', 'projects', 'audit_events', 'tasks', 'vault_folder_flags', 'vault_readers'];
      const count = (table: string) => (db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
      const counts = tables.map(count);
      migrate(db);
      expect(db.prepare('SELECT module, table_name, row_key, column_name, value FROM module_parking ORDER BY table_name, row_key, column_name').all()).toEqual([
        { module: 'users', table_name: 'admin_users', row_key: 'usr_m', column_name: 'expires_at', value: 99 },
        { module: 'users', table_name: 'admin_users', row_key: 'usr_m', column_name: 'external', value: 1 },
        { module: 'users', table_name: 'admin_users', row_key: 'usr_m', column_name: 'org', value: 'Orchard' },
        { module: 'users', table_name: 'admin_users', row_key: 'usr_m', column_name: 'role', value: 'member' },
        { module: 'users', table_name: 'agents', row_key: 'agent-a', column_name: 'owner_user_id', value: 'usr_m' },
        { module: 'users', table_name: 'audit_events', row_key: '7', column_name: 'actor_role', value: 'member' },
        { module: 'users', table_name: 'checkouts', row_key: 'cko_1', column_name: 'delegate_user_id', value: 'usr_m' },
        { module: 'users', table_name: 'projects', row_key: 'prj_1', column_name: 'member_board', value: 1 },
        { module: 'ideas', table_name: 'tasks', row_key: 'tsk_1', column_name: 'idea_id', value: 'idea_1' },
        { module: 'users', table_name: 'vault_folder_flags', row_key: '/Projects/A/', column_name: 'owner_user_id', value: 'usr_m' },
        { module: 'users', table_name: 'vault_readers', row_key: 'rdr_1', column_name: 'owner_user_id', value: 'usr_m' },
      ]);
      const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
      for (const [table, gone] of [['admin_users', ['role', 'external', 'org', 'expires_at']], ['agents', ['owner_user_id']], ['checkouts', ['delegate_user_id']],
        ['projects', ['member_board']], ['audit_events', ['actor_role']], ['tasks', ['idea_id']], ['vault_folder_flags', ['owner_user_id']], ['vault_readers', ['owner_user_id']]] as const) {
        for (const c of gone) expect(columns(table), `${table}.${c}`).not.toContain(c);
      }
      expect(tables.map(count)).toEqual(counts);
      expect(db.prepare('SELECT id FROM audit_events ORDER BY id').all()).toEqual([{ id: 7 }, { id: 8 }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual(broken);
    } finally { db.close(); }
  });

  it('refuses a database a newer hub migrated, and changes nothing', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      db.prepare("INSERT INTO schema_migrations(module,version,name,applied_at,checksum) VALUES ('',9999,'9999_future.sql',1,'x')").run();
      const before = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
      expect(() => migrate(db)).toThrow(/upgraded by a newer hub \(core migration 9999_future\.sql\)\. Nothing was changed/);
      expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(before);
    } finally { db.close(); }
  });

  it('refuses a start while a module that is not loaded has parked values, unless it is left out with --without', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      expect(checkParkedData(db, [], {})).toEqual([]);
      db.exec("INSERT INTO module_parking VALUES ('users','agents','agent-a','owner_user_id','usr_m'), ('orchard','tasks','tsk_1','idea_id','idea_1')");
      expect(() => checkParkedData(db, [], {})).toThrow(ModuleDataError);
      expect(() => checkParkedData(db, [{ id: 'users', name: 'Users' }], {})).toThrow(/module orchard/);
      expect(checkParkedData(db, [{ id: 'users', name: 'Users' }], { without: ['orchard'] })).toEqual([{ id: 'orchard', name: 'orchard' }]);
      expect(checkParkedData(db, [{ id: 'users', name: 'Users' }, { id: 'orchard', name: 'Orchard' }], {})).toEqual([]);
      expect((db.prepare('SELECT COUNT(*) n FROM module_parking').get() as { n: number }).n).toBe(2);
    } finally { db.close(); }
  });

  it('never holds a start over a parked module switch from a connector report, and logs one line for its module', () => {
    const db = new DatabaseSync(':memory:');
    try {
      migrate(db);
      db.exec(`INSERT INTO module_parking VALUES ('hardware','connector_reports','pc-1','hardware_opt_in',1), ('hardware','connector_reports','pc-2','hardware_opt_in',0),
        ('meters','connector_reports','pc-1','meters_opt_in',1)`);
      const lines: string[] = [];
      expect(checkParkedData(db, [], { log: (l) => lines.push(l) })).toEqual([]);
      expect(lines).toEqual([
        'Module hardware is not loaded: its switches from 2 connector reports wait in module_parking until it is, and the hub starts without it.',
        'Module meters is not loaded: its switch from 1 connector report waits in module_parking until it is, and the hub starts without it.',
      ]);
      // Only a switch in a connector report: a column ending in _opt_in elsewhere, or any other value, still holds the start.
      db.exec("INSERT INTO module_parking VALUES ('hardware','machines','pc-1','fan_opt_in',1)");
      expect(() => checkParkedData(db, [], {})).toThrow(/module hardware\b/);
      const id = 'hardware';
      expect(checkParkedData(db, [{ id, name: id }], {})).toEqual([]);
      expect((db.prepare('SELECT COUNT(*) n FROM module_parking').get() as { n: number }).n).toBe(4);
    } finally { db.close(); }
  });

  it('starts a core-only hub whose database holds parked hardware switches, and keeps them parked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ahpark-'));
    mkdirSync(join(dir, 'vault'));
    try {
      let app = await buildApp(testConfig(dir, { modulesDir: undefined }), { modules: new ModuleRegistry(BUILTIN_MODULES) });
      await app.store.ready;
      app.db.exec("INSERT INTO module_parking VALUES ('hardware','connector_reports','pc-1','hardware_opt_in',1)");
      await app.close();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        app = await buildApp(testConfig(dir, { modulesDir: undefined }), { modules: new ModuleRegistry(BUILTIN_MODULES) });
        await app.store.ready;
        expect(BUILTIN_MODULES.map((m) => m.id)).not.toContain('hardware');
        expect(log.mock.calls.filter(([l]) => String(l).startsWith('Module hardware is not loaded'))).toHaveLength(1);
        expect(app.db.prepare('SELECT module, row_key, column_name, value FROM module_parking').all()).toEqual([{ module: 'hardware', row_key: 'pc-1', column_name: 'hardware_opt_in', value: 1 }]);
        await app.close();
      } finally { log.mockRestore(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
});

/** Core migration 0238 (docs/modules.md, "Module data parked by core"): a task's original owner leaves the tasks table. */
describe('core migration 0238', () => {
  it('parks each task owner for Users and rebuilds tasks keeping rows, rowids, preparation ranks, indexes and triggers', () => {
    const db = atBaseline();
    try {
      db.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO admin_users(id,username,password_hash,created_at,role) VALUES ('adm_op','operator','x',1,'admin'), ('usr_robin','robin','x',1,'member');
        INSERT INTO teams(id,name,goal,created_at,updated_at) VALUES ('team_orchard','Orchard','Keep the trees',1,1);
        INSERT INTO tasks(id,team_id,title,created_at,updated_at,origin_owner_id) VALUES ('task_prune','team_orchard','Prune the orchard',1,1,'usr_robin');
        INSERT INTO tasks(id,team_id,title,created_at,updated_at) VALUES ('task_gap','team_orchard','Water the trees',2,2);
        INSERT INTO tasks(id,team_id,title,status,created_at,updated_at,origin_owner_id) VALUES ('task_plant','team_orchard','Plant a row','backlog',3,3,'adm_op');
        INSERT INTO tasks(id,team_id,title,fixes_task_id,created_at,updated_at) VALUES ('task_fix','team_orchard','Fix the pruning','task_prune',4,4);
        DELETE FROM tasks WHERE id='task_gap';
        UPDATE tasks SET prep_rank=99 WHERE id='task_plant';
        PRAGMA foreign_keys=ON;`);
      const all = () => db.prepare('SELECT rowid AS kept_rowid, * FROM tasks ORDER BY id').all() as Record<string, unknown>[];
      const rows = all();
      expect(rows.map((r) => [r.id, r.kept_rowid, r.prep_rank])).toEqual([['task_fix', 4, null], ['task_plant', 3, 99], ['task_prune', 1, null]]);
      migrate(db);
      expect(db.prepare("SELECT module, row_key, value FROM module_parking WHERE table_name='tasks' AND column_name='origin_owner_id' ORDER BY row_key").all())
        .toEqual([{ module: 'users', row_key: 'task_plant', value: 'adm_op' }, { module: 'users', row_key: 'task_prune', value: 'usr_robin' }]);
      // Every row as it was, less the column: the rows were copied with no trigger firing, so the backlog rank stays 99.
      expect(all()).toEqual(rows.map(({ origin_owner_id: _, idea_id: __, ...r }) => ({ ...r, request_id: null, required_artifacts: '[]', operator_brief: null, follows_task_id: null, architecture_requested: 0, architecture_note: null, restored_to_board_at: null })));
      const schema = (d: DatabaseSync) => d.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name='tasks' ORDER BY type, name").all();
      const fresh = new DatabaseSync(':memory:');
      migrate(fresh);
      expect(schema(db)).toEqual(schema(fresh));
      fresh.close();
      expect(schema(db).filter((o) => o.type === 'trigger').map((o) => o.name))
        .toEqual(['prep_backlog_enter', 'prep_backlog_exit', 'prep_backlog_insert', 'task_operator_brief_immutable']);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      // The triggers came back: a new backlog task gets its preparation stage and rank.
      db.prepare("INSERT INTO tasks(id,team_id,title,status,created_at,updated_at) VALUES ('task_graft','team_orchard','Graft','backlog',5,5)").run();
      expect(db.prepare("SELECT rowid r, prep_stage, prep_rank FROM tasks WHERE id='task_graft'").get()).toEqual({ r: 5, prep_stage: 'request', prep_rank: 5 });
    } finally { db.close(); }
  });
});
