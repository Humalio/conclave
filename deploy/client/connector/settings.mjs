/**
 * The PC user's local switches (docs/connector.md "The connector's report"): ~/.config/conclave/preferences.json, the same file as `conclave usage on|off`. Only the
 * PC user changes them, with `conclave settings`; the hub only reads them in the check-in. A switch never set is null.
 */
import { join } from 'node:path';
import { readState, writeState, withLock } from './paths.mjs';

export const SWITCHES = { 'auto-update': 'auto_update', 'remote-cleanup': 'remote_cleanup', 'remove-connector-with-last-hub': 'remove_connector_with_last_hub', 'usage': 'usage_opt_in', 'hardware': 'hardware_opt_in' };
const path = (home) => join(home, 'preferences.json');
/** The file as an object; a file that holds something else (a list, a string, a number) reads as empty, so a switch can still be set. */
const readPrefs = (home) => { const p = readState(path(home), {}); return p && typeof p === 'object' && !Array.isArray(p) ? { ...p } : {}; };

/** `{auto_update, remote_cleanup, remove_connector_with_last_hub, usage_opt_in, hardware_opt_in}`, each true, false or null. */
export function readSettings(home) {
  const s = readPrefs(home);
  const out = {};
  for (const k of Object.values(SWITCHES)) out[k] = typeof s[k] === 'boolean' ? s[k] : null;
  return out;
}

/** Sets one switch by its command-line name (`auto-update`) to on or off. */
export function setSwitch(home, name, on) {
  const key = SWITCHES[name];
  if (!key) throw new Error(`unknown switch ${name}`);
  withLock(path(home), () => {
    const s = readPrefs(home);
    s[key] = !!on;
    writeState(path(home), JSON.stringify(s, null, 2) + '\n');
  });
  return readSettings(home);
}

/** A program the PC user names by hand instead of letting the connector look for it. Kept with the switches and never part of the check-in. */
export const PATHS = { 'claude-path': 'claude_path' };

/** The file set under this command-line name, or null. */
export function readPathSetting(home, name) {
  const v = Object.hasOwn(PATHS, name) ? readPrefs(home)[PATHS[name]] : null;
  return typeof v === 'string' && v ? v : null;
}

/** Sets the file under this command-line name; null removes the setting, so the connector looks for the program again. */
export function setPathSetting(home, name, file) {
  if (!Object.hasOwn(PATHS, name)) throw new Error('unknown setting ' + name);
  withLock(path(home), () => {
    const s = readPrefs(home);
    if (file) s[PATHS[name]] = file; else delete s[PATHS[name]];
    writeState(path(home), JSON.stringify(s, null, 2) + '\n');
  });
}

/**
 * **Don't check machines from this PC** (see the optional module documentation): while it is on, a `reach` order fails with
 * `checks_off`. It is not in SWITCHES and not reported, so that an older hub's check-in still takes the report.
 */
export const checksOff = (home) => readPrefs(home).machine_checks_off === true;
export function setChecksOff(home, off) {
  withLock(path(home), () => {
    const s = readPrefs(home);
    s.machine_checks_off = !!off;
    writeState(path(home), JSON.stringify(s, null, 2) + '\n');
  });
  return checksOff(home);
}

/** Updates are on unless the PC user turned them off. */
export const autoUpdateOn = (home) => readSettings(home).auto_update !== false;
