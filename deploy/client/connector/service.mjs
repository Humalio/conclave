/**
 * The connector's logon service, installed and removed as the user with no admin rights (docs/connector.md "The connector
 * service", proof 8). One entry per installation, named after a short hash of the connector's folder:
 *
 * - Windows: a scheduled task with an At log on trigger for the current user, made with Register-ScheduledTask. It
 *   starts `conhost.exe --headless`, so no window opens. `schtasks /sc onlogon` is refused without admin (proof 8).
 *   Repeating triggers, 20 seconds apart, start a service that died again while the user is logged on.
 * - macOS: a LaunchAgent in ~/Library/LaunchAgents, loaded into the user's GUI session.
 * - Linux: a systemd user unit; where the user has no systemd session, an XDG autostart file (which restarts nothing).
 *
 * A service that ends without being asked to is started again; `conclave stop` and a removal leave a mark
 * (run/stopped.json) that keeps it stopped (docs/connector.md, Restarts).
 *
 * Every system command goes through `exec`, so tests can check them on any platform. Nothing here needs a key.
 */
import { join, dirname, posix, win32 } from 'node:path';
import { homedir as osHome, userInfo } from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { atomicWrite, pathKey, readJson, confDir } from './paths.mjs';
import { namedNode } from './named.mjs';
import { alive } from './run.mjs';
import { stableNode } from './shim.mjs';
import { lockHolder, killTree } from './processes.mjs';

export const serviceId = (home) => createHash('sha256').update(pathKey(home)).digest('hex').slice(0, 8);
const POWERSHELL = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const CONHOST = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'conhost.exe');
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sysq = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
// A path setting such as WorkingDirectory= takes the rest of the line as it is: no quotes (systemd refuses a quoted one as
// not absolute), only `%` doubled so it is not read as a specifier. Spaces need nothing.
const syspath = (s) => String(s).replace(/%/g, '%%');
const deskq = (s) => `"${String(s).replace(/[\\"`$]/g, (c) => `\\${c}`)}"`;

/** Where the entry lives on each platform (`target` is what the manifest records), and its name. */
export function servicePlace(home, { platform = process.platform, userHome = osHome(), systemd = true } = {}) {
  const id = serviceId(home);
  if (platform === 'win32') {
    // The installation in the default connector folder (~/.config/conclave of the account, never a CONCLAVE_HOME override: a second installation under its own folder must not take over this one's task) is the PC's one connector: its task is plainly "Conclave connector" (an older build
    // named every task with an id, and that name is the `legacy` one, removed when the new one is registered). Another folder keeps the id.
    const plain = win32.resolve(home).toLowerCase() === win32.resolve(userHome, '.config', 'conclave').toLowerCase();
    const name = plain ? 'Conclave connector' : `Conclave connector ${id}`;
    return { kind: 'scheduled_task', name, legacy: plain ? `Conclave connector ${id}` : null, target: `task:\\${name}` };
  }
  if (platform === 'darwin') { const label = `com.conclave.connector.${id}`; return { kind: 'launch_agent', name: label, target: join(userHome, 'Library', 'LaunchAgents', `${label}.plist`) }; }
  if (systemd) return { kind: 'systemd_user', name: `conclave-connector-${id}.service`, target: join(userHome, '.config', 'systemd', 'user', `conclave-connector-${id}.service`) };
  return { kind: 'xdg_autostart', name: `conclave-connector-${id}.desktop`, target: join(userHome, '.config', 'autostart', `conclave-connector-${id}.desktop`) };
}

/** Every place the manifest may record a service entry at, for this installation. */
export const serviceTargets = (home, o = {}) => [...new Set([true, false].flatMap((systemd) => { const p = servicePlace(home, { ...o, systemd }); return [p.target, p.legacy ? `task:\\${p.legacy}` : null]; }).filter(Boolean))];

/**
 * The mark of a deliberate stop (`conclave stop`, a removal). While it is there a supervisor that starts ends at once, and one
 * that is signalled ends as asked; `conclave start` and `conclave service install` take it away.
 */
export const stopMarkerPath = (home) => join(home, 'run', 'stopped.json');
export const isStopped = (home) => existsSync(stopMarkerPath(home));
function markStopped(home, at = Date.now()) { mkdirSync(dirname(stopMarkerPath(home)), { recursive: true }); atomicWrite(stopMarkerPath(home), JSON.stringify({ at }) + '\n'); }
const clearStopped = (home) => rmSync(stopMarkerPath(home), { force: true });

