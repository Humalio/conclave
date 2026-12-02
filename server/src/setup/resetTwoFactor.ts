/**
 * Two-factor recovery for the operator (docs/getting-started.md#lost-two-factor-device). Run with the hub stopped:
 * `node dist/setup/resetTwoFactor.js`. It clears the operator account's authenticator secret, signs that account out
 * everywhere and records `user.totp_reset` in the audit trail. The password is unchanged, so the next sign-in needs it,
 * then asks to enrol a new authenticator. It never migrates the database and touches no other account.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { peopleOf } from '../modules/people.js';
import { Audit } from '../audit/audit.js';
import { boundOperatorSeat } from '../admin/operatorSeat.js';

/** Clear the operator's two-factor secret and sessions. Returns the account's username. */
export function resetOperatorTwoFactor(db: Db): string {
  return tx(db, () => {
    let id = boundOperatorSeat(db);
    if (id === null) {
      // A hub nobody has signed in to yet has no binding: only a single administrator is unambiguous.
      const sql = peopleOf(db).sql;
      const admins = db.prepare(`SELECT id FROM admin_users WHERE ${sql.role('id')}='admin' AND ${sql.external('id')}=0`).all() as { id: string }[];
      if (admins.length !== 1) throw new Error('No operator account is bound on this hub yet, and it has more than one administrator.');
      id = admins[0]!.id;
    }
    const row = db.prepare('SELECT username FROM admin_users WHERE id=?').get(id) as { username: string } | undefined;
    if (!row) throw new Error('The operator account is missing from this database.');
    db.prepare('UPDATE admin_users SET totp_secret=NULL, totp_last_step=NULL WHERE id=?').run(id);
    db.prepare('DELETE FROM system_settings WHERE key=?').run(`totp_pending:${id}`);
    db.prepare('DELETE FROM admin_sessions WHERE admin_id=?').run(id);
    new Audit(db).event({ kind: 'system', id: null }, 'user.totp_reset', { kind: 'user', id }, { by: 'recovery command' });
    return row.username;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = join(resolve(process.env.DATA_DIR ?? './data'), 'agent-hub.db');
  if (!existsSync(file)) { console.error(`No hub database at ${file}. Set DATA_DIR to the hub's data folder.`); process.exit(1); }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    const name = resetOperatorTwoFactor(db);
    console.log(`Two-factor sign-in was reset for the operator account "${name}". Start the hub, sign in with the password, then set up a new authenticator.`);
  } catch (e) {
    console.error(`Two-factor reset did not run: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
