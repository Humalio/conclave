// `setup retry` rebuilds a folder the first build made: the allowance that came with the pickup the PC user clicked is kept, so no
// second click is asked for a folder that held nothing of the user's. A folder that held files at the first build still waits.
// Temporary folders only; plain node:test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testCa } from '../../server/test/test-ca.mjs';
import { putHub, putAgentKey } from './connector/keyfile.mjs';
import { buildAgent } from './connector/onboard.mjs';
import { folderApproved } from './connector/approvals.mjs';
import { resolveFolder } from './connector/registry.mjs';
process.env.CONCLAVE_KEY_STORE = 'file';
process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'cx-home-'));

const base = mkdtempSync(join(tmpdir(), 'cn-retry-'));
after(() => rmSync(base, { recursive: true, force: true }));
const pki = testCa('Retry CA');

function setup() {
  const dir = mkdtempSync(join(base, 'c-'));
  const home = join(dir, 'home'), root = join(dir, 'root');
  mkdirSync(home); mkdirSync(root);
  writeFileSync(join(home, 'conclave.mjs'), '');
  const hubKey = putHub(home, { hubId: 'hub-retry', origin: 'https://127.0.0.1:1', caPem: pki.caPem, appKey: 'ah_app_FAKEappKEYforRETRYtest00001' });
  putAgentKey(home, hubKey, 'worker-a', 'ah_ses_FAKEsessionKEYforRETRYtest01');
  const s = { hub_key: hubKey, pickup_id: 'pk_1', request: { root, project: 'proj', client: 'claude-code' } };
  const a = { label: 'worker-a', agent_id: 'agt_a', folder: 'worker-a', instructions: '# worker-a\n', client: 'claude-code' };
  return { home, root, s, a, o: { claudeJson: join(dir, 'claude.json'), node: process.execPath, gitBin: null } };
}

test('a retry keeps the allowance of a folder that was new at the first build', () => {
  const { home, s, a, o } = setup();
  const f = buildAgent(home, s, a, o);
  assert.equal(folderApproved(home, f, resolveFolder(home, f).binding), true);
  assert.equal(a.fresh, true);
  const again = buildAgent(home, s, a, o); // setup retry: the folder now holds the connector's own files
  assert.equal(again, f);
  assert.equal(folderApproved(home, f, resolveFolder(home, f).binding), true, 'still allowed after the rebuild');
  assert.equal(a.fresh, true);
});

test('a folder that held files at the first build still waits for its own click, also on a retry', () => {
  const { home, root, s, a, o } = setup();
  const dir = join(root, 'proj', 'worker-a');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mine.txt'), 'the user wrote this');
  const f = buildAgent(home, s, a, o);
  assert.equal(a.fresh, false);
  assert.equal(folderApproved(home, f, resolveFolder(home, f).binding), false);
  buildAgent(home, s, a, o);
  assert.equal(folderApproved(home, f, resolveFolder(home, f).binding), false);
});