/** How long a process that was asked to stop gets before it is ended: the worker by itself and its supervisor, and (on Linux) whatever systemd still finds in the service. */
export const STOP_GRACE_MS = 10_000;

/** The supervisor's exit codes. `STOPPED`: the connector is meant to stay stopped (systemd does not start it again). `UNASKED`: a signal nobody asked for through the connector ended it, so the service manager starts it again. */
export const STOPPED = 78, UNASKED = 79;

/** The file or script each platform needs, and the commands that install, remove and query it. Pure. */
export function serviceSpec(home, { platform = process.platform, node = stableNode(process.execPath, { platform }), userHome = osHome(), uid = process.getuid?.() ?? 0, systemd = true } = {}) {
  const place = servicePlace(home, { platform, userHome, systemd });
  // The launcher path in the platform's own form (this also keeps the generated files right when built elsewhere).
  const launcher = (platform === 'win32' ? win32 : posix).join(home, 'conclave.mjs');
  if (platform === 'win32') {
    const args = `--headless "${node}" "${launcher}" service run`;
    const me = '([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)';
    const register = [
      "$ErrorActionPreference = 'Stop'",
      `$a = New-ScheduledTaskAction -Execute ${psq(CONHOST)} -Argument ${psq(args)} -WorkingDirectory ${psq(home)}`,
      `$t = New-ScheduledTaskTrigger -AtLogOn -User ${me}`,
      // A logon trigger's repetition only starts at the next logon, so a second, time trigger repeats from the moment the task is
      // registered (once, every REVIVE_INTERVAL_MIN, no end). It brings a killed service back without a logon.
      `$t.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes ${REVIVE_INTERVAL_MIN})).Repetition`,
      `$r = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes ${REVIVE_INTERVAL_MIN})`,
      // A repetition is a minute at the shortest, so more of them, started 20 seconds apart, bring a dead service back sooner.
      ...REVIVE_OFFSETS_S.map((s, i) => `$r${i + 2} = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(${s}) -RepetitionInterval (New-TimeSpan -Minutes ${REVIVE_INTERVAL_MIN})`),
      `$p = New-ScheduledTaskPrincipal -UserId ${me} -LogonType Interactive -RunLevel Limited`,
      // Restart-on-failure covers a start that fails; a service that dies later comes back through the repeating trigger above.
      `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount ${RESTART_COUNT} -RestartInterval (New-TimeSpan -Minutes ${RESTART_INTERVAL_MIN})`,
      `Register-ScheduledTask -TaskName ${psq(place.name)} -TaskPath '\\' -Action $a -Trigger @($t, $r${REVIVE_OFFSETS_S.map((_, i) => `, $r${i + 2}`).join('')}) -Principal $p -Settings $s -Description 'Conclave connector: checks in with the hub, runs transfers and approved updates.' -Force | Out-Null`,
      // The task of an older build (named with an id) goes once the new one is registered, so there is never a second one. It is only
      // unregistered, not stopped: this script may run inside the service that task started, and stopping it would end this very command.
      ...(place.legacy ? [`$o = Get-ScheduledTask -TaskName ${psq(place.legacy)} -TaskPath '\\' -ErrorAction SilentlyContinue; if ($o) { Unregister-ScheduledTask -TaskName ${psq(place.legacy)} -TaskPath '\\' -Confirm:$false }`] : []),
    ];
    const install = [...register, `Start-ScheduledTask -TaskName ${psq(place.name)} -TaskPath '\\'`].join('; ');
    const drop = (n, v) => [
      `$${v} = Get-ScheduledTask -TaskName ${psq(n)} -TaskPath '\\' -ErrorAction SilentlyContinue`,
      `if ($${v}) { Stop-ScheduledTask -TaskName ${psq(n)} -TaskPath '\\' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName ${psq(n)} -TaskPath '\\' -Confirm:$false }`,
    ];
    const remove = [...drop(place.name, 't'), ...(place.legacy ? drop(place.legacy, 'o') : [])].join('; ');
    // Stop leaves the task registered but disabled, so no trigger starts it; start enables it and runs it again.
    const names = [place.name, ...(place.legacy ? [place.legacy] : [])];
    const each = (does) => ["$ErrorActionPreference = 'Stop'", ...names.map((n, i) => `$s${i} = Get-ScheduledTask -TaskName ${psq(n)} -TaskPath '\\' -ErrorAction SilentlyContinue; if ($s${i}) { ${does.map((d) => `${d} -TaskName ${psq(n)} -TaskPath '\\' | Out-Null`).join('; ')} }`)].join('; ');
    const probe = (n, v) => `$${v} = Get-ScheduledTask -TaskName ${psq(n)} -TaskPath '\\' -ErrorAction SilentlyContinue`;
    const status = `${probe(place.name, 't')}; ${place.legacy ? `if (-not $t) { ${probe(place.legacy, 't')} }; ` : ''}if ($t) { [string]$t.State } else { 'absent' }`;
    const ps = (s) => [POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')], s];
    return { place, file: null, install: [ps(install)], register: ps(register.join('; ')), remove: [ps(remove)], stop: [ps(each(['Disable-ScheduledTask', 'Stop-ScheduledTask']))], start: [ps(each(['Enable-ScheduledTask', 'Start-ScheduledTask']))], status: ps(status) };
  }
  if (platform === 'darwin') {
    const file = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(place.name)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(node)}</string><string>${xml(launcher)}</string><string>service</string><string>run</string></array>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
    const dom = `gui/${uid}`;
    const one = `${dom}/${place.name}`;
    // `disable` outlives a logout, so a stopped agent is not loaded again at the next login; `enable` undoes it.
    const bootout = ['launchctl', ['bootout', one], null, true], enable = ['launchctl', ['enable', one], null, true];
    return { place, file, install: [bootout, enable, ['launchctl', ['bootstrap', dom, place.target]]], remove: [bootout, enable],
      stop: [['launchctl', ['disable', one]], bootout], start: [enable, ['launchctl', ['bootstrap', dom, place.target], null, true], ['launchctl', ['kickstart', one]]], status: ['launchctl', ['print', one]] };
  }
  if (systemd) {
    const file = `[Unit]
Description=Conclave connector (checks in with the hub, runs transfers and approved updates)

[Service]
ExecStart=${sysq(node)} ${sysq(launcher)} service run
WorkingDirectory=${syspath(home)}
Restart=always
RestartSec=10
TimeoutStopSec=${STOP_GRACE_MS / 1000}
RestartPreventExitStatus=${STOPPED}
SuccessExitStatus=${STOPPED} ${UNASKED}

[Install]
WantedBy=default.target
`;
    return { place, file, install: [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', place.name]]], remove: [['systemctl', ['--user', 'disable', '--now', place.name], null, true]], after_remove: [['systemctl', ['--user', 'daemon-reload'], null, true]],
      stop: [['systemctl', ['--user', 'stop', place.name]]], start: [['systemctl', ['--user', 'start', place.name]]], status: ['systemctl', ['--user', 'is-active', place.name]] };
  }
  const file = `[Desktop Entry]
Type=Application
Name=Conclave connector
Comment=Checks in with the hub, runs transfers and approved updates
Exec=${deskq(node)} ${deskq(launcher)} service run
NoDisplay=true
X-GNOME-Autostart-enabled=true
`;
  return { place, file, install: [], remove: [], stop: [], start: [], status: null, start_now: [node, [launcher, 'service', 'run']] };
}

/** The default `exec`: runs a command with no shell, 60 s at most. */
export const execDefault = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true }); return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error.message) : '') }; };

