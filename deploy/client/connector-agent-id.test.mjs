/**
 * A folder `conclave migrate` registered by its old bridge name ("Acme-cad_flex", "Orbit-Developers-coordinator") has no agent
 * id, and the hub could not tell whose it was (every folder refused as unknown_agent). The connector learns the id from the
 * folder's own key, once, keeps it in the registry, and migrate now writes it from the start.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFolder, foldersOfHub, markAgentId } from './connector/registry.mjs';
import { backfillAgentIds, RETRY_MS } from './connector/agentid.mjs';
import { askAgents } from './connector/migrate.mjs';

const SHA = 'b'.repeat(64);
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'cn-agid-')); tmp.push(d); return d; };
const bind = (home, name, o = {}) => { const f = join(home, 'work', name); mkdirSync(f, { recursive: true }); return bindFolder(home, f, { hubId: 'hub-a', caSha256: SHA, agent: name, ...o }); };
const byAgent = (home) => Object.fromEntries(foldersOfHub(home, 'hub-a', SHA).map((b) => [b.agent, b]));

describe('learning the agent id of a migrated folder', () => {
  test('a folder with no id gets the one its key signs in as; one that has an id is left alone', async () => {
    const home = mk();
    bind(home, 'Acme-cad_flex');
    bind(home, 'Orbit-Developers-coordinator');
    bind(home, 'known', { agentId: 'agent-known' });
    const asked = [];
    const ids = { 'Acme-cad_flex': 'agent-aaaa1111', 'Orbit-Developers-coordinator': 'agent-bbbb2222' };
    const n = await backfillAgentIds(home, 'hub-a', SHA, {
      resolve: (h, path) => { const b = foldersOfHub(h, 'hub-a', SHA).find((x) => x.path === path); asked.push(b.agent); return { ok: true, binding: b }; },
      sign: async (h, cx) => ({ ok: true, agentId: ids[cx.binding.agent] }),
    });
    assert.equal(n, 2);
    assert.deepEqual(asked.sort(), ['Acme-cad_flex', 'Orbit-Developers-coordinator'], 'the folder that had an id was not asked');
    const b = byAgent(home);
    assert.equal(b['Acme-cad_flex'].agent_id, 'agent-aaaa1111');
    assert.equal(b['Orbit-Developers-coordinator'].agent_id, 'agent-bbbb2222');
    assert.equal(b.known.agent_id, 'agent-known');
    assert.equal(b['Acme-cad_flex'].agent, 'Acme-cad_flex', 'the name stays as it was');
  });
  test('a folder that cannot sign in is tried again after a wait, not at every check-in, and nothing changes meanwhile', async () => {
    const home = mk();
    bind(home, 'Acme-lead');
    let clock = 1000, calls = 0, ok = false;
    const tries = new Map();
    const o = { tries, now: () => clock, resolve: (h, path) => ({ ok: true, binding: { path } }), sign: async () => { calls++; return ok ? { ok: true, agentId: 'agent-lead' } : { ok: false, reason: 'login_refused' }; } };
    assert.equal(await backfillAgentIds(home, 'hub-a', SHA, o), 0);
    assert.equal(await backfillAgentIds(home, 'hub-a', SHA, o), 0);
    assert.equal(calls, 1, 'the second check-in did not sign in again');
    assert.equal(byAgent(home)['Acme-lead'].agent_id, undefined);
    clock += RETRY_MS; ok = true;
    assert.equal(await backfillAgentIds(home, 'hub-a', SHA, o), 1);
    assert.equal(byAgent(home)['Acme-lead'].agent_id, 'agent-lead');
  });
  test('a folder whose key is missing is skipped without an error, and an id is never replaced or invalid', async () => {
    const home = mk();
    const b = bind(home, 'Acme-lead');
    assert.equal(await backfillAgentIds(home, 'hub-a', SHA, { resolve: () => ({ ok: false, reason: 'key_missing' }), sign: async () => assert.fail('no key: no sign-in') }), 0);
    assert.equal(markAgentId(home, b, 'bad id!'), false);
    assert.equal(markAgentId(home, b, 'agent-one'), true);
    assert.equal(markAgentId(home, b, 'agent-two'), false, 'never replaced');
    assert.equal(byAgent(home)['Acme-lead'].agent_id, 'agent-one');
  });
});

describe('migrate keeps the id the probe sees', () => {
  test('askAgents records the agent id of each live agent, for the registry', async () => {
    const pl = { origin: 'https://hub.test', caPem: 'x', caSha: SHA, agents: [{ label: 'Acme-lead', key: 'k1' }, { label: 'old', key: 'k2' }, { label: 'plain', key: 'k3' }] };
    const probe = async (sec, key) => (key === 'k1' ? { verdict: 'ok', agent_id: 'agent-aaaa1111' } : key === 'k2' ? 'retired' : 'ok');
    const r = await askAgents(pl, 'appkey', probe);
    assert.deepEqual(r.live.map((a) => [a.label, a.agent_id ?? null]), [['Acme-lead', 'agent-aaaa1111'], ['plain', null]]);
    assert.deepEqual(r.retired.map((a) => a.label), ['old']);
    assert.equal(r.bad, null);
  });
});
