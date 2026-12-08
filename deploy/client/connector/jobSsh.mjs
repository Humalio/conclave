/** SSH for disposable jobs through an exact, locally approved OpenSSH alias. */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { atomicWrite, readJson, sha256, withLock } from './paths.mjs';

export const SSH_TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const MAX_JOB_SSH_CALLS = 16;
const pathFor = home => join(home, 'job-ssh.json');
const readTargets = home => {
  const values = readJson(pathFor(home), []);
  return Array.isArray(values) ? values : [];
};
const execute = promisify(execFile);
const flags = [
  '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'IdentityAgent=none',
  '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
  '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
  '-o', 'PermitLocalCommand=no', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none',
  '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
];

const runSsh = (args, timeout) => {
  if (timeout === undefined) return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const capture = stream => {
      const chunks = [];
      let remaining = 64 * 1024;
      stream.on('data', chunk => {
        if (!remaining) return;
        const kept = chunk.subarray(0, remaining);
        chunks.push(kept);
        remaining -= kept.length;
      });
      return () => Buffer.concat(chunks).toString('utf8');
    };
    const stdout = capture(child.stdout), stderr = capture(child.stderr);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const result = { stdout: stdout(), stderr: stderr() };
      if (code === 0) resolve(result);
      else reject(Object.assign(new Error('SSH command exited'), { code, signal, ...result }));
    });
  });
  const pending = execute('ssh', args, { timeout, maxBuffer: 64 * 1024, windowsHide: true });
  pending.child.stdin?.on('error', () => {});
  pending.child.stdin?.end();
  return pending;
};
async function inspect(alias, run) {
  if (!SSH_TARGET.test(String(alias ?? ''))) return null;
  try {
    const { stdout } = await run(['-G', ...flags, '--', alias], 5000);
    const host = /^hostname (\S+)$/m.exec(stdout)?.[1];
    const user = /^user (\S+)$/m.exec(stdout)?.[1];
    const port = /^port (\d+)$/m.exec(stdout)?.[1];
    if (!host || !user || !port) return null;
    return { alias, host, user, port, digest: sha256(stdout.replace(/\r\n/g, '\n')) };
  } catch { return null; }
}

export const jobSshTargets = (home, hub) => readTargets(home).filter(entry => entry.hub === hub).map(({ alias, host, user, port }) => ({ alias, host, user, port }));
export const describeJobSshTarget = (alias, run = runSsh) => inspect(alias, run);
export async function allowJobSshTarget(home, alias, digest, hub, run = runSsh) {
  const target = await inspect(alias, run);
  if (!hub || !target || target.digest !== digest) return false;
  withLock(pathFor(home), () => {
    const entries = readTargets(home).filter(entry => entry.alias !== alias || entry.hub !== hub);
    atomicWrite(pathFor(home), JSON.stringify([...entries, { ...target, hub, revision: randomBytes(16).toString('hex') }]), true);
  });
  return true;
}
export function revokeJobSshTarget(home, alias, hub) {
  return withLock(pathFor(home), () => {
    const current = readTargets(home);
    const next = current.filter(entry => entry.alias !== alias || entry.hub !== hub);
    if (next.length === current.length) return false;
    atomicWrite(pathFor(home), JSON.stringify(next), true);
    return true;
  });
}
function problem(error) {
  const diagnostic = String(error?.stderr ?? '');
  if (error?.code === 'ENOENT') return 'ssh_client_missing';
  if (/host key verification failed|remote host identification has changed|no .*host key is known/i.test(diagnostic)) return 'ssh_host_untrusted';
  if (/permission denied|authentication failed/i.test(diagnostic)) return 'ssh_login_failed';
  return 'ssh_unreachable';
}
async function resolveGrant(home, alias, hub, run) {
  if (!SSH_TARGET.test(String(alias ?? ''))) return { problem: 'ssh_approval_required' };
  const entry = readTargets(home).find(target => target.alias === alias && target.hub === hub);
  if (!entry) return { problem: 'ssh_approval_required' };
  const current = await inspect(alias, run);
  if (!current) return { problem: 'ssh_client_missing' };
  if (current.digest !== entry.digest || !readTargets(home).some(target => target.alias === alias && target.hub === hub && target.revision === entry.revision))
    return { problem: 'ssh_approval_required' };
  return { grant: { home, alias, hub, digest: entry.digest, revision: entry.revision } };
}
export async function preflightJobSsh(home, alias, hub, run = runSsh) {
  const approved = await resolveGrant(home, alias, hub, run);
  if (!approved.grant) return approved;
  try {
    await run([...flags, '--', alias, 'exit 0'], 8000);
    return approved;
  } catch (error) { return { problem: problem(error) }; }
}
export async function runJobSsh(grant, command, run = runSsh, beforeExecute) {
  if (typeof command !== 'string' || !command.trim() || command.trimStart().startsWith('-') || command.length > 2000 || command.includes('\0'))
    return { error: 'Provide a remote command of at most 2,000 characters.' };
  const current = await resolveGrant(grant.home, grant.alias, grant.hub, run);
  if (current.grant?.digest !== grant.digest || current.grant?.revision !== grant.revision) return { error: 'The PC’s SSH approval changed. Stop and ask the operator.' };
  try { beforeExecute?.(); }
  catch (error) {
    return { error: error.reason === 'ssh_outcome_unknown'
      ? 'An earlier SSH command may have run. Verify the remote state before sending another work command.'
      : 'Could not record this SSH attempt. Check the server before retrying.' };
  }
  try {
    const { stdout, stderr } = await run([...flags, '--', grant.alias, command]);
    return { exit: 0, stdout: String(stdout).slice(0, 4000), stderr: String(stderr).slice(0, 1000) };
  } catch (error) {
    if (!Number.isInteger(error.code) || error.code === 255) return { error: 'SSH did not complete. Confirm the connection and job state before retrying.' };
    return { exit: error.code, stdout: String(error.stdout ?? '').slice(0, 4000), stderr: String(error.stderr ?? '').slice(0, 1000) };
  }
}

