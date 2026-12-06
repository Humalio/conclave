import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pruneShortLogins, shortLoginCommand, syncShortLogins } from './connector/shortLogin.mjs';
import { runWorker } from './connector/worker.mjs';

const job = { hold: 12, agent: 'agent_test', host: 'compute-test', user: 'tester', ready: true };
const first = 'ssh-ed25519-cert-v01@openssh.com YQ==';
const next = 'ssh-ed25519-cert-v01@openssh.com Yg==';

test('the connector reuses only the current hold identity and cleans up on removal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-short-login-'));
  const sent = [];
  try {
    const issue = async (request) => {
      assert.deepEqual(Object.keys(request).sort(), ['hold', 'public_key']);
      assert.match(request.public_key, /^ssh-ed25519 /);
      sent.push(request.public_key);
      return sent.length === 1
        ? { certificate: first, valid_from: 0, valid_until: 2_000 }
        : { certificate: next, valid_from: 2_000, valid_until: 3_000 };
    };
    await syncShortLogins(root, 'fixture', [job], issue, 1_000);
    assert.match(shortLoginCommand(root, job.agent, job.hold, 1_000), /identity-cert\.pub.*tester@compute-test/);
    await syncShortLogins(root, 'fixture', [job], issue, 1_500);
    assert.equal(sent[0], sent[1]);
    assert.match(shortLoginCommand(root, job.agent, job.hold, 1_500), /identity-cert\.pub/);
    assert.match(shortLoginCommand(root, job.agent, job.hold, 2_000), /next-cert\.pub/);
    await syncShortLogins(root, 'fixture', [{ ...job, ready: false }], issue, 2_000);
    assert.match(shortLoginCommand(root, job.agent, job.hold, 2_000), /identity-cert\.pub/);
    assert.equal(sent.length, 2);
    assert.equal(shortLoginCommand(root, 'another-agent', job.hold, 2_000), null);
    await syncShortLogins(root, 'fixture', [], issue, 2_050);
    assert.equal(shortLoginCommand(root, job.agent, job.hold, 2_050), null);
    const state = join(root, 'short-logins');
    const [realm] = readdirSync(state);
    assert.equal(existsSync(join(state, realm, 'agent_test--12')), false);
    await syncShortLogins(root, 'fixture', [job], issue, 2_050);
    pruneShortLogins(root, 3_100);
    const holdDir = join(state, realm, 'agent_test--12');
    assert.equal(existsSync(holdDir), false);
    await syncShortLogins(root, 'fixture', [job], issue, 2_050);
    const unrecognized = join(holdDir, 'keep.txt');
    writeFileSync(unrecognized, 'keep');
    pruneShortLogins(root, 3_100);
    assert.deepEqual(readdirSync(holdDir), ['keep.txt']);
    assert.equal(readFileSync(unrecognized, 'utf8'), 'keep');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a worker start removes expired short-lived logins and keeps the valid ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'conclave-short-login-start-'));
  try {
    const now = Date.now();
    const valid = { ...job, hold: 13 };
    await syncShortLogins(root, 'fixture', [job, valid], async ({ hold }) => ({ certificate: first, valid_from: 0, valid_until: hold === 12 ? 2_000 : now + 600_000 }), 1_000);
    const state = join(root, 'short-logins');
    const [realm] = readdirSync(state);
    const ac = new AbortController();
    ac.abort();
    await runWorker({ home: root, signal: ac.signal, log: () => {}, claudeJson: join(root, 'claude.json'),
      deps: { noBridge: true, noStream: true, noSync: true, intervalMs: 150, exec: () => ({ status: 1, stdout: '', stderr: '' }) } });
    assert.equal(existsSync(join(state, realm, 'agent_test--12')), false);
    assert.equal(existsSync(join(state, realm, 'agent_test--13')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
