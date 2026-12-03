/**
 * `conclave wake on|off <label | --all>` and `conclave wake status`: the wake's switches from a command line, for a PC with
 * no display (a container, a server) that cannot reach the connector's local screen. It runs as the PC user and changes the
 * same file the screen does (wake.json), so it is the same choice. Waking is on by default for every agent on this PC, so
 * this is mostly where it is turned off (never asks; `off --all` is Pause all waking and also holds agents added later). Turning
 * waking ON (an agent turned off, or after a pause) asks for a typed confirmation, or --yes. Each change is one line in connector.log (who: the PC user at this command line), and
 * the screen reads the file on every draw, so it shows the change at once. Output never holds a key or a token.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { allBindings } from './registry.mjs';
import { wakeSettings, setWake, setAllWake, wakeEnabled, wakeKey, setOpenChat } from './wake.mjs';
import { programFinder } from './check.mjs';
import { clientFor } from './clients/index.mjs';

const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ').slice(0, 300);

/** The labels of the agents registered on this PC, each once. */
export const wakeLabels = (home) => { try { return [...new Set(allBindings(home).map((b) => b.agent))].sort(); } catch { return []; } };

const logChange = (home, what) => {
  try { mkdirSync(home, { recursive: true }); appendFileSync(join(home, 'connector.log'), `${new Date().toISOString()} wake ${oneLine(what)} by ${(() => { try { return userInfo().username; } catch { return 'the PC user'; } })()} at the command line\n`); } catch { /* the change is made; the log is best effort */ }
};

const ask = (q, input) => new Promise((resolve) => {
  const rl = createInterface({ input, output: process.stderr, terminal: false });
  process.stderr.write(q);
  let first = '';
  rl.once('line', (l) => { first = l.trim(); rl.close(); });
  rl.once('close', () => resolve(first));
});

/** The agents registered on this PC (one per hub and label), optionally only those of one hub. */
const agentsOf = (home, hub) => { try { const seen = new Map(); for (const b of allBindings(home)) if (!hub || b.hub_id === hub) seen.set(wakeKey(b), b); return [...seen.values()].sort((x, y) => x.agent.localeCompare(y.agent) || x.hub_id.localeCompare(y.hub_id)); } catch { return []; } };

