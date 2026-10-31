/**
 * Waking is on by default for an agent the connector set up (a pickup: the setup prompt was the PC user's consent), off for a
 * folder registered by hand, and the PC user's choice is stored explicitly per hub and label: a `false` is never turned back on
 * by an update, a re-pickup or the migration, and a second hub's agent of the same label does not inherit it.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFolder, allBindings } from './connector/registry.mjs';
import { wakeEnabled, wakeSettings, wakeKey, setWake, setAllWake, applyWakeDefaults, dismissWakeNotice } from './connector/wake.mjs';

const SHA = 'b'.repeat(64), SHA2 = 'c'.repeat(64);
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const home0 = () => { const d = mkdtempSync(join(tmpdir(), 'cn-wakedef-')); tmp.push(d); return d; };
const bind = (home, name, o = {}) => { const f = join(home, 'work', o.dir ?? name); mkdirSync(f, { recursive: true }); return bindFolder(home, f, { hubId: o.hub ?? 'hub-a', caSha256: o.sha ?? SHA, agent: name, ...o.extra }); };

describe('waking by default', () => {
  test('a pickup-built agent wakes with no setting, one registered by hand does not', () => {
    const home = home0();
    const built = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    const hand = bind(home, 'hand');
    assert.equal(wakeEnabled(home, built), true);
    assert.equal(wakeEnabled(home, hand), false);
    assert.deepEqual(wakeSettings(home).agents, {}, 'nothing was stored for either');
    setWake(home, hand, true);
    assert.equal(wakeEnabled(home, hand), true);
  });
  test('addressed agent messages wake by default, and the switch can turn them off', async () => {
    const home = home0();
    assert.equal(wakeSettings(home).agent_messages, true);
    const { setAgentMessages } = await import('./connector/wake.mjs');
    setAgentMessages(home, false);
    assert.equal(wakeSettings(home).agent_messages, false);
  });
  test('a false survives a re-pickup, a re-registration and the update migration', () => {
    const home = home0();
    const b = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    setWake(home, b, false);
    const again = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    assert.equal(wakeEnabled(home, again), false, 're-pickup');
    const reg = bind(home, 'dev'); // registered again by hand
    assert.equal(reg.pickup, true, 'the folder stays a pickup folder');
    assert.equal(wakeEnabled(home, reg), false, 're-registration');
    assert.equal(applyWakeDefaults(home), null, 'no notice for an agent the user turned off');
    assert.equal(wakeEnabled(home, reg), false, 'migration');
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(wakeSettings(home).agents[wakeKey(reg)], false);
  });
  test('a second hub\'s agent of the same label does not inherit the first one\'s choice', () => {
    const home = home0();
    const a = bind(home, 'dev', { hub: 'hub-a', extra: { agentId: 'ag_1', pickup: true } });
    const x = bind(home, 'dev', { hub: 'hub-x', sha: SHA2, dir: 'dev-x', extra: { agentId: 'ag_2', pickup: true } });
    setWake(home, a, false);
    assert.equal(wakeEnabled(home, a), false);
    assert.equal(wakeEnabled(home, x), true);
    setWake(home, x, false); setWake(home, a, true);
    assert.equal(wakeEnabled(home, a), true);
    assert.equal(wakeEnabled(home, x), false);
  });
  test('Pause all waking stops every agent, also ones added later, until turned back on', () => {
    const home = home0();
    const a = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    setAllWake(home, false);
    assert.equal(wakeEnabled(home, a), false);
    const later = bind(home, 'rev', { extra: { agentId: 'ag_2', pickup: true } });
    assert.equal(wakeEnabled(home, later), false, 'added after the pause');
    setAllWake(home, true);
    assert.equal(wakeEnabled(home, a) && wakeEnabled(home, later), true);
    assert.equal(wakeSettings(home).paused, false);
  });
});

describe('the update that made waking the default', () => {
  test('old label-keyed choices move to hub/label, connector-built folders become pickup but keep their state (off), and one notice offers Turn on for all', () => {
    const home = home0();
    bind(home, 'dev', { extra: { agentId: 'ag_1' } });      // set up by the connector before the flag existed
    bind(home, 'rev', { extra: { agentId: 'ag_2' } });
    bind(home, 'hand');                                     // by hand
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { dev: true, hand: true }, agent_messages: false }));
    const logged = [];
    const n = applyWakeDefaults(home, (m) => logged.push(m));
    assert.equal(n.count, 1, 'only rev had no choice; dev already chose, hand is by hand');
    assert.match(n.text, /^Waking stays off for 1 agent set up before this update. New agents the connector sets up wake with no configuration. Turn it on for all on this screen, or with conclave wake on --all.$/);
    const h2 = home0(); bind(h2, 'dev', { extra: { agentId: 'ag_1' } });
    assert.match(applyWakeDefaults(h2).text, /^Waking stays off for 1 agent set up/);
    assert.equal(logged.length, 1);
    const bs = Object.fromEntries(allBindings(home).map((b) => [b.agent, b]));
    assert.equal(wakeEnabled(home, bs.dev), true);
    assert.equal(wakeEnabled(home, bs.rev), false, 'an agent that never chose keeps its state: off');
    assert.equal(bs.rev.pickup, true, 'and is a pickup folder, so Turn on for all and new setups work');
    assert.equal(wakeEnabled(home, bs.hand), true, 'its explicit true moved over');
    assert.equal(wakeSettings(home).agent_messages, false, 'an explicit choice about messages is kept');
    assert.equal(wakeSettings(home).agents[wakeKey(bs.dev)], true);
    assert.equal(wakeSettings(home).agents[wakeKey(bs.rev)], false, 'pinned, so a later default change cannot reach it');
    setAllWake(home, true);
    assert.equal(wakeEnabled(home, bs.rev), true, 'Turn on for all turns it on');
    setAllWake(home, false);
    assert.ok(!('dev' in wakeSettings(home).agents), 'no label-only key is left');
    // once: a second run does nothing; the notice went away when every older agent was on, and does not come back
    assert.equal(applyWakeDefaults(home, (m) => logged.push(m)), null);
    assert.equal(logged.length, 1);
    assert.equal(wakeSettings(home).notice, null);
    dismissWakeNotice(home);
    assert.equal(wakeSettings(home).notice, null);
  });
  test('the notice shows only while an older agent is still off, and counts only those', () => {
    const home = home0();
    for (const l of ['a', 'b', 'c']) bind(home, l, { extra: { agentId: 'ag_' + l } });
    assert.equal(applyWakeDefaults(home).count, 3);
    const bs = allBindings(home);
    setWake(home, bs[0], true);
    assert.equal(wakeSettings(home).notice.count, 2);
    assert.match(wakeSettings(home).notice.text, /^Waking stays off for 2 agents set up/);
    setWake(home, bs[1], true);
    assert.match(wakeSettings(home).notice.text, /^Waking stays off for 1 agent set up/);
    setWake(home, bs[2], true);
    assert.equal(wakeSettings(home).notice, null, 'all on: no line');
  });
  test('an agent the PC user turned off themselves is their choice, not the update\'s: it leaves the notice', () => {
    const home = home0();
    for (const l of ['a', 'b']) bind(home, l, { extra: { agentId: 'ag_' + l } });
    assert.equal(applyWakeDefaults(home).count, 2);
    const bs = allBindings(home);
    setWake(home, bs[0], false); // chosen off on purpose
    assert.equal(wakeSettings(home).notice.count, 1, 'the one still waiting for a choice');
    setWake(home, bs[1], false);
    assert.equal(wakeSettings(home).notice, null, 'both were chosen: no stale line');
    assert.equal(wakeEnabled(home, bs[0]), false, 'and they stay off');
  });
  test('a notice stored before the keys were kept goes away when every connector-built agent is on', () => {
    const home = home0();
    const b = bind(home, 'a', { extra: { agentId: 'ag_a', pickup: true } });
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { [wakeKey(b)]: false }, defaults: 1, notice: { count: 3, text: 'old', at: 'x' } }));
    assert.equal(wakeSettings(home).notice.count, 1, 'counted from what is off now');
    setWake(home, b, true);
    assert.equal(wakeSettings(home).notice, null);
  });
  test('a PC with nothing to turn on gets no notice, and the next pickup is on by default', () => {
    const home = home0();
    const bare = home0(); // not an installation: nothing is created
    assert.equal(applyWakeDefaults(bare), null);
    assert.equal(existsSync(join(bare, 'wake.json')), false, 'a folder that is not an installation gets no file');
    writeFileSync(join(home, 'installation.json'), '{}');
    assert.equal(applyWakeDefaults(home), null);
    assert.deepEqual(wakeSettings(home).agents, {}, 'a PC with no connector folder stores no choice');
    const b = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    assert.equal(wakeEnabled(home, b), true);
    assert.equal(applyWakeDefaults(home), null, 'a restart after the first team was set up pins nothing off');
    assert.equal(wakeEnabled(home, b), true, 'and the agent still wakes');
    assert.deepEqual(wakeSettings(home).agents, {});
  });
});
