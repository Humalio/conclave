import { readFileSync } from 'node:fs';

/** The hub's release version, read from package.json (src/ and dist/ both sit one level under it): the one place it is set.
 *  MCP initialisation, /health, /api/health, the console's Account page and feedback's "fixed after" marks all show this. */
export const HUB_VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;


/** Compare dotted numeric versions ("0.2.0", "v1.4"); missing parts count as 0. Returns null if either has no digits. */
export function compareVersions(a: string, b: string): number | null {
  const parts = (v: string) => (v.match(/\d+/g) ?? []).map(Number);
  const x = parts(a), y = parts(b);
  if (!x.length || !y.length) return null;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** A version a feedback report stored. Before the hub reported its release number, every mark said 1.0.0; on a hub still below 1.0.0
 *  that stored 1.0.0 is the old baseline, older than any real release, so it compares as 0 and never hides a fix that is long deployed. */
export function storedVersion(stored: string): string {
  return compareVersions(stored, '1.0.0') === 0 && compareVersions(HUB_VERSION, '1.0.0') === -1 ? '0' : stored;
}
