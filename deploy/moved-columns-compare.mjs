#!/usr/bin/env node
/**
 * Compares, value by value, the columns core migrations 0234 and 0238 took out of the core tables
 * (docs/modules.md, "Module data parked by core") between a database from before the upgrade
 * and the same database after it. It prints counts only, never a value, a name or a key.
 *
 *   node deploy/moved-columns-compare.mjs <before.db> <after.db>
 *
 * Both files are opened read-only. The after database may have run Users 0002 and 0003 and Ideas 0003
 * (values adopted into their tables) or core alone (values still in module_parking).
 * For each moved column it counts the values found before, then sorts them by where they are after:
 *   adopted    in the module's table, same value
 *   parked     still in module_parking, same value
 *   gone       the row (or, for a module table with a link to accounts, the account) no longer exists after,
 *              so the module dropped it on purpose and counted it in module.parked_dropped
 *   changed    found, with another value
 *   missing    the row is still there but the value is nowhere
 *   extra      a value after with no value before (data added after the upgrade, or a fault)
 * Exit code 1 when any value is changed or missing.
 */
import { DatabaseSync } from 'node:sqlite';

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  process.stderr.write('Usage: node deploy/moved-columns-compare.mjs <before.db> <after.db>\n');
  process.exit(2);
}
const before = new DatabaseSync(beforePath, { readOnly: true });
const after = new DatabaseSync(afterPath, { readOnly: true });

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hasColumn = (db, table, column) => hasTable(db, table) && db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === column);
const same = (a, b) => String(a) === String(b);

/** One moved column: where it was in core, and where its module keeps it. A presence flag has no value column. */
const MOVED = [
  { module: 'users', table: 'admin_users', key: 'id', column: 'role', where: "role = 'member'", target: ['user_accounts', 'user_id', 'role'], account: 'id' },
  { module: 'users', table: 'admin_users', key: 'id', column: 'external', where: 'external = 1', target: ['user_accounts', 'user_id', 'external'], account: 'id' },
  { module: 'users', table: 'admin_users', key: 'id', column: 'org', where: 'org IS NOT NULL', target: ['user_accounts', 'user_id', 'org'], account: 'id' },
  { module: 'users', table: 'admin_users', key: 'id', column: 'expires_at', where: 'expires_at IS NOT NULL', target: ['user_accounts', 'user_id', 'expires_at'], account: 'id' },
  { module: 'users', table: 'agents', key: 'id', column: 'owner_user_id', where: 'owner_user_id IS NOT NULL', target: ['user_agent_owners', 'agent_id', 'user_id'], account: 'value' },
  { module: 'users', table: 'checkouts', key: 'id', column: 'delegate_user_id', where: 'delegate_user_id IS NOT NULL', target: ['user_checkout_delegates', 'checkout_id', 'user_id'], account: 'value' },
  { module: 'users', table: 'projects', key: 'id', column: 'member_board', where: 'member_board = 1', target: ['user_shared_boards', 'project_id', null] },
  { module: 'users', table: 'audit_events', key: 'id', column: 'actor_role', where: "actor_role = 'member'", target: ['user_member_events', 'event_id', null] },
  { module: 'users', table: 'vault_folder_flags', key: 'path', column: 'owner_user_id', where: 'owner_user_id IS NOT NULL', target: ['user_folder_owners', 'path', 'user_id'] },
  { module: 'users', table: 'vault_readers', key: 'id', column: 'owner_user_id', where: 'owner_user_id IS NOT NULL', target: ['user_reader_owners', 'reader_id', 'user_id'] },
  { module: 'users', table: 'tasks', key: 'id', column: 'origin_owner_id', where: 'origin_owner_id IS NOT NULL', target: ['user_task_origins', 'task_id', 'user_id'], account: 'value' },
  { module: 'ideas', table: 'tasks', key: 'id', column: 'idea_id', where: 'idea_id IS NOT NULL', target: ['idea_task_links', 'task_id', 'idea_id'] },
];

