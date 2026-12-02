// The module folders a setting names. CONCLAVE_MODULES_DIR (the folders the hub loads built modules from) and
// CONCLAVE_MODULE_SOURCE_DIRS (the source checkouts the module test run uses) are native path lists: one folder or several,
// separated by the platform's path separator. Every script that reads either one reads it here, so they cannot disagree
// with the hub (src/modules/loader.ts, moduleFolders).
import { delimiter, resolve } from 'node:path';

/** The folders in a path list, trimmed, without empty entries; made absolute with `absolute`. */
export function moduleRoots(value, { absolute = false } = {}) {
  const roots = String(value ?? '').split(delimiter).map((part) => part.trim()).filter(Boolean);
  return absolute ? roots.map((root) => resolve(root)) : roots;
}
