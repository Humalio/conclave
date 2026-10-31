// Client adapters (design-hermes H0): the files the connector writes for one Claude Code folder and one Codex folder are
// byte-identical to what they were before the Claude Code and Codex specifics moved behind connector/clients/. The golden
// file fixtures/client-folders.snapshot.json was made by the code before that change; UPDATE_SNAPSHOT=1 rewrites it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey } from './connector/keyfile.mjs';
import { buildAgent } from './connector/onboard.mjs';
import { entries } from './connector/manifest.mjs';
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-')); // the Codex user config the connector writes trust to

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, 'fixtures', 'client-folders.snapshot.json');
const slash = (s) => String(s).replace(/\\/g, '/');

function walk(dir, out = {}, base = dir) {
  for (const n of readdirSync(dir).sort()) {
    if (n === '.git') continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out, base); else out[slash(relative(base, p))] = readFileSync(p, 'utf8');
  }
  return out;
}

function snapshot() {
  const base = mkdtempSync(join(tmpdir(), 'cl-snap-'));
  try {
    const home = join(base, 'home'), root = join(base, 'root'), claudeJson = join(base, 'claude.json');
    mkdirSync(home); mkdirSync(root);
    writeFileSync(join(home, 'conclave.mjs'), '');
    const pki = testCa('Snapshot CA');
    const hubKey = putHub(home, { hubId: 'hub-snap', origin: 'https://127.0.0.1:1', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforSNAPSHOTtest0001' });
    putAgentKey(home, hubKey, 'claude-agent', 'ah_ses_FAKEsessionKEYforSNAPSHOTtest1');
    putAgentKey(home, hubKey, 'codex-agent', 'ah_ses_FAKEsessionKEYforSNAPSHOTtest2');
    // A Windows path inside a JSON file is written with doubled backslashes: both spellings become forward slashes, then the temp folder and Node's path become tokens.
    const fix = (s) => String(s).replace(/\\\\/g, '/').replace(/\\(?![nrt"u\\])/g, '/').split(slash(base)).join('<T>').split(slash(process.execPath)).join('<NODE>').replace(/\/\/+/g, '/').replace(/cl-snap-\w+/g, '<T>');
    const out = {};
    for (const [kind, client, label] of [['claude', 'claude-code', 'claude-agent'], ['codex', 'codex', 'codex-agent']]) {
      const s = { hub_key: hubKey, request: { root, project: 'proj', client } };
      const a = { label, agent_id: 'agt_' + kind, folder: label, instructions: `# You are ${label}\nWork carefully.\n`, client };
      const folder = buildAgent(home, s, a, { claudeJson, node: process.execPath, gitBin: null });
      const files = walk(folder);
      out[kind] = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, fix(v)]));
      out[kind + '_manifest'] = entries(home).filter((e) => slash(e.folder ?? '') === slash(folder)).map((e) => ({ kind: e.kind, target: fix(slash(e.target)), pointer: e.pointer === null ? null : fix(e.pointer) })).sort((x, y) => (x.kind + x.target).localeCompare(y.kind + y.target));
    }
    out.claude_json = existsSync(claudeJson) ? Object.keys(JSON.parse(fix(readFileSync(claudeJson, 'utf8'))).projects ?? {}).map(fix).sort() : [];
    return out;
  } finally { rmSync(base, { recursive: true, force: true }); }
}

test('the files written for a Claude Code folder and a Codex folder are byte-identical to the golden snapshot', () => {
  const got = snapshot();
  if (process.env.UPDATE_SNAPSHOT === '1') { mkdirSync(dirname(GOLDEN), { recursive: true }); writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + '\n'); return; }
  assert.deepEqual(got, JSON.parse(readFileSync(GOLDEN, 'utf8')));
});
