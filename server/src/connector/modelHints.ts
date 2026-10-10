/**
 * What the hub knows about models (migration 0191), as data the operator can update: a model that drives the task tools (`works`), one too
 * small to (`small`) and one the gateway lists but cannot serve (`unserved`). The Model sheet marks them; nothing here stops a choice.
 */
import type { Db } from '../db/db.js';
import type { Audit, Actor } from '../audit/audit.js';
import { validModel } from '../checkout/fields.js';
import { KeyError } from '../keys/keys.js';

export const MODEL_HINT_LEVELS = ['works', 'small', 'unserved'] as const;
export type ModelHint = { name: string; level: (typeof MODEL_HINT_LEVELS)[number]; note: string | null };

export const listModelHints = (db: Db): ModelHint[] => db.prepare('SELECT name, level, note FROM model_hints ORDER BY name').all() as unknown as ModelHint[];

/** Sets what is known about a model, or forgets it (`level: null`). Audited as `model.hint`. */
export function setModelHint(db: Db, audit: Audit, actor: Actor, name: string, level: ModelHint['level'] | null, note: string | null): void {
  if (!validModel(name)) throw new KeyError('invalid_argument', 'name: a model name (letters, digits and . _ : / @ + -, at most 80)');
  if (level === null) db.prepare('DELETE FROM model_hints WHERE name=?').run(name);
  else db.prepare('INSERT INTO model_hints(name, level, note, updated_at) VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET level=excluded.level, note=excluded.note, updated_at=excluded.updated_at').run(name, level, note, Date.now());
  audit.event(actor, 'model.hint', { kind: 'model', id: name }, { level: level ?? 'removed' });
}