/** True if this Linux user has a systemd user session. */
export const hasSystemd = (exec = execDefault) => exec('systemctl', ['--user', 'show-environment']).status === 0;

/** How often, and how many times, Task Scheduler starts a Windows service again after it failed (the shortest interval it allows is a minute). */
export const RESTART_COUNT = 999, RESTART_INTERVAL_MIN = 1;
/**
 * How often the logon trigger fires again while the user stays logged on. This is what brings back a service that
 * died: Task Scheduler's restart-on-failure does not fire for it, because `conhost.exe --headless` ends with 0 when node
 * is killed, and a repetition does not depend on any exit code. While the service runs, the repeat is a no-op
 * (`-MultipleInstances IgnoreNew`, and the supervisor's own lock stops a second one at once). After `service remove`
 * the task is gone; after a logoff an interactive task does not run.
 */
export const REVIVE_INTERVAL_MIN = 1;
/** The further time triggers, by their start in seconds after the first one: with them, the longest wait for a start is 20 seconds. */
export const REVIVE_OFFSETS_S = [20, 40];

/** The supervisor's lock (its process id and start time), so a second one stops and `remove` can stop the one running. */
export const servicePidPath = (home) => join(home, 'run', 'service.json');
/** The worker's lock: one worker per installation (worker.mjs). */
export const workerLockPath = (home) => join(home, 'run', 'worker.json');

