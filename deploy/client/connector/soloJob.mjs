import { lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { answerOnly } from './answerOnly.mjs';
import { runFileAgent, runFileTeam } from './fileJobAgent.mjs';
import { applyJobPatch } from './soloApplyProject.mjs';
import { approvedProjectSource, preflightFolder, requestedProjectPath } from './soloJobSource.mjs';
import { checkRetainedFiles, cleanJobOutputs, describeJobOutputs, inspectJobOutputs } from './soloJobOutputs.mjs';
import { resolveWorkDestination, sameDirectory } from './destinations.mjs';
import { clientProgram } from './entries.mjs';
import { atomicWrite, folderIdentity, readJson, sha256, withLock } from './paths.mjs';
import { preferences } from './uninstall.mjs';
import { runEnvironment } from './wake.mjs';
import { dropResult } from './outbox.mjs';
import { preflightJobSsh } from './jobSsh.mjs';

const failed = problem => ({ state: 'failed', result: { problem } });
const clean = { state: 'done', result: null };
function absent(path) {
  try { lstatSync(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

/** Run one disposable job. Its journal never contains the brief, answer or file contents. */
export async function runSoloJob({ home, hubKey, plan, orderId, signal, program = clientProgram, run = answerOnly, fileAgent = runFileAgent, fileTeam = runFileTeam, sshPreflight = preflightJobSsh, allowCleanup = () => preferences(home).remote_cleanup }) {
  if (!/^job_[A-Za-z0-9_-]{12,40}$/.test(String(plan?.job_id))) return failed('workspace_changed');
  const record = join(home, 'solo-jobs', sha256(hubKey).slice(0, 32), plan.job_id + '.json');
  const scratch = join(dirname(record), plan.job_id + '.scratch');
  const save = state => atomicWrite(record, JSON.stringify(state), true);
  const finish = prior => {
    if (prior.startOrder) dropResult(home, hubKey, prior.startOrder);
    save({ phase: 'clean' });
    return clean;
  };
  try {
    const prior = readJson(record);
    if (plan.operation === 'solo_cleanup') {
      if (!allowCleanup()) return failed('cleanup_off');
      if (!prior) return failed('workspace_changed');
      if (prior.phase === 'clean') return clean;
      if (!absent(scratch)) {
        if (!sameDirectory(scratch, prior.scratchIdentity)) return failed('workspace_changed');
        rmSync(scratch, { recursive: true });
      }
      if (plan.apply_project && !prior.applyPlan && !prior.applied) return failed('apply_unavailable');
      if (prior.phase === 'unallocated') return finish(prior);
      if (!sameDirectory(prior.root, prior.rootIdentity)) return failed('workspace_changed');
      const workspace = join(prior.root, plan.job_id);
      if ((prior.phase === 'removing' || !prior.identity) && absent(workspace)) {
        if (plan.apply_project && !prior.applied) return failed('apply_unavailable');
        if (prior.keep?.length && !checkRetainedFiles(prior, plan.job_id)) return failed('export_failed');
        return finish(prior);
      }
      if (!sameDirectory(workspace, prior.identity)) return failed('workspace_changed');
      if (prior.kind === 'files') {
        if (plan.work_kind !== 'files') return failed('outputs_changed');
        const problem = cleanJobOutputs({ workspace, prior, jobId: plan.job_id, keep: plan.keep, catalog: plan.catalog, save,
          beforeRemove: plan.apply_project ? entry => applyJobPatch({ home, workspace, prior: entry, save, env: runEnvironment(process.env) }) : undefined });
        return problem ? failed(problem) : finish(prior);
      }
      if (readdirSync(workspace).length) return failed('workspace_not_empty');
      save({ ...prior, phase: 'removing' });
      rmdirSync(workspace);
      if (!sameDirectory(prior.root, prior.rootIdentity) || !absent(workspace)) return failed('workspace_changed');
      return finish(prior);
    }

    if (signal?.aborted) return failed('interrupted');
    if (plan.operation !== 'solo_start' || !['codex', 'claude', ...(plan.work_kind === 'files' ? ['hermes'] : [])].includes(plan.client) ||
        typeof plan.brief !== 'string' || !plan.brief.trim() || plan.brief.length > 4000) return failed('no_answer');
    const files = plan.work_kind === 'files';
    const waiting = prior?.phase === 'awaiting_source';
    if (waiting && !plan.source) return { state: 'done', result: { folder_request: prior.folderRequest,
      ...(prior.files?.length ? { outputs: describeJobOutputs(prior.files) } : {}) } };
    const retryingSsh = Boolean(plan.ssh_target && prior?.phase === 'unallocated' && prior.sshRetry);
    if (retryingSsh && prior.startOrder === orderId) return failed(prior.sshRetry);
    if (prior !== undefined && !waiting && !retryingSsh) return prior?.kind === 'files' && prior.files
      ? { state: 'failed', result: { problem: 'interrupted', outputs: describeJobOutputs(prior.files) } }
      : failed('interrupted');
    if (!waiting && plan.source) return failed('interrupted');
    const unallocated = { phase: 'unallocated', startOrder: orderId };
    if (retryingSsh) {
      const claimed = withLock(record, () => {
        const previous = readJson(record);
        if (previous?.phase !== 'unallocated' || !previous.sshRetry || previous.startOrder !== prior.startOrder) return false;
        save(unallocated);
        return true;
      });
      if (!claimed) return failed('interrupted');
    } else if (!waiting) {
      mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
      try { writeFileSync(record, JSON.stringify(unallocated), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code === 'EEXIST') return failed('interrupted'); throw error; }
    }
    if (!allowCleanup()) return failed('cleanup_off');
    const dest = resolveWorkDestination(home, plan);
    if (!dest) return failed('destination_changed');
    let remote;
    if (files && plan.ssh_target) {
      const checked = await sshPreflight(home, plan.ssh_target, hubKey);
      if (!checked.grant) {
        if (!waiting) save({ ...unallocated, sshRetry: checked.problem });
        return failed(checked.problem);
      }
      remote = checked.grant;
    }
    const workspace = join(dest.path, plan.job_id);
    const entry = { phase: 'allocated', root: dest.path, rootIdentity: dest.identity, startOrder: orderId, kind: files ? 'files' : 'answer' };
    let source, identity;
    if (waiting) {
      identity = prior.identity;
      if (dest.path !== prior.root || dest.identity !== prior.rootIdentity || !sameDirectory(workspace, identity))
        return failed('workspace_changed');
      source = approvedProjectSource(home, plan.source, prior.folderRequest, hubKey);
      if (!source) return { state: 'done', result: { folder_request: prior.folderRequest, unavailable: true } };
    } else {
      // Only an exclusively created directory with a recorded identity is ever removed.
      save(entry);
      mkdirSync(workspace, { mode: 0o700 });
      identity = folderIdentity(workspace);
    }
    if (!sameDirectory(dest.path, dest.identity) || !sameDirectory(workspace, identity)) return failed('workspace_changed');
    const allocated = { ...entry, identity, ...(prior?.scratchIdentity ? { scratchIdentity: prior.scratchIdentity } : {}) };
    save(allocated);
    const detected = files && !waiting && plan.folder_preflight === true && preflightFolder(home, plan.brief, hubKey);
    if (detected) {
      save({ ...allocated, phase: 'awaiting_source', folderRequest: detected });
      return { state: 'done', result: { folder_request: detected } };
    }
    const bin = program(plan.client, { folder: dest.path });
    if (!bin) return failed('client_missing');
    if (!allocated.scratchIdentity || absent(scratch)) {
      mkdirSync(scratch, { mode: 0o700 });
      allocated.scratchIdentity = folderIdentity(scratch);
      save(allocated);
    }
    if (!sameDirectory(scratch, allocated.scratchIdentity)) return failed('workspace_changed');
    if (signal?.aborted) return failed('interrupted');
    const sshStarted = join(scratch, 'ssh-started');
    const options = { home: scratch, client: plan.client, program: bin, text: plan.brief, env: runEnvironment(process.env), signal, sshStarted };
    if (files) {
      const runFiles = plan.run_as === 'team' ? fileTeam : fileAgent;
      const completed = await runFiles({ ...options, workspace, identity, source, remote, ...(waiting && prior.teamProgress ? { progress: prior.teamProgress } : {}) });
      if (!sameDirectory(dest.path, dest.identity) || !sameDirectory(workspace, identity)) return failed('workspace_changed');
      let manifest;
      try { manifest = inspectJobOutputs(workspace); } catch { return failed('outputs_changed'); }
      const ask = completed?.folder_request;
      const teamProgress = plan.run_as === 'team' ? completed?.progress : undefined;
      if (!source && absent(sshStarted) && (!manifest.length || teamProgress) && requestedProjectPath(ask?.path) && typeof ask.reason === 'string') {
        save({ ...allocated, phase: 'awaiting_source', folderRequest: ask, files: manifest, ...(teamProgress ? { teamProgress } : {}) });
        return { state: 'done', result: { folder_request: ask, ...(manifest.length ? { outputs: describeJobOutputs(manifest) } : {}) } };
      }
      save({ ...allocated, files: manifest, ...(completed?.applyPlan ? { applyPlan: completed.applyPlan } : {}) });
      const outputs = describeJobOutputs(manifest);
      const review = completed?.review;
      const finished = completed === true || completed?.completed === true;
      const team = completed?.team;
      const result = { outputs, ...(review ? { review } : {}), ...(team ? { team } : {}) };
      return finished && outputs.length
        ? { state: 'done', result: { answer: `Created ${outputs.length} ${outputs.length === 1 ? 'file' : 'files'}.`, ...result } }
        : { state: 'failed', result: { problem: completed?.problem === 'model_credentials' ? 'model_credentials' : 'file_run_failed', ...result } };
    }
    const answer = await run(options);
    return typeof answer === 'string' && answer.trim() && answer.length <= 4000 ? { state: 'done', result: { answer } } : failed('no_answer');
  } catch {
    return failed('filesystem');
  }
}
