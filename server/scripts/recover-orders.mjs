import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

/**
 * Run hold on a stopped, restored database before starting the hub. This only touches connector work.
 * A newer hub accepts matching saved outcomes for held orders via the existing typed result handlers.
 */
export function recoverOrders(db, command, id) {
  const match =
    "kind<>'disconnect' AND state='needs_attention' AND json_extract(result,'$.reason')='recovery_unverified'";
  if (command === 'list')
    return db
      .prepare('SELECT id,machine_id,kind,created_at FROM pc_actions WHERE ' + match + ' ORDER BY created_at,id')
      .all();
  if (command === 'hold') {
    // All outstanding orders could have had an effect after this snapshot, including previously queued orders.
    return db
      .prepare(
        "UPDATE pc_actions SET state='needs_attention', result=json_object('reason','recovery_unverified','prior',result) WHERE kind<>'disconnect' AND state IN ('queued','fetched')",
      )
      .run().changes;
  }
  if (command === 'retire' && /^pca_[A-Za-z0-9_-]{1,80}$/.test(id ?? '')) {
    const changed = db
      .prepare(
        "UPDATE pc_actions SET state='expired', finished_at=?, result=json_object('reason','operator_retired_after_recovery') WHERE id=? AND " +
          match,
      )
      .run(Date.now(), id).changes;
    if (!changed) throw new Error('No held order matched this ID.');
    return changed;
  }
  throw new Error('Usage: recover-orders.mjs <database> hold|list|retire [order-id]');
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, command, id] = process.argv;
  if (!path || !existsSync(path)) throw new Error('Provide the existing restored hub database path.');
  const db = new DatabaseSync(path, { readOnly: command === 'list' });
  try {
    console.log(JSON.stringify(recoverOrders(db, command, id), null, 2));
  } finally {
    db.close();
  }
}