/**
 * Linger (Linux): with it a user's systemd instance runs without a login session, so the service starts at boot and survives a
 * logout. A headless PC (a container, a server, `su` or ssh once) has no session, so without it there is no user bus and the
 * service cannot be enabled at all. `'yes'`, `'no'`, or null when it cannot be told.
 */
export const lingerOf = (user, exec = execDefault) => { const r = exec('loginctl', ['show-user', user, '--property=Linger', '--value']); if (r.status !== 0) return null; const v = r.stdout.trim().toLowerCase(); return v === 'yes' ? 'yes' : v === 'no' ? 'no' : null; };
/** What a user may be told to run as root when linger cannot be turned on without it. */
export const lingerCommand = (user) => `loginctl enable-linger ${user}`;
const userName = () => { try { return userInfo().username; } catch { return process.env.USER ?? 'the-user'; } };

/** Points this process at the user's systemd bus where there is one (a shell from `su` has no variable for it). */
function userBus({ uid = process.getuid?.() ?? 0, env = process.env, exists = existsSync } = {}) {
  const d = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  if (!exists(posix.join(d, 'bus'))) return false;
  env.XDG_RUNTIME_DIR = d; env.DBUS_SESSION_BUS_ADDRESS ||= `unix:path=${posix.join(d, 'bus')}`;
  return true;
}

/**
 * A PC with no login session has no `/run/user/<uid>`, so `systemctl --user` has no bus. Turns linger on (a user may do it for
 * themself where polkit allows it), waits for the user's systemd to come up and points this process at its bus. Returns
 * `{systemd, linger, command?}`: `linger` is `'yes'` (already on), `'enabled'` (turned on here), `'needs_root'` (it could not be
 * turned on: `command` is the one line for root to run) or null (not told). With no user bus after that, `systemd` is false.
 */
export function prepareUserSystemd({ exec = execDefault, uid = process.getuid?.() ?? 0, user = userName(), env = process.env, exists = existsSync, sleep = (ms) => { const t = Date.now(); while (Date.now() - t < ms) { /* wait */ } }, waitMs = 5000 } = {}) {
  const bus = () => userBus({ uid, env, exists });
  let linger = lingerOf(user, exec), command;
  if (linger === 'no') {
    const r = exec('loginctl', ['enable-linger', user]);
    if (r.status === 0) linger = 'enabled'; else { linger = 'needs_root'; command = lingerCommand(user); }
  }
  bus();
  let up = hasSystemd(exec);
  for (let t = 0; !up && linger === 'enabled' && t < waitMs; t += 250) { sleep(250); bus(); up = hasSystemd(exec); }
  return { systemd: up, linger, ...(command ? { command } : {}) };
}

/** Windows: the service starts the named copy of Node (named.mjs), so Task Manager reads conclave-connector.exe. A caller's own `node` is kept. */
const withNamed = (home, o, platform) => (platform === 'win32' && !o.node && o.named !== false ? { ...o, node: namedNode(home, stableNode(process.execPath, { platform }), { platform }) } : o);

/** Installs (or replaces) the logon entry and starts it. `{ok, place, linger?, command?}` or `{ok: false, reason, detail}`. */
export function installService(home, o = {}) {
  const exec = o.exec ?? execDefault;
  const platform = o.platform ?? process.platform;
  let prep = null;
  if (platform === 'linux' && o.systemd === undefined) prep = prepareUserSystemd({ exec, ...(o.prepare ?? {}) });
  const systemd = platform === 'linux' ? (o.systemd ?? prep.systemd) : true;
  const spec = serviceSpec(home, { ...withNamed(home, o, platform), platform, systemd });
  clearStopped(home); // installing asks for it to run
  if (spec.file !== null) atomicWrite(spec.place.target, spec.file);
  for (const [cmd, args, , optional] of spec.install) {
    const r = exec(cmd, args);
    if (r.status !== 0 && !optional) return { ok: false, reason: 'service_install_failed', detail: firstLine(r.stderr || r.stdout), place: spec.place };
  }
  if (spec.start_now && !o.noStart) (o.spawnDetached ?? spawnDetached)(...spec.start_now);
  if (spec.register) markDefinition(home, spec);
  return { ok: true, place: spec.place, ...(prep && systemd ? { linger: prep.linger, ...(prep.command ? { command: prep.command } : {}) } : {}), ...(prep && !systemd ? { no_systemd: true, linger: prep.linger, ...(prep.command ? { command: prep.command } : {}) } : {}) };
}

