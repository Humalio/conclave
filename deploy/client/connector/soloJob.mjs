import { lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { answerOnlyOutcome } from './answerOnly.mjs';
import { runFileAgent, runFileTeam } from './fileJobAgent.mjs';
import { applyJobPatch } from './soloApplyProject.mjs';
import { approvedProjectSource, knownProjectDestination, preflightFolder, requestedProjectPath, sourceSelectionMismatch } from './soloJobSource.mjs';
import { checkRetainedFiles, cleanJobOutputs, describeJobOutputs, inspectJobOutputs } from './soloJobOutputs.mjs';
import { resolveWorkDestination, sameDirectory } from './destinations.mjs';
import { clientProgram } from './entries.mjs';
import { atomicWrite, folderIdentity, pathKey, readJson, sha256, withLock } from './paths.mjs';
import { preferences } from './uninstall.mjs';
import { runEnvironment } from './wake.mjs';
import { dropResult } from './outbox.mjs';
import { preflightJobSsh, readJobSshEvidence } from './jobSsh.mjs';

const failed = (problem, evidence, outputs) => ({ state: 'failed', result: { problem, ...(evidence ? { ssh: evidence } : {}), ...(outputs ? { outputs } : {}) } });
const clean = { state: 'done', result: null };
const jobIdPattern = /^job_[A-Za-z0-9_-]{12,40}$/;
const jobRecord = (home, hubKey, id) => join(home, 'solo-jobs', sha256(hubKey).slice(0, 32), id + '.json');
function absent(path) {
  try { lstatSync(path); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

const sourceReceipt = (folder, grant) => sha256(JSON.stringify([folder.path, folder.mode, folder.detected_destination,
  grant.destination_id, grant.approval, grant.mode, grant.checks]));

/** Release a delivered result while retaining the workspace and artifact identities needed by cleanup. */
export function forgetSoloCompletion(home, hubKey, jobId, orderId) {
  if (!jobIdPattern.test(String(jobId)) || !orderId) return;
  const record = jobRecord(home, hubKey, jobId);
  if (absent(record)) return;
  withLock(record, () => {
    const prior = readJson(record);
    if (prior?.phase !== 'completed' || !prior.completion || prior.startOrder !== orderId) return;
    const { completion, ...remaining } = prior;
    atomicWrite(record, JSON.stringify(remaining), true);
  });
}

/** Run one disposable job. The journal keeps a bounded result for replay until delivery or cleanup. */
export async function runSoloJob({ home, hubKey, plan, orderId, signal, program = clientProgram, run = answerOnlyOutcome, fileAgent = runFileAgent, fileTeam = runFileTeam, sshPreflight = preflightJobSsh, allowCleanup = () => preferences(home).remote_cleanup }) {
  if (!jobIdPattern.test(String(plan?.job_id))) return failed('workspace_changed');
  const record = jobRecord(home, hubKey, plan.job_id);
  const recordDir = dirname(record), scratchBase = plan.job_id + '.scratch';
  let scratch = join(recordDir, scratchBase), sshStarted = join(scratch, 'ssh-started');
  const sshEvidence = () => plan.operation === 'solo_start' && plan.ssh_target ? readJobSshEvidence(sshStarted) : null;
  const save = state => atomicWrite(record, JSON.stringify(state), true);
  const complete = (entry, outcome) => {
    save({ ...entry, phase: 'completed', completion: outcome });
    return outcome;
  };
  const finish = prior => {
    if (prior.startOrder) dropResult(home, hubKey, prior.startOrder);
    save({ phase: 'clean' });
    return clean;
  };
  try {
    const prior = readJson(record);
    const scratchState = prior?.scratchIdentity ? { scratchIdentity: prior.scratchIdentity } : {};
    if (prior?.scratchName !== undefined) {
      const prefix = scratchBase + '-';
      if (typeof prior.scratchName !== 'string' || !prior.scratchName.startsWith(prefix) ||
          !/^[0-9a-f]{24}$/.test(prior.scratchName.slice(prefix.length)) || !sameDirectory(recordDir, prior.scratchParent))
        return failed('workspace_changed');
      Object.assign(scratchState, { scratchName: prior.scratchName, scratchParent: prior.scratchParent });
      scratch = join(recordDir, prior.scratchName);
      sshStarted = join(scratch, 'ssh-started');
    }
    if (plan.operation === 'solo_cleanup') {
      if (!allowCleanup()) return failed('cleanup_off');
      if (!prior) return failed('workspace_changed');
      if (prior.phase === 'clean') return clean;
      if (!absent(scratch)) {
        if (prior.scratchIdentity) {
          if (!sameDirectory(scratch, prior.scratchIdentity)) return failed('workspace_changed');
          rmSync(scratch, { recursive: true });
        } else {
          // A crash before pinning may leave the recorded, randomly named directory empty.
          if (!prior.scratchName || !lstatSync(scratch).isDirectory()) return failed('workspace_changed');
          try { rmdirSync(scratch); } catch { return failed('workspace_changed'); }
        }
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

    if (plan.operation !== 'solo_start' || !['codex', 'claude', ...(plan.work_kind === 'files' ? ['hermes'] : [])].includes(plan.client) ||
        typeof plan.brief !== 'string' || !plan.brief.trim() || plan.brief.length > 4000) return failed('no_answer');
    const files = plan.work_kind === 'files';
    if (orderId && prior?.phase === 'completed' && prior.completion && prior.startOrder === orderId && prior.kind === (files ? 'files' : 'answer')) {
      const completion = prior.completion;
      if (files && completion.state === 'done') {
        const workspace = join(prior.root, plan.job_id);
        if (!sameDirectory(prior.root, prior.rootIdentity) || !sameDirectory(workspace, prior.identity))
          return failed('workspace_changed', completion.result.ssh);
        let filesOnDisk;
        try { filesOnDisk = inspectJobOutputs(workspace); } catch { filesOnDisk = null; }
        if (JSON.stringify(filesOnDisk) !== JSON.stringify(prior.files))
          return failed('outputs_changed', completion.result.ssh, completion.result.outputs);
      }
      return completion;
    }
    if (signal?.aborted) return failed('interrupted', sshEvidence());
    const waiting = prior?.phase === 'awaiting_source';
    if (waiting && orderId && prior.clientWait === orderId) return failed('client_setup_required');
    const sourceReceipts = prior?.sourceReceipts ?? [];
    const nextSource = waiting && sourceReceipts.length === 1;
    const priorOutputs = prior?.files?.length ? { outputs: describeJobOutputs(prior.files) } : {};
    if (nextSource && plan.additional_source !== true) return { state: 'failed', result: { problem: 'source_unavailable', ...priorOutputs } };
    // A replay of the order that requested approval can only replay its result, never act on the grant.
    const pending = waiting && (!plan.source || orderId && orderId === prior.startOrder);
    if (pending) return { state: 'done', result: { folder_request: prior.folderRequest, ...(nextSource ? { next_source: true } : {}), ...priorOutputs } };
    if (waiting && prior.clientWait && prior.clientWait !== plan.retry_client_from) return failed('interrupted');
    const retryingSsh = Boolean(plan.ssh_target && prior?.phase === 'unallocated' && prior.sshRetry);
    const textAction = prior?.phase === 'awaiting_text_action' && prior.kind === 'answer' ? prior.textAction : null;
    if (textAction && prior.startOrder === orderId) return { state: 'failed', result: {
      problem: textAction, ...(textAction === 'needs_clarification' && prior.textQuestion ? { question: prior.textQuestion } : {}),
    } };
    const continuingText = plan.continued_text === true && !plan.source && !plan.ssh_target && (
      textAction === 'needs_tools' && files ||
      textAction === 'needs_clarification' && (files || typeof plan.clarification === 'string' && plan.clarification.trim().length > 0 && plan.clarification.length <= 4000));
    if (retryingSsh && prior.startOrder === orderId) return failed(prior.sshRetry);
    if (prior !== undefined && !waiting && !retryingSsh && !continuingText) {
      const interruption = failed('interrupted', sshEvidence());
      if (prior?.kind === 'files' && prior.files) interruption.result.outputs = describeJobOutputs(prior.files);
      return interruption;
    }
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
    } else if (!waiting && !continuingText) {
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
    let source, secondSource, identity, receipt, bin;
    if (continuingText) {
      identity = prior.identity;
      if (dest.path !== prior.root || dest.identity !== prior.rootIdentity || !sameDirectory(workspace, identity)) return failed('workspace_changed');
      if (readdirSync(workspace).length) return failed('workspace_not_empty');
      const claimed = withLock(record, () => {
        const previous = readJson(record);
        if (previous?.phase !== 'awaiting_text_action' || previous.startOrder !== prior.startOrder) return false;
        save({ ...entry, identity, ...scratchState });
        return true;
      });
      if (!claimed) return failed('interrupted');
    } else if (waiting) {
      identity = prior.identity;
      if (dest.path !== prior.root || dest.identity !== prior.rootIdentity || !sameDirectory(workspace, identity))
        return failed('workspace_changed');
      if (plan.ssh_target && !absent(sshStarted)) return failed('interrupted', sshEvidence());
      if (nextSource) {
        const previous = Array.isArray(plan.sources) && plan.sources.length === 1 ? plan.sources[0] : null;
        if (previous?.folder && previous?.grant && sourceReceipt(previous.folder, previous.grant) === sourceReceipts[0])
          source = approvedProjectSource(home, previous.grant, previous.folder, hubKey);
        if (!source) return { state: 'failed', result: { problem: 'source_unavailable', ...priorOutputs } };
      } else if (plan.sources?.length) return failed('source_unavailable');
      const current = approvedProjectSource(home, plan.source, prior.folderRequest, hubKey);
      if (!current || (nextSource && (plan.source.mode === 'edit' || plan.source.checks || current.identity === source.identity)))
        return { state: 'done', result: { folder_request: prior.folderRequest, unavailable: true,
          ...(plan.folder_diagnostics === true && sourceSelectionMismatch(home, plan.source, prior.folderRequest, hubKey) ? { mismatch: true } : {}) } };
      if (nextSource) secondSource = current;
      else source = current;
      receipt = sourceReceipt(prior.folderRequest, plan.source);
      bin = program(plan.client, { folder: dest.path });
      const claimed = withLock(record, () => {
        const previous = readJson(record);
        if (previous?.phase !== 'awaiting_source' || previous.startOrder !== prior.startOrder || previous.clientWait !== prior.clientWait) return false;
        if (!bin && orderId && plan.client_setup_retry === true) save({ ...prior, clientWait: orderId });
        else save({ ...entry, identity, ...scratchState, ...(prior.files ? { files: prior.files } : {}) });
        return true;
      });
      if (!claimed) return failed('interrupted');
      if (!bin && orderId && plan.client_setup_retry === true) return failed('client_setup_required');
    } else {
      // Only an exclusively created directory with a recorded identity is ever removed.
      save(entry);
      mkdirSync(workspace, { mode: 0o700 });
      identity = folderIdentity(workspace);
    }
    if (!sameDirectory(dest.path, dest.identity) || !sameDirectory(workspace, identity)) return failed('workspace_changed');
    const allocated = { ...entry, identity, ...scratchState, ...(prior?.files ? { files: prior.files } : {}) };
    save(allocated);
    const detected = files && !waiting && plan.folder_preflight === true && preflightFolder(home, plan.brief, hubKey);
    if (detected) {
      save({ ...allocated, phase: 'awaiting_source', folderRequest: detected });
      return { state: 'done', result: { folder_request: detected } };
    }
    if (!waiting) bin = program(plan.client, { folder: dest.path });
    if (!bin) return failed('client_missing');
    if (!allocated.scratchIdentity || absent(scratch)) {
      if (!absent(scratch)) return failed('workspace_changed');
      if (!allocated.scratchName) {
        allocated.scratchName = `${scratchBase}-${randomBytes(12).toString('hex')}`;
        allocated.scratchParent = folderIdentity(recordDir);
        if (!allocated.scratchParent) return failed('workspace_changed');
        scratch = join(recordDir, allocated.scratchName);
        sshStarted = join(scratch, 'ssh-started');
      }
      delete allocated.scratchIdentity;
      save(allocated);
      mkdirSync(scratch, { mode: 0o700 });
      allocated.scratchIdentity = folderIdentity(scratch);
      save(allocated);
    }
    if (!sameDirectory(scratch, allocated.scratchIdentity)) return failed('workspace_changed');
    if (signal?.aborted) return failed('interrupted');
    const text = typeof plan.clarification === 'string' && plan.clarification.length <= 4000
      ? `${plan.brief}\n\nOperator clarification follows.\n${plan.clarification}` : plan.brief;
    const options = { home: scratch, client: plan.client, program: bin, text, env: runEnvironment(process.env), signal, sshStarted };
    if (files) {
      const runFiles = plan.run_as === 'team' ? fileTeam : fileAgent;
      const additionalSource = plan.additional_source === true && !!source && !secondSource;
      const completed = await runFiles({ ...options, workspace, identity, source, secondSource, additionalSource, remote, ...(waiting && prior.teamProgress ? { progress: prior.teamProgress } : {}) });
      const evidence = sshEvidence();
      if (!sameDirectory(dest.path, dest.identity) || !sameDirectory(workspace, identity)) return failed('workspace_changed', evidence);
      let manifest;
      try { manifest = inspectJobOutputs(workspace); } catch { return failed('outputs_changed', evidence); }
      const request = completed?.folder_request;
      const knownFolder = request && knownProjectDestination(home, request.path, hubKey);
      const ask = request ? { ...request, ...(knownFolder ? { detected_destination: knownFolder.id } : {}), ...(additionalSource ? { mode: 'read' } : {}) } : null;
      const teamProgress = plan.run_as === 'team' ? completed?.progress : undefined;
      const requestedPath = requestedProjectPath(ask?.path);
      const secondRequest = additionalSource && receipt && requestedPath && pathKey(requestedPath) !== pathKey(source.path);
      if ((!source || secondRequest) && absent(sshStarted) && (!manifest.length || teamProgress) && requestedPath && typeof ask.reason === 'string') {
        save({ ...allocated, phase: 'awaiting_source', folderRequest: ask, files: manifest,
          ...(secondRequest ? { sourceReceipts: [receipt] } : {}), ...(teamProgress ? { teamProgress } : {}) });
        return { state: 'done', result: { folder_request: ask, ...(secondRequest ? { next_source: true } : {}), ...(manifest.length ? { outputs: describeJobOutputs(manifest) } : {}) } };
      }
      const recorded = { ...allocated, files: manifest, ...(completed?.applyPlan ? { applyPlan: completed.applyPlan } : {}) };
      const outputs = describeJobOutputs(manifest);
      const review = completed?.review;
      const finished = completed === true || completed?.completed === true;
      const team = completed?.team;
      const result = { outputs, ...(review ? { review } : {}), ...(team ? { team } : {}), ...(evidence ? { ssh: evidence } : {}) };
      if (signal?.aborted) return complete(recorded, { state: 'failed', result: { problem: 'interrupted', ...result } });
      if (remote && evidence?.verification !== 'passed' && completed?.problem !== 'model_credentials') {
        const problem = evidence?.unknown ? 'ssh_outcome_unknown' : evidence?.verification === 'failed' ? 'ssh_verification_failed' : 'ssh_verification_required';
        return complete(recorded, { state: 'failed', result: { problem, ...result } });
      }
      return complete(recorded, finished && outputs.length
        ? { state: 'done', result: { answer: `Created ${outputs.length} ${outputs.length === 1 ? 'file' : 'files'}.`, ...result } }
        : { state: 'failed', result: { problem: completed?.problem === 'model_credentials' ? 'model_credentials' : 'file_run_failed', ...result } });
    }
    const outcome = await run(options);
    if (outcome?.kind === 'needs_tools' || outcome?.kind === 'needs_clarification') {
      if (plan.text_actions !== true) return failed('no_answer');
      const question = outcome.kind === 'needs_clarification' && typeof outcome.question === 'string' && outcome.question.length <= 500 ? outcome.question.trim() : null;
      save({ ...allocated, phase: 'awaiting_text_action', textAction: outcome.kind, ...(question ? { textQuestion: question } : {}) });
      return { state: 'failed', result: { problem: outcome.kind, ...(question ? { question } : {}) } };
    }
    const answer = typeof outcome === 'string' ? outcome : outcome?.kind === 'answer' ? outcome.answer : null;
    return complete(allocated, typeof answer === 'string' && answer.trim() && answer.length <= 4000
      ? { state: 'done', result: { answer } } : failed('no_answer'));
  } catch {
    return failed('filesystem', sshEvidence());
  }
}
