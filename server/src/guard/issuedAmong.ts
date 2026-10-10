/**
 * The leak guard's batch check (docs/threat-model.md, "The key scan"): which of many distinct key candidates did
 * the hub issue? One query per table answers for all of them, so a call full of key-shaped strings costs a few
 * queries instead of one lookup each.
 *
 * - **Keys with an id** (app, ses, set, brg, dsc, rly): one query per table reads the stored verifier of each
 *   candidate id that exists, once however many candidates share the id; each candidate's secret is then compared
 *   with it in memory, as the single check does (keys.isIssued, relays.isIssued).
 * - **Tokens and pairing codes** have no id: each candidate's hash is computed (one hash each, as before) and one
 *   query per table finds the hashes that are stored. A stored hash is an exact match.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hash } from 'node:crypto';
import { hmacHex, safeEqualHex } from '../util/crypto.js';
import type { KeyCandidate, KeyKind } from './leakGuard.js';

type IdKind = Exclude<KeyKind, 'tok' | 'pair'>;

/**
 * The candidates come as one JSON array; SQLite walks it and probes the table's unique index for each (CROSS JOIN keeps
 * that order). `x IN (SELECT value FROM json_each(?))` is far slower here, about 1 s for 150,000 values. Each row gives
 * the id (k), its verifier (v) and a rank (r): a live key's row wins over a tombstone, as in keys.isIssued.
 */
const probe = (table: string, col: string, v = '', rank = 0, where = '') =>
  `SELECT x.${col} k${v ? `, x.${v} v` : ''}, ${rank} r FROM json_each(?) j CROSS JOIN ${table} x ON x.${col} = j.value${where}`;
const ID_SQL: Record<IdKind, string> = {
  app: `${probe('credentials', 'key_id', 'verifier')} UNION ALL ${probe('key_tombstones', 'key_id', 'verifier', 1, " WHERE x.kind<>'bridge_key'")}`,
  ses: '',
  set: probe('setup_keys', 'key_id', 'verifier'),
  brg: `${probe('bridge_keys', 'key_id', 'verifier')} UNION ALL ${probe('key_tombstones', 'key_id', 'verifier', 1, " WHERE x.kind='bridge_key'")}`,
  // A retired disconnect receipt has no verifier left, so it matches nothing.
  dsc: probe('pc_actions', 'receipt_key_id', 'receipt_verifier'),
  rly: probe('relays', 'key_id', 'verifier'),
};
ID_SQL.ses = ID_SQL.app;
const TOK_SQL = probe('session_tokens', 'token_hash');
const PAIR_SQL = probe('enrolment_codes', 'verifier');

type Row = { k: string; v?: string | null; r: number };

/** Every stored verifier is the HMAC of the secret with the hub's pepper (keys, relays and disconnect receipts alike). */
export function issuedAmongFor(db: DatabaseSync, pepper: string, codePrefix: string) {
  const stmts = new Map<string, StatementSync>();
  const rows = (sql: string, values: string[]): Row[] => {
    if (!values.length) return [];
    let st = stmts.get(sql);
    if (!st) { st = db.prepare(sql); stmts.set(sql, st); }
    const json = JSON.stringify(values);
    const args = sql.split('?').length - 1;
    return st.all(...Array<string>(args).fill(json)) as unknown as Row[];
  };
  return (cands: readonly KeyCandidate[]): number => {
    const ids = new Map<string, Set<string>>();
    const toks: string[] = [], pairs: string[] = [], hashes: string[] = [];
    for (const [i, c] of cands.entries()) {
      if (c.kind === 'tok') { hashes[i] = hash('sha256', `ah_tok_${c.secret}`); toks.push(hashes[i]!); }
      else if (c.kind === 'pair') { hashes[i] = hmacHex(pepper, `${codePrefix}${c.secret}`); pairs.push(hashes[i]!); }
      else { const sql = ID_SQL[c.kind]; let l = ids.get(sql); if (!l) ids.set(sql, l = new Set()); l.add(c.keyId); }
    }
    // Per table: key id → the verifier of its best-ranked row.
    const verifiers = new Map<string, Map<string, { v: string | null; r: number }>>();
    for (const [sql, l] of ids) {
      const m = new Map<string, { v: string | null; r: number }>();
      for (const row of rows(sql, [...l])) { const had = m.get(row.k); if (!had || row.r < had.r) m.set(row.k, { v: row.v ?? null, r: row.r }); }
      verifiers.set(sql, m);
    }
    const tokHit = new Set(rows(TOK_SQL, toks).map((r) => r.k)), pairHit = new Set(rows(PAIR_SQL, pairs).map((r) => r.k));
    for (const [i, c] of cands.entries()) {
      if (c.kind === 'tok') { if (tokHit.has(hashes[i]!)) return i; }
      else if (c.kind === 'pair') { if (pairHit.has(hashes[i]!)) return i; }
      else {
        const v = verifiers.get(ID_SQL[c.kind])!.get(c.keyId)?.v;
        if (v && safeEqualHex(v, hmacHex(pepper, c.secret))) return i;
      }
    }
    return -1;
  };
}