export const REFRESH_RETRY_MS = 3600_000;
const definitionPath = (home) => join(home, 'run', 'service-task.json');
const definitionHash = (spec) => createHash('sha256').update(spec.register[2]).digest('hex');
function markDefinition(home, spec) { try { mkdirSync(dirname(definitionPath(home)), { recursive: true }); writeFileSync(definitionPath(home), JSON.stringify({ sha256: definitionHash(spec) })); } catch { /* the next start tries again */ } }

/**
 * When the service's definition is not the one this build makes (an update leaves the old one in place), puts the current one
 * there without starting or stopping anything: Windows registers the task again, Linux rewrites the systemd unit and reloads
 * the user's systemd. `{changed}`, plus `error` if it could not. macOS, an autostart file, a PC with no service and a stopped
 * connector: no change.
 */
export function refreshService(home, o = {}) {
  const platform = o.platform ?? process.platform;
  if (isStopped(home)) return { changed: false };
  if (platform === 'linux') return refreshUnit(home, o);
  if (platform !== 'win32') return { changed: false };
  const spec = serviceSpec(home, { ...withNamed(home, o, platform), platform });
  const sha = definitionHash(spec), mark = readJson(definitionPath(home), null), now = (o.now ?? Date.now)();
  if (mark?.sha256 === sha) return { changed: false };
  // A registration that failed is not tried again for an hour: each minute's revive runs this, and it must cost nothing.
  if (mark?.failed_sha256 === sha && now - (mark.failed_at ?? 0) < REFRESH_RETRY_MS) return { changed: false };
  if (!serviceStatus(home, o).installed) return { changed: false };
  const exec = o.exec ?? execDefault;
  const r = exec(spec.register[0], spec.register[1]);
  if (r.status !== 0) {
    const error = firstLine(r.stderr || r.stdout) || 'the task could not be registered';
    try { mkdirSync(dirname(definitionPath(home)), { recursive: true }); writeFileSync(definitionPath(home), JSON.stringify({ failed_sha256: sha, failed_at: now, error })); } catch { /* tried again at the next start */ }
    return { changed: false, error };
  }
  markDefinition(home, spec);
  return { changed: true };
}

/** The Node program a unit's ExecStart= names, or null. */
const unitNode = (text) => /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(text)?.[1].replace(/\\(.)/g, '$1').replace(/%%/g, '%') ?? null;

/** Linux: writes the unit file when it is not this build's, and reloads the user's systemd so it uses it. The Node the unit starts stays, while that file exists. */
function refreshUnit(home, o) {
  const at = { ...o, platform: 'linux', systemd: true };
  const old = readServiceFile(servicePlace(home, at).target);
  if (old === null) return { changed: false };
  const kept = unitNode(old);
  const spec = serviceSpec(home, { ...at, ...(kept && (o.exists ?? existsSync)(kept) ? { node: kept } : {}) });
  const sha = createHash('sha256').update(spec.file).digest('hex'), mark = readJson(definitionPath(home), null), now = (o.now ?? Date.now)();
  const failed = mark?.failed_sha256 === sha;
  if (old === spec.file && !failed) return { changed: false };
  // A reload that failed is not tried again for an hour, like a Windows registration.
  if (failed && now - (mark.failed_at ?? 0) < REFRESH_RETRY_MS) return { changed: false };
  let error = '';
  try {
    if (old !== spec.file) atomicWrite(spec.place.target, spec.file);
    const r = (o.exec ?? execDefault)('systemctl', ['--user', 'daemon-reload']);
    if (r.status !== 0) error = firstLine(r.stderr || r.stdout) || 'systemd could not be reloaded';
  } catch (e) { error = firstLine(e.message) || 'the unit file could not be written'; }
  try { mkdirSync(dirname(definitionPath(home)), { recursive: true }); writeFileSync(definitionPath(home), JSON.stringify(error ? { failed_sha256: sha, failed_at: now, error } : { sha256: sha })); } catch { /* the next start tries again */ }
  return error ? { changed: false, error } : { changed: true };
}