const attemptPurpose = ['work', 'verify'];
const attemptOutcome = ['pending', 'passed', 'failed', 'unknown'];

function readAttempts(receipt) {
  const entries = readJson(receipt);
  if (entries === undefined) return [];
  return Array.isArray(entries) && entries.length <= MAX_JOB_SSH_CALLS && entries.every(entry =>
    attemptPurpose.includes(entry?.purpose) && attemptOutcome.includes(entry?.outcome)) ? entries : null;
}

/** Record each attempt before invoking SSH. The receipt contains neither commands nor their output. */
export function beginJobSshAttempt(receipt, purpose) {
  return withLock(receipt, () => {
    const entries = readAttempts(receipt);
    if (!attemptPurpose.includes(purpose) || !entries || entries.length >= MAX_JOB_SSH_CALLS || entries.some(entry => entry.outcome === 'pending'))
      throw new Error('The previous SSH attempt is unresolved or the command limit was reached.');
    const lastUnknown = entries.findLastIndex(entry => entry.outcome === 'unknown');
    if (purpose === 'work' && lastUnknown >= 0 && !entries.slice(lastUnknown + 1).some(entry => entry.purpose === 'verify' && entry.outcome === 'passed'))
      throw Object.assign(new Error('The remote state needs to be verified.'), { reason: 'ssh_outcome_unknown' });
    atomicWrite(receipt, JSON.stringify([...entries, { purpose, outcome: 'pending' }]), true);
    return entries.length;
  });
}

export function finishJobSshAttempt(receipt, attempt, result) {
  return withLock(receipt, () => {
    const entries = readAttempts(receipt);
    if (entries?.[attempt]?.outcome !== 'pending') throw new Error('The SSH attempt could not be matched to its record.');
    entries[attempt].outcome = result.exit === 0 ? 'passed' : Number.isInteger(result.exit) ? 'failed' : 'unknown';
    atomicWrite(receipt, JSON.stringify(entries), true);
  });
}

/** A later work command invalidates verification. An interrupted or unreadable older marker is uncertain. */
export function readJobSshEvidence(receipt) {
  if (!receipt) return null;
  const entries = readAttempts(receipt);
  if (!entries) return { attempted: 1, failed: 0, unknown: 1, verification: 'unknown' };
  const last = entries.at(-1);
  if (!last) return null;
  return { attempted: entries.length, failed: entries.filter(entry => entry.outcome === 'failed').length,
    unknown: entries.filter(entry => entry.outcome === 'unknown' || entry.outcome === 'pending').length,
    verification: last.purpose === 'work' ? 'not_run' : last.outcome === 'pending' ? 'unknown' : last.outcome };
}
