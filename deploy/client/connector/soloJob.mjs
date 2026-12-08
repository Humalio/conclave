import { lstatSync, mkdirSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { answerOnlyOutcome } from './answerOnly.mjs';
import { MODEL_NAME } from './clients/shared.mjs';
import { runFileAgent, runFileTeam } from './fileJobAgent.mjs';
import { applyJobPatch } from './soloApplyProject.mjs';
import { approvedProjectSource, knownProjectDestination, preflightFolder, requestedProjectPath, sourceSelectionMismatch } from './soloJobSource.mjs';
import { checkRetainedFiles, cleanJobOutputs, describeJobOutputs, inspectJobOutputs } from './soloJobOutputs.mjs';
import { resolveJobDecisionGrant, resolveWorkDestination, sameDirectory } from './destinations.mjs';
import { clientProgram } from './entries.mjs';
import { alive, atomicWrite, folderIdentity, pathKey, readJson, sha256, withLock } from './paths.mjs';
import { startTimeOf, takeProcessLock } from './processes.mjs';
import { preferences } from './uninstall.mjs';
import { runEnvironment } from './wake.mjs';
import { dropResult } from './outbox.mjs';
import { preflightJobSsh, readJobSshEvidence } from './jobSsh.mjs';

const failed = (problem, evidence, outputs) => ({ state: 'failed', result: { problem, ...(evidence ? { ssh: evidence } : {}), ...(outputs ? { outputs } : {}) } });
const clean = { state: 'done', result: null };
const interrupted = (evidence, outputs) => failed(evidence?.unknown ? 'ssh_outcome_unknown' : 'interrupted', evidence, outputs);
const jobIdPattern = /^job_[A-Za-z0-9_-]{12,40}$/;
const jobRecord = (home, hubKey, id) => join(home, 'solo-jobs', sha256(hubKey).slice(0, 32), id + '.json');
const activeJobs = new Map();
const wait = { state: 'wait', result: null };
const windowsCleanupBusy = error => process.platform === 'win32' && ['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error?.code);
function nativeChildAlive(child) {
  if (!child?.pid || !alive(child.pid)) return false;
  const started = startTimeOf(child.pid);
  return started === null || child.started === null || started === child.started;
}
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
export async function runSoloJob({ home, hubKey, plan, orderId, signal, program = clientProgram, run = answerOnlyOutcome, fileAgent = runFileAgent, fileTeam = runFileTeam, sshPreflight = preflightJobSsh, registerJobSsh, log = () => {}, allowCleanup = () => preferences(home).remote_cleanup }) {
  if (!jobIdPattern.test(String(plan?.job_id))) return failed('workspace_changed');
  const record = jobRecord(home, hubKey, plan.job_id);
  if (activeJobs.has(record)) return activeJobs.get(record) === orderId || plan.operation === 'solo_cleanup' ? wait : failed('interrupted');
  activeJobs.set(record, orderId);
  const recordDir = dirname(record), scratchBase = plan.job_id + '.scratch';
  let scratch = join(recordDir, scratchBase), sshStarted = join(scratch, 'ssh-started');
  let delegatedSsh = false;
  const sshEvidence = () => plan.operation === 'solo_start' && (plan.ssh_target || delegatedSsh) ? readJobSshEvidence(sshStarted) : null;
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
  let release;
  try {
    const lock = takeProcessLock(record + '.runner', 'disposable job');
    if (!lock.ok) return wait;
    release = lock.release;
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
      if (nativeChildAlive(prior.child)) return wait;
      if (!absent(scratch)) {
        if (prior.scratchIdentity) {
          // A Windows client that just stopped can briefly keep a scratch file open.
          for (let attempt = 0; !absent(scratch); attempt++) {
            if (!sameDirectory(scratch, prior.scratchIdentity)) return failed('workspace_changed');
            try {
              rmSync(scratch, { recursive: true });
              break;
            } catch (error) {
              if (!windowsCleanupBusy(error) || attempt >= 4) throw error;
              await delay(200);
            }
          }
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
    if (plan.model !== undefined && (!files || plan.client !== 'hermes' || typeof plan.model !== 'string' || !MODEL_NAME.test(plan.model)))
      return failed('model_unavailable');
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
    if (signal?.aborted) return interrupted(sshEvidence());
    const waiting = prior?.phase === 'awaiting_source';
    const waitingNativeSsh = prior?.phase === 'awaiting_native_ssh' && files && plan.client === 'codex' &&
      plan.ssh_target && prior.sshAlias === plan.ssh_target && !plan.source && prior.briefHash === sha256(plan.brief);
    if (waitingNativeSsh && prior.startOrder === orderId) return failed(prior.sshRetry);
    if (waitingNativeSsh && !absent(sshStarted)) return interrupted(readJobSshEvidence(sshStarted));
    const resumingRun = prior?.phase === (files ? 'native_running' : 'answer_running') && (prior.client ?? 'codex') === plan.client && !!orderId &&
      prior.startOrder === orderId && !plan.ssh_target && prior.briefHash === sha256(plan.brief);
    if (resumingRun && nativeChildAlive(prior.child)) return wait;
    if (resumingRun && !absent(sshStarted)) return interrupted(readJobSshEvidence(sshStarted));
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
    if (prior !== undefined && !waiting && !retryingSsh && !continuingText && !resumingRun && !waitingNativeSsh) {
      return interrupted(sshEvidence(), prior?.kind === 'files' && prior.files ? describeJobOutputs(prior.files) : undefined);
    }
    if (!waiting && !resumingRun && plan.source) return failed('interrupted');
    const unallocated = { phase: 'unallocated', startOrder: orderId };
    if (retryingSsh) {
      const claimed = withLock(record, () => {
        const previous = readJson(record);
        if (previous?.phase !== 'unallocated' || !previous.sshRetry || previous.startOrder !== prior.startOrder) return false;
        save(unallocated);
        return true;
      });
      if (!claimed) return failed('interrupted');
    } else if (!waiting && !continuingText && !resumingRun && !waitingNativeSsh) {
      mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
      try { writeFileSync(record, JSON.stringify(unallocated), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code === 'EEXIST') return failed('interrupted'); throw error; }
    }
    if (!allowCleanup()) return failed('cleanup_off');
    const dest = resolveWorkDestination(home, plan);
    if (!dest) return failed('destination_changed');
    const generation = files ? resolveJobDecisionGrant(home, hubKey, dest.id) : null;
    if (resumingRun && (generation ?? null) !== (prior.generation ?? null)) return failed('destination_changed');
    if (waitingNativeSsh && (!generation || generation !== prior.generation)) return failed('destination_changed');
    if (waiting && prior.generation && prior.generation !== generation) return failed('destination_changed');
    const delegation = generation ? { home, hubKey, destinationId: dest.id, generation } : undefined;
    let remote;
    if (files && plan.ssh_target) {
      const checked = await sshPreflight(home, plan.ssh_target, hubKey);
      if (!checked.grant) {
        if (waitingNativeSsh) save({ ...prior, startOrder: orderId, sshRetry: checked.problem });
        else if (!waiting) save({ ...unallocated, sshRetry: checked.problem });
        return failed(checked.problem);
      }
      remote = checked.grant;
    }
    const workspace = join(dest.path, plan.job_id);
    const entry = { phase: 'allocated', root: dest.path, rootIdentity: dest.identity, startOrder: orderId, kind: files ? 'files' : 'answer' };
    let source, secondSource, identity, receipt, bin;
    let resumeSource;
    if (resumingRun || waitingNativeSsh) {
      identity = prior.identity;
      if (dest.path !== prior.root || dest.identity !== prior.rootIdentity || !sameDirectory(workspace, identity) ||
          !prior.scratchIdentity || !sameDirectory(scratch, prior.scratchIdentity)) return failed('workspace_changed');
      resumeSource = prior.resumeSource;
      if (Boolean(plan.source) !== Boolean(resumeSource)) return failed('source_unavailable');
      if (resumeSource) {
        if (sourceReceipt(resumeSource.ask, plan.source) !== resumeSource.receipt) return failed('source_unavailable');
        source = approvedProjectSource(home, plan.source, resumeSource.ask, hubKey);
        const earlier = plan.sources?.[0];
        if (resumeSource.first) {
          if (!earlier || sourceReceipt(earlier.folder, earlier.grant) !== resumeSource.first) return failed('source_unavailable');
          secondSource = source;
          source = approvedProjectSource(home, earlier.grant, earlier.folder, hubKey);
          if (!secondSource) return failed('source_unavailable');
        } else if (earlier) return failed('source_unavailable');
        if (!source) return failed('source_unavailable');
        receipt = resumeSource.receipt;
      }
    } else if (continuingText) {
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
      if (plan.ssh_target && !absent(sshStarted)) return interrupted(sshEvidence());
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
      resumeSource = { ask: prior.folderRequest, receipt, ...(nextSource ? { first: sourceReceipts[0] } : {}) };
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
    const allocated = { ...entry, identity, ...scratchState, ...(prior?.files ? { files: prior.files } : {}),
      ...(resumingRun ? { phase: prior.phase, client: plan.client, briefHash: prior.briefHash, generation, teamProgress: prior.teamProgress,
        soloFinished: prior.soloFinished, textRetried: prior.textRetried } : {}),
      ...(resumeSource ? { resumeSource } : {}) };
    if (!resumingRun) save(allocated);
    const detected = files && !delegation && !waiting && !resumingRun && plan.folder_preflight === true && preflightFolder(home, plan.brief, hubKey);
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
    const durable = !!orderId && !remote && !plan.ssh_target && (!files || source?.mode !== 'edit' && ['codex', 'claude'].includes(plan.client));
    const saveProgress = durable ? patch => {
      Object.assign(allocated, patch, { phase: files ? 'native_running' : 'answer_running', client: plan.client, briefHash: sha256(plan.brief), generation });
      save(allocated);
    } : undefined;
    const onChild = (durable || delegation && plan.client === 'codex') ? pid => {
      allocated.child = pid ? { pid, started: startTimeOf(pid) } : null;
      save(allocated);
    } : undefined;
    saveProgress?.({});
    const options = { home: scratch, client: plan.client, model: plan.model, program: bin, text, env: runEnvironment(process.env), signal, sshStarted,
      ...(onChild ? { onChild } : {}), log };
    if (files) {
      const runFiles = plan.run_as === 'team' ? fileTeam : fileAgent;
      const additionalSource = plan.additional_source === true && !!source && !secondSource;
      const authorizeSsh = delegation && !remote && registerJobSsh ? async (alias, operatorApproval) => {
        const stillAllowed = () => !signal?.aborted && resolveJobDecisionGrant(home, hubKey, dest.id) === generation &&
          sameDirectory(workspace, identity) && absent(sshStarted);
        if (!stillAllowed()) return { problem: 'ssh_approval_required' };
        const checked = await sshPreflight(home, alias, hubKey);
        if (!checked.grant && operatorApproval && !source && stillAllowed() && await registerJobSsh(alias))
          return { waiting: checked.problem };
        if (!checked.grant) return checked;
        if (!stillAllowed() || !await registerJobSsh(alias)) return { problem: 'ssh_approval_required' };
        delegatedSsh = true;
        return stillAllowed() ? checked : { problem: 'ssh_approval_required' };
      } : undefined;
      const completed = await runFiles({ ...options, workspace, identity, source, secondSource, additionalSource, remote,
        ...(delegation ? { delegation, nativeWorkspace: plan.client === 'codex' } : {}),
        ...(authorizeSsh ? { authorizeSsh } : {}),
        ...((waiting || resumingRun || waitingNativeSsh) && prior.teamProgress ? { progress: prior.teamProgress } : {}),
        ...(durable ? { saveProgress, soloFinished: allocated.soloFinished, retryLocal: true } : {}),
        ...(resumingRun || waitingNativeSsh || waiting && prior.generation ? { resumed: true } : {}) });
      const evidence = sshEvidence();
      if (!sameDirectory(dest.path, dest.identity) || !sameDirectory(workspace, identity)) return failed('workspace_changed', evidence);
      let manifest;
      try { manifest = inspectJobOutputs(workspace); } catch { return failed('outputs_changed', evidence); }
      if (completed?.ssh_wait && absent(sshStarted)) {
        save({ ...allocated, phase: 'awaiting_native_ssh', briefHash: sha256(plan.brief), generation,
          sshAlias: completed.ssh_wait.alias, sshRetry: completed.ssh_wait.problem,
          ...(completed.progress ? { teamProgress: completed.progress } : {}), files: manifest });
        return { state: 'failed', result: { problem: completed.ssh_wait.problem, outputs: describeJobOutputs(manifest) } };
      }
      const request = completed?.folder_request;
      const knownFolder = request && knownProjectDestination(home, request.path, hubKey);
      const ask = request ? { ...request, ...(knownFolder ? { detected_destination: knownFolder.id } : {}), ...(additionalSource ? { mode: 'read' } : {}) } : null;
      const teamProgress = plan.run_as === 'team' ? completed?.progress : undefined;
      const requestedPath = requestedProjectPath(ask?.path);
      const secondRequest = additionalSource && receipt && requestedPath && pathKey(requestedPath) !== pathKey(source.path);
      const nativeFolderHold = delegation && plan.client === 'codex' && ask?.mode === 'read';
      if ((!delegation || nativeFolderHold) && (!source || secondRequest) && absent(sshStarted) &&
          (!manifest.length || teamProgress || nativeFolderHold) && requestedPath && typeof ask.reason === 'string') {
        save({ ...allocated, phase: 'awaiting_source', folderRequest: ask, files: manifest,
          ...(nativeFolderHold ? { generation } : {}), ...(secondRequest ? { sourceReceipts: [receipt] } : {}),
          ...(teamProgress ? { teamProgress } : {}) });
        return { state: 'done', result: { folder_request: ask, ...(secondRequest ? { next_source: true } : {}), ...(manifest.length ? { outputs: describeJobOutputs(manifest) } : {}) } };
      }
      const recorded = { ...allocated, files: manifest, ...(completed?.applyPlan ? { applyPlan: completed.applyPlan } : {}) };
      const outputs = describeJobOutputs(manifest);
      const review = completed?.review;
      const finished = completed === true || completed?.completed === true;
      const team = completed?.team;
      const result = { outputs, ...(review ? { review } : {}), ...(team ? { team } : {}), ...(evidence ? { ssh: evidence } : {}) };
      if (signal?.aborted && durable && !remote && !delegatedSsh && absent(sshStarted)) return wait;
      if (signal?.aborted) return complete(recorded, { state: 'failed', result: { ...result, problem: evidence?.unknown ? 'ssh_outcome_unknown' : 'interrupted' } });
      if ((remote || delegatedSsh) && evidence?.verification !== 'passed' && !['model_credentials', 'model_unavailable'].includes(completed?.problem)) {
        const problem = evidence?.unknown ? 'ssh_outcome_unknown' : evidence?.verification === 'failed' ? 'ssh_verification_failed' : 'ssh_verification_required';
        return complete(recorded, { state: 'failed', result: { problem, ...result } });
      }
      return complete(recorded, finished && outputs.length
        ? { state: 'done', result: { answer: `Created ${outputs.length} ${outputs.length === 1 ? 'file' : 'files'}.`, ...result } }
        : { state: 'failed', result: { problem: ['model_credentials', 'model_unavailable', 'outputs_changed', 'destination_changed'].includes(completed?.problem) ? completed.problem : 'file_run_failed', ...result } });
    }
    let retryable = false;
    const observe = (_stdout, exit) => {
      retryable = exit?.retryable === true;
      if (retryable) log(`On-demand ${plan.client} text turn exited before a result (code ${exit.code}, last event ${exit.lastEvent ?? 'unknown'}).`);
    };
    let outcome = await run({ ...options, observe });
    if (!outcome && retryable && durable && !signal?.aborted && !allocated.textRetried) {
      saveProgress({ textRetried: true });
      outcome = await run({ ...options, observe });
    }
    if (signal?.aborted && durable && !outcome) return wait;
    if (outcome?.kind === 'needs_tools' || outcome?.kind === 'needs_clarification') {
      if (plan.text_actions !== true) return failed('no_answer');
      const question = outcome.kind === 'needs_clarification' && typeof outcome.question === 'string' && outcome.question.length <= 500 ? outcome.question.trim() : null;
      save({ ...allocated, phase: 'awaiting_text_action', textAction: outcome.kind, ...(question ? { textQuestion: question } : {}) });
      return { state: 'failed', result: { problem: outcome.kind, ...(question ? { question } : {}) } };
    }
    const answer = typeof outcome === 'string' ? outcome : outcome?.kind === 'answer' ? outcome.answer : null;
    return complete(allocated, typeof answer === 'string' && answer.trim() && answer.length <= 4000
      ? { state: 'done', result: { answer } } : failed('no_answer'));
  } catch (error) {
    if (plan.operation === 'solo_cleanup' && windowsCleanupBusy(error)) {
      log(`On-demand cleanup is waiting for Windows to release the workspace (${error.code}). The same order can retry.`);
      return wait;
    }
    return failed('filesystem', sshEvidence());
  } finally {
    try { release?.(); } finally { activeJobs.delete(record); }
  }
}