/**
 * Ends the supervisor and then the worker their locks name, only while a lock still names that very process (same id and start
 * time), never a process that reused the id. The supervisor gets a plain stop (its own tree may include the process calling
 * this); `endWorker` ends the worker, by default the same way. A lock is removed only once its holder is gone or was ended
 * here, so `noKill` never frees a live worker's lock.
 */
function endRunning(home, o, endWorker) {
  const plain = o.kill ?? ((pid) => { try { process.kill(pid); } catch { /* already gone */ } });
  for (const [p, stop] of [[servicePidPath(home), plain], [workerLockPath(home), endWorker ?? plain]]) {
    const h = lockHolder(p, o.lockDeps);
    if (h && h.pid !== process.pid && !o.noKill) stop(h.pid);
    if (!h || (h.pid !== process.pid && !o.noKill)) rmSync(p, { force: true });
  }
}

/** The installed entry's spec, or null. */
function installedSpec(home, o, platform) {
  if (!serviceStatus(home, o).installed) return null;
  const systemd = platform !== 'linux' || existsSync(servicePlace(home, { ...o, platform, systemd: true }).target);
  return serviceSpec(home, { ...o, platform, systemd });
}

/**
 * `conclave stop`: the connector ends and stays ended, past a restart of the computer, until `startService` or an install.
 * `{ok: true, installed, detail?}` (`detail`: what the service manager said when it refused or did not answer; the mark holds
 * all the same), or `{ok: false, reason: 'not_installed'}` when there is no entry and nothing runs.
 */
export function stopService(home, o = {}) {
  const exec = o.exec ?? execDefault;
  const platform = o.platform ?? process.platform;
  if (platform === 'linux' && !o.exec) userBus();
  const spec = installedSpec(home, o, platform);
  if (!spec && !lockHolder(servicePidPath(home), o.lockDeps) && !lockHolder(workerLockPath(home), o.lockDeps)) return { ok: false, reason: 'not_installed' };
  // A unit from an older build would start a stopped connector again and again, so it is brought up to date first. (A Windows
  // task is disabled below, and brought up to date when the service next runs.)
  if (spec && platform === 'linux') refreshService(home, o);
  markStopped(home);
  let detail;
  for (const [cmd, args, , optional] of spec?.stop ?? []) {
    const r = exec(cmd, args);
    if (r.status !== 0 && !optional) detail ??= firstLine(r.stderr || r.stdout) || 'the service manager did not answer';
  }
  endRunning(home, o);
  return { ok: true, installed: !!spec, ...(detail ? { detail } : {}) };
}

/** `conclave start`: takes the stop mark away and starts the installed service. `{ok: true}`, or `{ok: false, reason, detail?}`. */
export function startService(home, o = {}) {
  const exec = o.exec ?? execDefault;
  const platform = o.platform ?? process.platform;
  if (platform === 'linux' && !o.exec) userBus();
  const spec = installedSpec(home, o, platform);
  if (!spec) return { ok: false, reason: 'not_installed' };
  clearStopped(home);
  for (const [cmd, args, , optional] of spec.start) {
    const r = exec(cmd, args);
    if (r.status !== 0 && !optional) return { ok: false, reason: 'service_start_failed', detail: firstLine(r.stderr || r.stdout) };
  }
  if (spec.start_now && !o.noStart) (o.spawnDetached ?? spawnDetached)(...spec.start_now);
  return { ok: true };
}

