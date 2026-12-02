import { tx, type Db } from '../db/db.js';
import { peopleOf } from '../modules/people.js';

const SETTING = 'auth.operator_account';

export function boundOperatorSeat(db: Db): string | null {
  const stored = db.prepare('SELECT value FROM system_settings WHERE key=?').get(SETTING) as {value:string}|undefined;
  if (!stored) return null;
  const id: unknown = JSON.parse(stored.value);
  if (typeof id !== 'string' || !id) throw new Error('The operator account binding is invalid.');
  return id;
}

/**
 * Whether the hub holds an account besides the operator's: a member, an external person or another administrator. Only the
 * account module serves these. A database with no binding yet holds one when it has more than one account.
 */
export function hasOtherAccounts(db: Db): boolean {
  const operator = boundOperatorSeat(db);
  const another = operator === null ? '(SELECT COUNT(*) FROM admin_users)>1' : 'id<>?';
  const sql = peopleOf(db).sql;
  return db.prepare(`SELECT 1 FROM admin_users WHERE ${sql.role('id')}<>'admin' OR ${sql.external('id')}<>0 OR ${another} LIMIT 1`).get(...(operator === null ? [] : [operator])) !== undefined;
}

/**
 * Keep the account ID that signed existing records. The binding never follows account
 * changes or falls back to another administrator if the bound account stops being usable.
 */
export function operatorSeat(db: Db, configuredName?: string): string | null {
  return tx(db, () => {
    const stored = boundOperatorSeat(db);
    if (stored) return stored;

    const sql = peopleOf(db).sql;
    const eligible = db.prepare(`SELECT id, username FROM admin_users
      WHERE ${sql.role('id')}='admin' AND ${sql.external('id')}=0 AND status='active' AND password_set=1 AND ${sql.expiresAt('id')} IS NULL`).all();
    if (!configuredName && eligible.length > 1) throw new Error('Set ADMIN_USERNAME to choose the operator account.');
    const row = configuredName ? eligible.find((entry) => entry.username === configuredName) : eligible[0];
    if (configuredName && eligible.length && !row) throw new Error('ADMIN_USERNAME does not identify an eligible operator account.');
    const id = row?.id;
    if (typeof id !== 'string') return null;
    db.prepare('INSERT INTO system_settings(key,value,updated_at) VALUES (?,?,?)')
      .run(SETTING, JSON.stringify(id), Date.now());
    return id;
  });
}
