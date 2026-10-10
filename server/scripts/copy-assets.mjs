import { cpSync, existsSync, mkdirSync, readdirSync, copyFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { validateCoreMigrations } from '../dist/db/db.js';

validateCoreMigrations('src/db/migrations');
for (const entry of readdirSync('src', { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const source = `src/${entry.name}/migrations`;
  if (!existsSync(source)) continue;
  const target = `dist/${entry.name}/migrations`;
  mkdirSync(target, { recursive: true });
  // An incremental build must not keep migrations removed from this namespace.
  for (const file of readdirSync(target, { withFileTypes: true })) {
    if (file.isFile() && /^\d{4}_.+\.sql$/.test(file.name) && !existsSync(`${source}/${file.name}`)) {
      unlinkSync(`${target}/${file.name}`);
    }
  }
  cpSync(source, target, { recursive: true });
  for (const name of ['console.js', 'console.css']) {
    const asset = `src/${entry.name}/${name}`;
    if (existsSync(asset)) copyFileSync(asset, `dist/${entry.name}/${name}`);
  }
}
if (existsSync('../bridge/agent-hub-bridge.mjs')) { mkdirSync('dist/bridge', { recursive: true }); copyFileSync('../bridge/agent-hub-bridge.mjs', 'dist/bridge/agent-hub-bridge.mjs'); }
// The client folder the hub reads from its own build (src/onboarding/http.ts): the restore template, and the connector's release check
// with its public release keys, so an image that holds only dist/ finds them. Named one by one: nothing else leaves deploy/client.
for (const f of ['restore-prompt.md', 'connector/release.mjs', 'connector/release-keys.json']) if (existsSync(`../deploy/client/${f}`)) { mkdirSync(dirname(`dist/client/${f}`), { recursive: true }); copyFileSync(`../deploy/client/${f}`, `dist/client/${f}`); }
