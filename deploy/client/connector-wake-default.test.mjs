/**
 * Waking is on by default for every agent on the PC, however it was added (set up by the connector, registered by hand, or
 * migrated from an older install), and the PC user's choice is stored explicitly per hub and label: a `false` is never turned
 * back on by an update, a re-pickup or the migration, Pause all waking holds agents added later too, and a second hub's agent of
 * the same label does not inherit a choice. The update to this default (`defaults: 2`) turns on the agents that were off only
 * because of the older default, and says so once.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindFolder, allBindings } from './connector/registry.mjs';
import { wakeEnabled, wakeSettings, wakeKey, setWake, setAllWake, applyWakeDefaults, dismissWakeNotice } from './connector/wake.mjs';

const SHA = 'b'.repeat(64), SHA2 = 'c'.repeat(64);
const tmp = [];
after(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
const home0 = () => { const d = mkdtempSync(join(tmpdir(), 'cn-wakedef-')); tmp.push(d); return d; };
const bind = (home, name, o = {}) => { const f = join(home, 'work', o.dir ?? name); mkdirSync(f, { recursive: true }); return bindFolder(home, f, { hubId: o.hub ?? 'hub-a', caSha256: o.sha ?? SHA, agent: name, ...o.extra }); };
const raw = (home) => JSON.parse(readFileSync(join(home, 'wake.json'), 'utf8'));
const ON_1 = /^Waking is now on for 1 agent that was off only because of an older default\. Every agent on this PC wakes unless you turn it off: here, under Choose agents or with the Wake agents for new work switch, or with conclave wake off.$/;

describe('waking by default', () => {
  test('an agent registered by hand wakes with no setting, as does one the connector set up', () => {
    const home = home0();
    const built = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    const hand = bind(home, 'hand');
    assert.equal(hand.pickup, undefined, 'registered by hand: not a pickup');
    assert.equal(wakeEnabled(home, built), true);
    assert.equal(wakeEnabled(home, hand), true);
    assert.equal(wakeEnabled(home, 'hand'), true, 'by label too');
    assert.deepEqual(wakeSettings(home).agents, {}, 'nothing was stored for either');
    setWake(home, hand, false);
    assert.equal(wakeEnabled(home, hand), false, 'an explicit off');
    assert.equal(wakeEnabled(home, built), true, 'only for that agent');
  });
  test('a migrated agent (set up before the pickup flag existed) wakes with no setting', () => {
    const home = home0();
    const old = bind(home, 'dev', { extra: { agentId: 'ag_1' } });
    assert.notEqual(old.pickup, true);
    assert.equal(wakeEnabled(home, old), true);
  });
  test('an unknown label never wakes', () => {
    const home = home0();
    bind(home, 'dev');
    assert.equal(wakeEnabled(home, 'not-an-agent'), false);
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
    assert.equal(wakeEnabled(home, reg), false, 're-registration');
    assert.equal(applyWakeDefaults(home), null, 'nothing turned on: no notice');
    assert.equal(wakeEnabled(home, reg), false, 'migration');
    assert.equal(wakeSettings(home).agents[wakeKey(reg)], false);
  });
  test('a hand-registered agent the user turned off stays off through the update', () => {
    const home = home0();
    const h = bind(home, 'hand');
    setWake(home, h, false);
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(wakeEnabled(home, h), false);
  });
  test('a second hub\'s agent of the same label does not inherit the first one\'s choice', () => {
    const home = home0();
    const a = bind(home, 'dev', { hub: 'hub-a', extra: { agentId: 'ag_1', pickup: true } });
    const x = bind(home, 'dev', { hub: 'hub-x', sha: SHA2, dir: 'dev-x' });
    setWake(home, a, false);
    assert.equal(wakeEnabled(home, a), false);
    assert.equal(wakeEnabled(home, x), true);
    setWake(home, x, false); setWake(home, a, true);
    assert.equal(wakeEnabled(home, a), true);
    assert.equal(wakeEnabled(home, x), false);
  });
  test('Pause all waking stops every agent, also ones added later by hand, until turned back on', () => {
    const home = home0();
    const a = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });
    setAllWake(home, false);
    assert.equal(wakeEnabled(home, a), false);
    const later = bind(home, 'hand');
    assert.equal(wakeEnabled(home, later), false, 'added by hand after the pause');
    assert.equal(applyWakeDefaults(home), null, 'the update turns nothing on while paused');
    assert.equal(wakeEnabled(home, later), false);
    assert.equal(wakeSettings(home).paused, true);
    setAllWake(home, true);
    assert.equal(wakeEnabled(home, a) && wakeEnabled(home, later), true);
    assert.equal(wakeSettings(home).paused, false);
  });
});

describe('the update that made waking on for every agent', () => {
  test('on a PC under the older default, agents off only because of it are turned on, one notice says how many, once', () => {
    const home = home0();
    const dev = bind(home, 'dev', { extra: { agentId: 'ag_1', pickup: true } });  // woke under the older default
    const hand = bind(home, 'hand');                                              // by hand: was off
    const mine = bind(home, 'mine');                                              // by hand, turned off by the user
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { [wakeKey(mine)]: false }, defaults: 1 }));
    assert.equal(wakeEnabled(home, hand), true, 'the new rule already applies before the update runs');
    const logged = [];
    const n = applyWakeDefaults(home, (m) => logged.push(m));
    assert.equal(n.kind, 'on');
    assert.equal(n.count, 1, 'only hand: dev already woke, mine was a choice');
    assert.match(n.text, ON_1);
    assert.deepEqual(logged, [`wake: ${n.text}`]);
    assert.equal(wakeEnabled(home, dev), true);
    assert.equal(wakeEnabled(home, hand), true);
    assert.equal(wakeEnabled(home, mine), false, 'an explicit off is kept');
    assert.equal(raw(home).defaults, 2);
    assert.match(wakeSettings(home).notice.text, ON_1, 'shown on the connector page');
    // once: a second run does nothing and logs nothing
    assert.equal(applyWakeDefaults(home, (m) => logged.push(m)), null);
    assert.equal(logged.length, 1);
    assert.equal(wakeSettings(home).notice.count, 1, 'the notice stays until OK');
    dismissWakeNotice(home);
    assert.equal(wakeSettings(home).notice, null);
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(wakeSettings(home).notice, null, 'and does not come back');
  });
  test('the agents the older update pinned off are turned on; one the user then turned off stays off', () => {
    const home = home0();
    const bs = ['a', 'b', 'c'].map((l) => bind(home, l, { extra: { agentId: 'ag_' + l, pickup: true } }));
    const keys = bs.map(wakeKey);
    // as the older update left it: each pinned false, and its notice listing them
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: Object.fromEntries(keys.map((k) => [k, false])), defaults: 1, notice: { count: 3, keys, at: 'x' } }));
    setWake(home, bs[2], false); // the user's own choice: it leaves the older notice's list
    const n = applyWakeDefaults(home);
    assert.equal(n.count, 2);
    assert.match(n.text, /^Waking is now on for 2 agents that were off only because/);
    assert.equal(wakeEnabled(home, bs[0]), true);
    assert.equal(wakeEnabled(home, bs[1]), true);
    assert.equal(wakeEnabled(home, bs[2]), false, 'chosen off by the user');
    assert.deepEqual(wakeSettings(home).agents, { [keys[2]]: false }, 'the pinned entries are gone');
  });
  test('an older notice stored without its list counts the connector-built agents still off as pinned', () => {
    const home = home0();
    const b = bind(home, 'a', { extra: { agentId: 'ag_a', pickup: true } });
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { [wakeKey(b)]: false }, defaults: 1, notice: { count: 3, text: 'old', at: 'x' } }));
    assert.equal(applyWakeDefaults(home).count, 1);
    assert.equal(wakeEnabled(home, b), true);
  });
  test('an older notice the user dismissed lost its list: those agents cannot be told from a choice, and stay off', () => {
    const home = home0();
    const b = bind(home, 'a', { extra: { agentId: 'ag_a', pickup: true } });
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { [wakeKey(b)]: false }, defaults: 1 }));
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(wakeEnabled(home, b), false);
  });
  test('label-only choices from before move to hub/label, true and false, and folders the connector set up become pickups', () => {
    const home = home0();
    bind(home, 'dev', { extra: { agentId: 'ag_1' } });   // migrated: set up before the pickup flag
    bind(home, 'off');
    bind(home, 'rev', { extra: { agentId: 'ag_2' } });
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: { dev: true, off: false }, agent_messages: false }));
    const n = applyWakeDefaults(home);
    assert.equal(n.count, 1, 'only rev: dev already woke, off was a choice');
    const bs = Object.fromEntries(allBindings(home).map((b) => [b.agent, b]));
    assert.equal(wakeEnabled(home, bs.dev), true);
    assert.equal(wakeEnabled(home, bs.rev), true, 'the migrated agent wakes');
    assert.equal(bs.rev.pickup, true);
    assert.equal(wakeEnabled(home, bs.off), false, 'its explicit false moved over');
    assert.deepEqual(wakeSettings(home).agents, { [wakeKey(bs.dev)]: true, [wakeKey(bs.off)]: false }, 'no label-only key is left');
    assert.equal(wakeSettings(home).agent_messages, false, 'an explicit choice about messages is kept');
  });
  test('while paused, the update turns nothing on and shows no notice', () => {
    const home = home0();
    const h = bind(home, 'hand');
    writeFileSync(join(home, 'wake.json'), JSON.stringify({ agents: {}, paused: true, defaults: 1 }));
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(wakeEnabled(home, h), false);
    assert.equal(raw(home).defaults, 2);
  });
  test('a fresh install keeps only the marker, so a team set up later is not counted as turned on', () => {
    const home = home0();
    const bare = home0(); // not an installation: nothing is created
    assert.equal(applyWakeDefaults(bare), null);
    assert.equal(existsSync(join(bare, 'wake.json')), false, 'a folder that is not an installation gets no file');
    writeFileSync(join(home, 'installation.json'), '{}');
    assert.equal(applyWakeDefaults(home), null);
    assert.equal(raw(home).defaults, 2);
    assert.deepEqual(wakeSettings(home).agents, {}, 'no choice stored');
    const b = bind(home, 'dev');
    assert.equal(wakeEnabled(home, b), true);
    assert.equal(applyWakeDefaults(home), null, 'a restart after the first team was set up shows no notice');
    assert.equal(wakeSettings(home).notice, null);
  });
});
