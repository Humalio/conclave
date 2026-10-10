import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { migrationChecksum } from '../src/db/db.js';

const dir = new URL('../src/db/migrations/', import.meta.url);
const manifest = Object.fromEntries(readdirSync(dir).filter((file) => file === 'retired.json' || /^\d{4}_.+\.sql$/.test(file)).sort()
  .map((file) => [file, migrationChecksum(readFileSync(new URL(file, dir), 'utf8'))]));
writeFileSync(new URL('manifest.json', dir), JSON.stringify(manifest, null, 2) + '\n');