let faults = 0;
const parkingAfter = hasTable(after, 'module_parking');
const accountExists = after.prepare('SELECT 1 FROM admin_users WHERE id=?');
process.stdout.write('column | before | adopted | parked | gone | changed | missing | extra\n');
for (const m of MOVED) {
  const name = `${m.table}.${m.column}`;
  if (!hasColumn(before, m.table, m.column)) { process.stdout.write(`${name} | not in the before database\n`); continue; }
  if (hasColumn(after, m.table, m.column)) { process.stdout.write(`${name} | still a core column after: the after database has not run 0234\n`); faults++; continue; }
  const [target, targetKey, targetValue] = m.target;
  const adoptedTable = hasTable(after, target);
  const read = adoptedTable ? after.prepare(`SELECT ${targetValue ? `"${targetValue}"` : '1'} AS v FROM "${target}" WHERE "${targetKey}"=?`) : null;
  const parked = parkingAfter ? after.prepare('SELECT value AS v FROM module_parking WHERE module=? AND table_name=? AND row_key=? AND column_name=?') : null;
  const rowExists = after.prepare(`SELECT 1 FROM "${m.table}" WHERE "${m.key}"=?`);
  const rows = before.prepare(`SELECT "${m.key}" AS k, "${m.column}" AS v FROM "${m.table}" WHERE ${m.where}`).all();
  const n = { adopted: 0, parked: 0, gone: 0, changed: 0, missing: 0, extra: 0 };
  const seen = new Set();
  for (const { k, v } of rows) {
    const key = m.table === 'audit_events' ? Number(k) : k;
    seen.add(String(k));
    const got = read?.get(key);
    if (got) { if (!targetValue || same(got.v, v)) n.adopted++; else n.changed++; continue; }
    const p = parked?.get(m.module, m.table, String(k), m.column);
    if (p) { if (same(p.v, v)) n.parked++; else n.changed++; continue; }
    const linkedAccountGone = adoptedTable && m.account && !accountExists.get(m.account === 'id' ? k : v);
    if (!rowExists.get(key) || linkedAccountGone) n.gone++; else n.missing++;
  }
  if (adoptedTable) {
    for (const { k } of after.prepare(`SELECT "${targetKey}" AS k FROM "${target}"`).all()) {
      if (seen.has(String(k))) continue;
      // user_accounts also holds rows for accounts that keep every default (an administrator with no end date).
      if (target === 'user_accounts') {
        const r = after.prepare('SELECT role, external, org, expires_at FROM user_accounts WHERE user_id=?').get(k);
        const own = { role: r.role === 'member', external: r.external === 1, org: r.org !== null, expires_at: r.expires_at !== null }[m.column];
        if (!own) continue;
      }
      n.extra++;
    }
  }
  if (n.changed || n.missing) faults++;
  process.stdout.write(`${name} | ${rows.length} | ${n.adopted} | ${n.parked} | ${n.gone} | ${n.changed} | ${n.missing} | ${n.extra}\n`);
}
if (hasTable(after, 'audit_events')) {
  for (const { module, rows } of after.prepare("SELECT target_id AS module, SUM(json_extract(details,'$.rows')) AS rows FROM audit_events WHERE action='module.parked_dropped' GROUP BY 1").all()) {
    process.stdout.write(`module.parked_dropped | ${module ?? 'unnamed'} | ${rows ?? 0} rows\n`);
  }
}
if (parkingAfter) {
  for (const { module, n } of after.prepare('SELECT module, COUNT(*) AS n FROM module_parking GROUP BY module').all()) process.stdout.write(`still parked | ${module} | ${n}\n`);
}
before.close();
after.close();
process.stdout.write(faults ? `FAULTS in ${faults} column(s)\n` : 'OK: every moved value is adopted, parked or gone with its row\n');
process.exit(faults ? 1 : 0);