/** Runs the command; returns the exit code (0 ok, 1 a problem, 2 usage, 3 the user must decide). `--hub <hub id>` limits it to that hub's agents. */
export async function wakeCmd(argv, { home, input = process.stdin, isTTY = !!process.stdin.isTTY, out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n') } = {}) {
  const [sub, ...args] = argv;
  const hubAt = args.indexOf('--hub');
  const hub = hubAt >= 0 ? args[hubAt + 1] : null;
  if (hubAt >= 0 && (!hub || hub.startsWith('--'))) { err('conclave: --hub needs a hub id.'); return 2; }
  const rest = hubAt >= 0 ? args.filter((_, k) => k !== hubAt && k !== hubAt + 1) : args;
  const agents = agentsOf(home, hub), s = wakeSettings(home);
  const hubsOf = (l) => agentsOf(home, null).filter((b) => b.agent === l).map((b) => b.hub_id);
  const shown = (b) => (!hub && hubsOf(b.agent).length > 1 ? `${b.agent} (hub ${b.hub_id})` : b.agent);
  if (sub === 'status' || sub === undefined) {
    // "On" is not said for an agent whose turns cannot start: the row names the program that is missing.
    const found = programFinder(home), rows = [];
    for (const b of agents) {
      const on = wakeEnabled(home, b), client = clientFor(b.provider);
      rows.push({ b, on, client, problem: on && !(await found(b)) ? `${client.label} not found` : null });
    }
    if (rest.includes('--json')) { out(JSON.stringify({ agents: rows.map(({ b, on, problem }) => ({ label: b.agent, hub_id: b.hub_id, wake: on, ...(problem ? { problem } : {}) })), agent_messages: s.agent_messages, open_chat: s.open_chat, paused: s.paused, notice: s.notice?.text ?? null })); return 0; }
    if (!agents.length) { out(hub ? `No agent of hub ${hub} is registered on this PC.` : 'No agent is registered on this PC yet.'); return 0; }
    for (const { b, on, problem } of rows) out(`${shown(b)}: ${problem ? `${problem}, so no turn can start` : `wake ${on ? 'on' : 'off'}`}`);
    const missing = new Map(rows.filter((r) => r.problem).map((r) => [r.client.label, r.client.program.pathSetting]));
    for (const [label, setting] of missing) out(setting ? `Install ${label}, or name its file: conclave settings ${setting} <file>` : `Install ${label} on this PC.`);
    out(`Agent messages wake an agent: ${s.agent_messages ? 'on' : 'off'}`);
    out(`An open chat is asked to start a turn for new work: ${s.open_chat ? 'on' : 'off'}`);
    if (s.paused) out('Waking is paused for all agents (conclave wake on --all ends the pause).');
    if (s.notice) out(s.notice.text);
    return 0;
  }
  if (sub === 'open-chat') {
    // Into the open chat (openchat.mjs), for every agent on this PC. Off holds new work for the chat's next prompt; neither starts a second session.
    const want = rest[0];
    if (want !== 'on' && want !== 'off') { err('conclave: wake open-chat needs on or off.'); return 2; }
    const was = s.open_chat;
    setOpenChat(home, want === 'on');
    logChange(home, `open-chat ${want}`);
    out(was === (want === 'on') ? `Open chats were already ${want === 'on' ? '' : 'not '}asked to start a turn for new work.`
      : want === 'on' ? 'Open chats are now asked to start a turn for new work.' : 'Open chats are no longer asked to start a turn: new work shows at their next message.');
    return 0;
  }
  if (sub !== 'on' && sub !== 'off') { err('conclave: wake needs on, off, open-chat or status.\nusage: conclave wake on|off <agent label> | --all [--hub <hub id>] [--yes] | open-chat on|off | status [--json]'); return 2; }
  const all = rest.includes('--all'), yes = rest.includes('--yes');
  const names = rest.filter((a) => !a.startsWith('--'));
  if (all === (names.length > 0)) { err(`conclave: wake ${sub} needs one agent label, or --all.`); return 2; }
  const labels = [...new Set(agents.map((b) => b.agent))];
  for (const n of names) if (!labels.includes(n)) { err(`conclave: ${n} is not an agent registered on this PC${hub ? ` for hub ${hub}` : ''}. Registered: ${labels.join(', ') || 'none'}.`); return 1; }
  // A label two hubs share would be turned on for both: turning ON names the hub, so one hub's choice is never made for the other.
  if (sub === 'on' && !hub) for (const n of names) if (hubsOf(n).length > 1) { err(`conclave: ${n} is an agent of ${hubsOf(n).length} hubs (${hubsOf(n).join(', ')}). Add --hub <hub id> to say which one to turn on.`); return 2; }
  const targets = all ? agents : agents.filter((b) => names.includes(b.agent));
  if (!targets.length) { err('conclave: no agent is registered on this PC yet.'); return 1; }
  const named = targets.map(shown);
  if (sub === 'on' && !yes) {
    // Turning waking on lets the hub start turns for the agent without anyone here: it is asked for, in words, the way the screen asks.
    if (!isTTY) { err(`conclave: turning wake on lets the hub start turns for ${named.join(', ')} on its own. Run it in a terminal to confirm, or add --yes to confirm here.`); return 3; }
    const want = all ? 'all' : targets[0].agent;
    const a = await ask(`Waking lets the hub start a turn for ${named.join(', ')} when it has work for it, with nobody at this PC.\nType ${want} to turn it on: `, input);
    if (a !== want) { err('conclave: not confirmed; nothing was changed.'); return 3; }
  }
  const changed = targets.filter((b) => wakeEnabled(home, b) !== (sub === 'on')).map(shown);
  if (all && !hub) setAllWake(home, sub === 'on'); else for (const b of targets) setWake(home, b, sub === 'on');
  logChange(home, `${sub} ${named.join(',')}`);
  out(changed.length ? `Wake is ${sub} for ${changed.join(', ')}.` : `Wake was already ${sub} for ${named.join(', ')}.`);
  return 0;
}
