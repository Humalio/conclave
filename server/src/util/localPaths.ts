import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Resolve existing ancestors before checking a directory that the caller may create later. */
export function physicalPath(path: string): string {
  const full = resolve(path);
  try { return realpathSync(full); }
  catch (error) {
    const parent = dirname(full);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === full) throw error;
    return join(physicalPath(parent), basename(full));
  }
}

export function physicallyWithin(root: string, path: string): boolean {
  const rel = relative(physicalPath(root), physicalPath(path));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}
