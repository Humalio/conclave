import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import { checkExternal, EXTERNAL_MAX, type ExternalRef } from './external.js';

export const projectExternalIdsUpdate = z.strictObject({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  refs: z.array(z.strictObject({ system: z.string(), id: z.string() })).max(EXTERNAL_MAX),
});

export function projectExternalIds(db: Db) {
  const list = (project: string, system?: string): ExternalRef[] => {
    if (system === undefined) {
      return db.prepare('SELECT system, external_id AS id FROM project_external_ids WHERE project_id=? ORDER BY system, external_id').all(project) as unknown as ExternalRef[];
    }
    return db.prepare('SELECT system, external_id AS id FROM project_external_ids WHERE project_id=? AND system=? ORDER BY external_id').all(project, system) as unknown as ExternalRef[];
  };
  const revision = (refs: ExternalRef[]) => createHash('sha256').update(JSON.stringify(refs)).digest('hex');
  const read = (project: string) => {
    const refs = list(project);
    return { refs, revision: revision(refs) };
  };
  return {
    list,
    /** Several projects can deliberately share a repository or a finance account. */
    findProjects(system: string, id: string): string[] {
      return (db.prepare('SELECT project_id FROM project_external_ids WHERE system=? AND external_id=? ORDER BY project_id')
        .all(system, id) as { project_id: string }[]).map((row) => row.project_id);
    },
    read,
    replace(project: string, update: z.infer<typeof projectExternalIdsUpdate>) {
      const refs = checkExternal(update.refs, null) ?? [];
      return tx(db, () => {
        const before = read(project);
        if (before.revision !== update.revision) throw new KeyError('conflict', 'Project external IDs changed. Reopen Project settings before saving.');
        const existing = new Set(before.refs.map(({ system, id }) => system + ':' + id));
        if (existing.size === refs.length && refs.every(({ system, id }) => existing.has(system + ':' + id))) return before;
        db.prepare('DELETE FROM project_external_ids WHERE project_id=?').run(project);
        const insert = db.prepare('INSERT INTO project_external_ids(project_id, system, external_id) VALUES (?, ?, ?)');
        for (const { system, id } of refs) insert.run(project, system, id);
        return read(project);
      });
    },
  };
}

export type ProjectExternalIds = ReturnType<typeof projectExternalIds>;