/** Removes the logon entry and stops the service it started. Safe when nothing is installed. */
export function removeService(home, o = {}) {
  const exec = o.exec ?? execDefault;
  const platform = o.platform ?? process.platform;
  const removed = [];
  // Marked first, so a service manager that starts again what is signalled here finds it is meant to stay stopped.
  if (existsSync(dirname(stopMarkerPath(home)))) { try { markStopped(home); } catch { /* the entry is removed all the same */ } }
  for (const systemd of platform === 'linux' ? [true, false] : [true]) {
    const spec = serviceSpec(home, { ...o, platform, systemd });
    if (platform === 'linux' && systemd && !existsSync(spec.place.target)) continue;
    for (const [cmd, args] of spec.remove) exec(cmd, args);
    if (spec.file !== null && existsSync(spec.place.target)) { rmSync(spec.place.target, { force: true }); }
    for (const [cmd, args] of spec.after_remove ?? []) exec(cmd, args);
    removed.push(spec.place);
  }
  // The supervisor first, so it does not start the worker again, then the worker's whole tree.
  endRunning(home, o, o.killTree ?? killTree);
  return { ok: true, removed };
}

/** The last successful check-in, written by the worker (run/checkin.json: when, which hub), so `conclave service status` can say whether the connector really reaches a hub. */
export const checkInPath = (home) => join(home, 'run', 'checkin.json');
/** No successful check-in for this long: the status says so plainly, and the worker restarts itself (worker.mjs, the watchdog). */
export const STALE_CHECK_IN_MS = 10 * 60_000;
/** `at`: the last check-in the hub answered 200 (null if none); `refusedAt`: when the hub last refused the key (suspended PC, revoked key), if its latest answer was that. */
export function recordCheckIn(home, hubId, at = Date.now(), refusedAt = null) {
  try { mkdirSync(dirname(checkInPath(home)), { recursive: true }); atomicWrite(checkInPath(home), JSON.stringify({ at, refused_at: refusedAt, hub_id: hubId ?? null })); } catch { /* the status then shows no time */ }
}
export function lastCheckIn(home) {
  const j = readJson(checkInPath(home), null);
  const at = j && Number.isFinite(j.at) ? j.at : null, refusedAt = j && Number.isFinite(j.refused_at) ? j.refused_at : null;
  return at === null && refusedAt === null ? null : { at, refused_at: refusedAt, hub_id: j.hub_id ?? null };
}
const ago = (ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 1 ? 'under a minute ago' : m < 120 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
/** The status line's check-in part: the time, and plainly when the service runs but no hub has been reached for a while. */
export function checkInLine(running, last, now = Date.now()) {
  if (!last) return running ? 'no check-in recorded yet' : 'no check-in recorded';
  // The hub answers but refuses the key (a suspended PC, a revoked key): a normal state, not a lost connection, and a restart would not change it.
  if (last.refused_at && (last.at === null || last.refused_at >= last.at)) return `the hub refused the key (PC suspended or key revoked) ${ago(now - last.refused_at)}${last.at === null ? '' : `; last check-in ${ago(now - last.at)}`}`;
  const age = now - last.at;
  return running && age > STALE_CHECK_IN_MS ? `STALE: running, but the last check-in with a hub was ${ago(age)}; the connector is not reaching the hub` : `last check-in ${ago(age)}`;
}

/** `installed` / `absent`, and whether the service's supervisor is running now. `last_check_in` is when a worker last reached a hub. */
export function serviceStatus(home, o = {}) {
  const exec = o.exec ?? execDefault;
  const platform = o.platform ?? process.platform;
  const s = readJson(servicePidPath(home), null);
  const running = !!(s && alive(s.pid));
  const pids = { service: lockHolder(servicePidPath(home), o.lockDeps)?.pid ?? null, worker: lockHolder(workerLockPath(home), o.lockDeps)?.pid ?? null };
  for (const systemd of platform === 'linux' ? [true, false] : [true]) {
    const spec = serviceSpec(home, { ...o, platform, systemd });
    if (platform === 'win32') {
      const r = exec(spec.status[0], spec.status[1]);
      const st = firstLine(r.stdout);
      return { installed: r.status === 0 && st !== '' && st !== 'absent', stopped: isStopped(home), state: st || null, running, pids, place: spec.place, last_check_in: lastCheckIn(home) };
    }
    if (existsSync(spec.place.target)) return { installed: true, stopped: isStopped(home), state: null, running, pids, place: spec.place, last_check_in: lastCheckIn(home) };
  }
  return { installed: false, stopped: isStopped(home), state: null, running, pids, place: servicePlace(home, { ...o, platform }), last_check_in: lastCheckIn(home) };
}

function spawnDetached(cmd, args) { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
const firstLine = (s) => String(s ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
export const readServiceFile = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
