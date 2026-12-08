import { z } from 'zod';
import type { Actor } from '../audit/audit.js';
import { tx, type Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import { randomToken, sha256Hex } from '../util/crypto.js';

import { approvalId, DESTINATION_RE, type soloClient, type workClient } from './workDestination.js';

export const jobId = z.string().regex(/^job_[A-Za-z0-9_-]{12,40}$/);
export const soloWorkKind = z.enum(['answer', 'files']);
export const soloRunAs = z.enum(['agent', 'team']);
export const soloSshTarget = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/);
export const SSH_JOB_PROBLEMS = ['ssh_approval_required', 'ssh_client_missing', 'ssh_host_untrusted', 'ssh_login_failed', 'ssh_unreachable'] as const;
const sshProblem = (problem: string | null) => SSH_JOB_PROBLEMS.some(code => code === problem);
const NEEDS_LOCAL_CLEANUP = new Set(['pc_disconnected', 'order_expired', 'job_abandoned', 'folder_approval_expired', 'ssh_approval_expired']);
const CAN_CONFIRM_LOCAL_CLEANUP = new Set(['cleanup_off', 'workspace_changed', 'workspace_not_empty', 'filesystem', 'outputs_changed', 'export_failed', 'apply_unavailable', 'project_changed', 'requires_patch_apply', 'requires_file_jobs']);
export const CLIENT_SETUP = 'client_setup_required';
const SETUP_PROBLEMS = ['requires_team_jobs', 'requires_file_jobs', 'requires_ssh_jobs', 'requires_claude_jobs', 'requires_hermes_jobs', 'requires_hermes_job_model', 'requires_project_access', 'requires_patch_apply', CLIENT_SETUP] as const;
type SetupProblem = typeof SETUP_PROBLEMS[number];
const setupProblem = (problem: string | null) => SETUP_PROBLEMS.some(code => code === problem);
const isTextContinuation = (problem: string | null) => problem === 'needs_tools' || problem === 'needs_clarification';
export const SOLO_ORDER_WAIT_MS = 24 * 60 * 60_000;
const teamReceipt = z.array(z.object({ role: z.string().trim().min(1).max(64), completed: z.boolean() }).strict()).min(2).max(3);
export const soloOutputName = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9])?$/)
  .refine(name => !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name));
const output = z.object({ name: soloOutputName, bytes: z.number().int().min(0).max(5 * 1024 * 1024) }).strict();
const outputs = z.array(output).max(20).refine(rows =>
  new Set(rows.map(row => row.name.toLowerCase())).size === rows.length);
export const soloFolder = z.object({
  path: z.string().min(2).max(500).refine(path => !/[\u0000-\u001f\u007f]/.test(path)),
  reason: z.string().trim().min(1).max(300),
  mode: z.enum(['read', 'edit']).optional(),
  detected_destination: z.string().regex(DESTINATION_RE).optional(),
}).strict();
export const soloFolderGrant = z.object({ destination_id: z.string().regex(DESTINATION_RE), approval: approvalId, mode: z.enum(['read', 'edit']).optional(), checks: z.literal('node_test').optional() }).strict();
type FolderRequest = z.infer<typeof soloFolder>;
type FolderGrant = z.infer<typeof soloFolderGrant>;
const approvedFolder = z.object({ folder: soloFolder, grant: soloFolderGrant }).strict();
const folderPathKey = (path: string) => /^[A-Za-z]:[\\/]|^\\\\/.test(path) ? path.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase() : path.replace(/\/$/, '');
export const soloProblem = z.enum(['destination_changed', 'client_missing', CLIENT_SETUP, 'interrupted', 'no_answer', 'cleanup_off', 'workspace_changed', 'workspace_not_empty', 'filesystem', 'file_run_failed', 'outputs_changed', 'export_failed', 'folder_denied', 'source_unavailable', 'model_credentials', 'model_unavailable', 'apply_unavailable', 'project_changed', 'pc_disconnected', 'order_expired', 'needs_tools', 'needs_clarification', 'ssh_verification_required', 'ssh_verification_failed', 'ssh_outcome_unknown', ...SSH_JOB_PROBLEMS]);
const projectReview = z.object({ preview: z.string().max(20000), truncated: z.boolean(), can_apply: z.boolean().optional(), changed_files: z.number().int().min(1).max(12),
  checks: z.array(z.object({ file: z.string().max(500), operation: z.enum(['syntax', 'node_test']), passed: z.boolean(), unavailable: z.literal(true).optional() }).strict()).max(13) }).strict();
const sshEvidence = z.object({
  attempted: z.number().int().min(0).max(16), failed: z.number().int().min(0).max(16), unknown: z.number().int().min(0).max(16),
  verification: z.enum(['not_run', 'passed', 'failed', 'unknown']),
}).strict().refine(evidence => evidence.failed + evidence.unknown <= evidence.attempted);
const noSshReceipt = JSON.stringify({ attempted: 0, failed: 0, unknown: 0, verification: 'unknown' });
export const soloResult = z.object({ answer: z.string().trim().min(1).max(4000), outputs: outputs.optional(), review: projectReview.optional(), team: teamReceipt.optional(), ssh: sshEvidence.optional() }).strict()
  .or(z.object({ problem: soloProblem, question: z.string().trim().min(1).max(500).optional(), outputs: outputs.optional(), review: projectReview.optional(), team: teamReceipt.optional(), ssh: sshEvidence.optional() }).strict())
  .or(z.object({ folder_request: soloFolder, next_source: z.literal(true).optional(), unavailable: z.literal(true).optional(), mismatch: z.literal(true).optional(), outputs: outputs.optional() }).strict()).or(z.null());

type State = 'queued' | 'running' | 'ready' | 'failed' | 'cleanup_pending' | 'removed';
type Job = { id: string; machine_id: string; start_key: string; fingerprint: string; destination: string; approval: string;
  client: z.infer<typeof soloClient>; coding_client: 'hermes' | null; model: string | null; state: State; order_id: string; brief: string | null; answer: string | null; problem: string | null; created_at: number;
  work_kind: z.infer<typeof soloWorkKind>; outputs: string | null; keep_outputs: string | null; folder_request: string | null; folder_grant: string | null; project_review: string | null; team_receipt: string | null; apply_project: number; ssh_target: string | null; run_as: z.infer<typeof soloRunAs>;
  folder_wait_deadline: number | null; clarification: string | null; ssh_evidence: string | null; continued_text: number; prior_folder: string | null };
type Start = { machine_id: string; destination_id: string; approval: string; client: z.infer<typeof workClient>; brief: string; start_key: string; work_kind: Job['work_kind']; run_as: Job['run_as']; ssh_target?: string; model?: string };
type Operation = 'solo_start' | 'solo_cleanup';

export class SoloJobs {
  constructor(private db: Db, private now: () => number, private signal: (pc: string) => void,
    private placementCurrent: (pc: string, destination: string, approval: string) => boolean) {}

  private get(id: string): Job | undefined {
    return this.db.prepare('SELECT * FROM solo_jobs WHERE id=?').get(id) as Job | undefined;
  }

  private view(row: Job) {
    const waitingForFolder = row.folder_request && !row.folder_grant && row.state === 'running';
    const waitingForSsh = row.state === 'failed' && row.ssh_target && sshProblem(row.problem);
    const prior = this.priorFolder(row);
    return { id: row.id, machine_id: row.machine_id, destination_id: row.destination, client: row.coding_client ?? row.client,
      state: waitingForFolder ? 'waiting_for_folder'
        : waitingForSsh ? 'waiting_for_ssh' : row.state,
      ...(row.ssh_target ? { ssh_target: row.ssh_target } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(waitingForSsh ? { retry_order: row.order_id, retry_expires_at: this.orderDeadline(row) } : {}),
      folder_request: waitingForFolder
        ? { ...soloFolder.parse(JSON.parse(row.folder_request!)), order: row.order_id, expires_at: this.folderDeadline(row),
          ...(prior ? { prior_path: prior.folder.path, prior_destination: prior.grant.destination_id } : {}) } : null,
      brief: row.brief,
      answer: row.state === 'ready' || (row.state === 'cleanup_pending' && row.work_kind === 'answer') ? row.answer : null,
      problem: row.problem, created_at: row.created_at,
      ...(row.state === 'failed' && isTextContinuation(row.problem) ? { continue_order: row.order_id,
        continue_placement_current: this.placementCurrent(row.machine_id, row.destination, row.approval),
        ...(row.answer ? { question: row.answer } : {}) } : {}),
      ...(row.state === 'failed' && setupProblem(row.problem) ? { retry_setup_order: row.order_id } : {}),
      ...(this.canConfirmLocalCleanup(row) ? { local_cleanup: true } : {}),
      ...(row.state === 'cleanup_pending' ? { keep_outputs: JSON.parse(row.keep_outputs ?? '[]') as string[], apply_project: row.apply_project === 1 } : {}),
      ...(row.state === 'cleanup_pending' && row.problem && !NEEDS_LOCAL_CLEANUP.has(row.problem) ? { retry_cleanup: true } : {}),
      review: row.project_review ? projectReview.parse(JSON.parse(row.project_review)) : null,
      run_as: row.run_as, team: row.team_receipt ? teamReceipt.parse(JSON.parse(row.team_receipt)) : null,
      ...(row.ssh_evidence ? { ssh: sshEvidence.parse(JSON.parse(row.ssh_evidence)) } : {}),
      work_kind: row.work_kind, outputs: row.state === 'cleanup_pending' ? [] : this.outputs(row), export_folder: row.work_kind === 'files' ? row.id + '-kept' : null };
  }

  private priorFolder(row: Job) {
    return row.prior_folder ? approvedFolder.parse(JSON.parse(row.prior_folder)) : null;
  }

  private canConfirmLocalCleanup(row: Job): boolean {
    if (!row.problem || !['failed', 'cleanup_pending', 'ready'].includes(row.state)) return false;
    return NEEDS_LOCAL_CLEANUP.has(row.problem) || (row.state === 'cleanup_pending' && CAN_CONFIRM_LOCAL_CLEANUP.has(row.problem));
  }

  private folderDeadline(row: Job): number {
    return row.folder_wait_deadline ?? this.orderDeadline(row);
  }

  private orderDeadline(row: Job): number {
    const order = this.db.prepare('SELECT finished_at FROM pc_actions WHERE id=?').get(row.order_id) as { finished_at: number | null } | undefined;
    return (order?.finished_at ?? row.created_at) + SOLO_ORDER_WAIT_MS;
  }

  private outputs(row: Job): z.infer<typeof outputs> {
    return row.outputs ? outputs.parse(JSON.parse(row.outputs)) : [];
  }

  active() {
    return (this.db.prepare("SELECT * FROM solo_jobs WHERE state<>'removed' ORDER BY created_at,id").all() as unknown as Job[]).map(row => this.view(row));
  }

  private remove(row: Job): void {
    this.db.prepare(`UPDATE solo_jobs SET state='removed',destination='',approval='',keep_outputs=NULL,outputs=NULL,
      apply_project=0,problem=NULL,client='codex',coding_client=NULL,model=NULL,work_kind='answer',run_as='agent',order_id='',
      brief=NULL,answer=NULL,fingerprint='',project_review=NULL,team_receipt=NULL,folder_request=NULL,folder_grant=NULL,ssh_target=NULL,
      folder_wait_deadline=NULL,clarification=NULL,ssh_evidence=NULL,continued_text=0,prior_folder=NULL WHERE id=?`).run(row.id);
    this.db.prepare(`DELETE FROM pc_actions WHERE machine_id=? AND kind='check' AND json_valid(payload)
      AND json_extract(payload,'$.operation') IN ('solo_start','solo_cleanup') AND json_extract(payload,'$.job_id')=?`).run(row.machine_id, row.id);
  }

  private mayHaveStarted(row: Job): boolean {
    return !!this.db.prepare(`SELECT 1 FROM pc_actions WHERE machine_id=? AND kind='check' AND fetched_at IS NOT NULL
      AND json_extract(payload,'$.operation')='solo_start' AND json_extract(payload,'$.job_id')=?`).get(row.machine_id, row.id);
  }

  orderExpired(): void {
    tx(this.db, () => {
      const unsent = this.db.prepare(`SELECT j.* FROM solo_jobs j JOIN pc_actions a ON a.id=j.order_id
        WHERE j.state='queued' AND a.state='expired' AND a.fetched_at IS NULL`).all() as unknown as Job[];
      for (const row of unsent) if (!this.mayHaveStarted(row)) this.remove(row);
      this.db.prepare(`UPDATE solo_jobs SET state=CASE WHEN state IN ('queued','running') THEN 'failed' ELSE state END,
        problem='order_expired',brief=NULL,answer=CASE WHEN state='cleanup_pending' AND work_kind='answer' THEN answer ELSE NULL END,
        clarification=NULL,folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,prior_folder=NULL,
        ssh_evidence=CASE WHEN state='running' AND ssh_target IS NOT NULL THEN COALESCE(ssh_evidence,?) ELSE ssh_evidence END
        WHERE state IN ('queued','running','cleanup_pending') AND problem IS NOT 'pc_disconnected'
        AND EXISTS (SELECT 1 FROM pc_actions a WHERE a.id=solo_jobs.order_id AND a.state='expired')`).run(noSshReceipt);
      this.db.prepare(`UPDATE solo_jobs SET state='failed',problem='folder_approval_expired',brief=NULL,answer=NULL,clarification=NULL,
        folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,prior_folder=NULL
        WHERE state='running' AND folder_request IS NOT NULL AND folder_grant IS NULL
          AND COALESCE(folder_wait_deadline,(SELECT finished_at FROM pc_actions WHERE id=solo_jobs.order_id)+?,created_at+?)<=?`)
        .run(SOLO_ORDER_WAIT_MS, SOLO_ORDER_WAIT_MS, this.now());
      this.db.prepare(`UPDATE solo_jobs SET problem='ssh_approval_expired',brief=NULL,answer=NULL,clarification=NULL,
        folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,ssh_target=NULL,prior_folder=NULL
        WHERE state='failed' AND ssh_target IS NOT NULL AND problem IN (${SSH_JOB_PROBLEMS.map(() => '?').join(',')})
          AND COALESCE((SELECT finished_at FROM pc_actions WHERE id=solo_jobs.order_id),created_at)+?<=?`)
        .run(...SSH_JOB_PROBLEMS, SOLO_ORDER_WAIT_MS, this.now());
      this.db.prepare(`UPDATE solo_jobs SET problem='order_expired',brief=NULL,answer=NULL,clarification=NULL,
        folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,ssh_target=NULL,prior_folder=NULL
        WHERE state='failed' AND problem=? AND COALESCE((SELECT finished_at FROM pc_actions WHERE id=solo_jobs.order_id),created_at)+?<=?`)
        .run(CLIENT_SETUP, SOLO_ORDER_WAIT_MS, this.now());
    });
  }

  pcDisconnected(machine: string): void {
    this.db.prepare(`UPDATE solo_jobs SET state=CASE WHEN state IN ('queued','running') THEN 'failed' ELSE state END,
      problem='pc_disconnected',folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,prior_folder=NULL,
      ssh_evidence=CASE WHEN state='running' AND ssh_target IS NOT NULL AND (folder_request IS NULL OR folder_grant IS NOT NULL)
        THEN COALESCE(ssh_evidence,?) ELSE ssh_evidence END
      WHERE machine_id=? AND state<>'removed'`).run(noSshReceipt, machine);
  }

  private queue(pc: string, job: string, operation: Operation, actor: Actor): string {
    const id = `pca_${randomToken(10)}`, now = this.now();
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'check','queued',?,?,?,?)")
      .run(id, pc, JSON.stringify({ operation, job_id: job }), now, actor.id ?? 'operator', now + SOLO_ORDER_WAIT_MS);
    return id;
  }

  start(input: Start, actor: Actor, validateDestination: () => void, recoverExisting = false) {
    const fingerprint = sha256Hex(JSON.stringify([input.destination_id, input.approval, input.client, input.brief, ...(input.work_kind === 'files' ? ['files'] : []), ...(input.run_as === 'team' ? ['team'] : []), ...(input.ssh_target ? ['ssh', input.ssh_target] : []), ...(input.model ? ['model', input.model] : [])]));
    const startKey = sha256Hex(input.start_key);
    const { row, replayed } = tx(this.db, () => {
      const saved = this.db.prepare('SELECT * FROM solo_jobs WHERE start_key=? ORDER BY created_at,rowid LIMIT 1').get(startKey) as Job | undefined;
      if (saved) {
        if (!recoverExisting && (saved.machine_id !== input.machine_id || (saved.fingerprint && saved.fingerprint !== fingerprint)))
          throw new KeyError('conflict', 'This submission already started a job. Open Active jobs to check it.');
        return { row: saved, replayed: true };
      }
      validateDestination();
      const id = `job_${randomToken(12)}`;
      const order = this.queue(input.machine_id, id, 'solo_start', actor);
      this.db.prepare("INSERT INTO solo_jobs(id,machine_id,start_key,fingerprint,destination,approval,client,state,order_id,brief,created_at,work_kind,coding_client,run_as,ssh_target,model) VALUES (?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?)")
        .run(id, input.machine_id, startKey, fingerprint, input.destination_id, input.approval, input.client === 'hermes' ? 'codex' : input.client, order, input.brief, this.now(), input.work_kind,
          input.client === 'hermes' ? 'hermes' : null, input.run_as, input.ssh_target ?? null, input.model ?? null);
      return { row: this.get(id)!, replayed: false };
    });
    if (row.state === 'queued') this.signal(row.machine_id);
    return { job: this.view(row), ...(replayed ? { replayed: true } : {}) };
  }

  decideFolder(id: string, order: string, grant: FolderGrant | null, actor: Actor, validate: (machine: string, grant: FolderGrant, client: Start['client']) => void) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state !== 'running' || !job.folder_request || job.folder_grant || job.order_id !== order || this.now() >= this.folderDeadline(job))
        throw new KeyError('conflict', 'This folder request has already changed.');
      if (!grant) {
        this.db.prepare("UPDATE solo_jobs SET state='failed', problem='folder_denied', folder_request=NULL, folder_wait_deadline=NULL, prior_folder=NULL WHERE id=?").run(id);
      } else {
        const requested = soloFolder.parse(JSON.parse(job.folder_request));
        const prior = this.priorFolder(job);
        if (prior && (grant.mode === 'edit' || grant.checks || grant.destination_id === prior.grant.destination_id))
          throw new KeyError('denied', 'Choose a different approved folder for read-only access.');
        if (grant.checks && grant.mode !== 'edit') throw new KeyError('invalid_argument', 'Test runs require an editable job copy.');
        if (requested.detected_destination && grant.destination_id !== requested.detected_destination)
          throw new KeyError('denied', 'Choose the exact folder named in the brief.');
        if (grant.mode === 'edit' && (requested.mode === 'read' || (requested.mode !== 'edit' && !requested.detected_destination)))
          throw new KeyError('denied', 'This job only requested read access.');
        validate(job.machine_id, grant, job.coding_client ?? job.client);
        const next = this.queue(job.machine_id, id, 'solo_start', actor);
        this.db.prepare("UPDATE solo_jobs SET folder_grant=?, order_id=?, state='queued', problem=NULL, folder_wait_deadline=NULL WHERE id=?")
          .run(JSON.stringify(grant), next, id);
      }
      return this.get(id)!;
    });
    if (row.state === 'queued') this.signal(row.machine_id);
    return this.view(row);
  }

  retrySsh(id: string, order: string, actor: Actor) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state !== 'failed' || !job.ssh_target || !sshProblem(job.problem) || job.order_id !== order || this.now() >= this.orderDeadline(job))
        throw new KeyError('conflict', 'The SSH approval request has changed.');
      const next = this.queue(job.machine_id, id, 'solo_start', actor);
      this.db.prepare("UPDATE solo_jobs SET order_id=?,state='queued',problem=NULL WHERE id=?").run(next, id);
      return this.get(id)!;
    });
    this.signal(row.machine_id);
    return this.view(row);
  }

  retrySetup(id: string, order: string, actor: Actor) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state !== 'failed' || !setupProblem(job.problem) || job.order_id !== order ||
          (job.problem === CLIENT_SETUP && this.now() >= this.orderDeadline(job)))
        throw new KeyError('conflict', 'This setup problem has already changed.');
      const next = this.queue(job.machine_id, id, 'solo_start', actor);
      this.db.prepare("UPDATE solo_jobs SET order_id=?,state='queued',problem=NULL WHERE id=?").run(next, id);
      return this.get(id)!;
    });
    this.signal(row.machine_id);
    return this.view(row);
  }

  continueText(id: string, order: string, choice: { work_kind: 'files' } | { clarification: string }, actor: Actor,
    validate: (placement: Pick<Start, 'machine_id' | 'destination_id' | 'approval' | 'client' | 'work_kind'>) => void) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      const toFiles = 'work_kind' in choice;
      if (job.state !== 'failed' || job.work_kind !== 'answer' || job.order_id !== order
        || !(toFiles ? isTextContinuation(job.problem) : job.problem === 'needs_clarification'))
        throw new KeyError('conflict', 'This text job has already changed.');
      const workKind = toFiles ? 'files' : 'answer';
      const clarification = toFiles ? job.clarification : [job.clarification, job.answer ? `Question: ${job.answer}\nAnswer: ${choice.clarification.trim()}` : choice.clarification.trim()].filter(Boolean).join('\n\n');
      if (!toFiles && (!choice.clarification.trim() || choice.clarification.length > 1000))
        throw new KeyError('invalid_argument', 'Each clarification must be between 1 and 1,000 characters.');
      if ((clarification?.length ?? 0) > 4000) throw new KeyError('invalid_argument', 'This job reached its clarification limit. Continue with Files or start a new job.');
      validate({ machine_id: job.machine_id, destination_id: job.destination, approval: job.approval, client: job.coding_client ?? job.client, work_kind: workKind });
      const next = this.queue(job.machine_id, id, 'solo_start', actor);
      this.db.prepare("UPDATE solo_jobs SET order_id=?,state='queued',problem=NULL,answer=NULL,work_kind=?,clarification=?,continued_text=1 WHERE id=?")
        .run(next, workKind, clarification, id);
      return this.get(id)!;
    });
    this.signal(row.machine_id);
    return this.view(row);
  }

  abandon(id: string) {
    return tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state === 'removed' || job.problem === 'job_abandoned') return this.view(job);
      if (!['queued', 'running'].includes(job.state)) throw new KeyError('invalid_state', 'This job is no longer waiting or running.');
      if (!this.mayHaveStarted(job)) this.remove(job);
      else {
        this.db.prepare("UPDATE pc_actions SET state='expired', finished_at=? WHERE id=? AND state IN ('queued','fetched')").run(this.now(), job.order_id);
        this.db.prepare(`UPDATE solo_jobs SET state='failed', problem='job_abandoned', brief=NULL, answer=NULL, fingerprint='',
          folder_request=NULL, folder_grant=NULL, folder_wait_deadline=NULL, clarification=NULL, prior_folder=NULL,
          ssh_evidence=CASE WHEN state='running' AND ssh_target IS NOT NULL AND (folder_request IS NULL OR folder_grant IS NOT NULL)
            THEN COALESCE(ssh_evidence,?) ELSE ssh_evidence END,
          ssh_target=NULL WHERE id=?`).run(noSshReceipt, id);
      }
      return this.view(this.get(id)!);
    });
  }

  accept(id: string, actor: Actor, keep?: string[], apply?: boolean, localCleanup?: true) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state === 'removed') return job;
      if (localCleanup) {
        if (!this.canConfirmLocalCleanup(job) || keep || apply !== undefined)
          throw new KeyError('invalid_state', 'Manual cleanup is available after a job or cleanup order has ended and needs a local check.');
        this.remove(job);
        return this.get(id)!;
      }
      if (job.problem && NEEDS_LOCAL_CLEANUP.has(job.problem)) throw new KeyError('invalid_state', 'Check the job folder on the PC and confirm local cleanup.');
      let selection = job.keep_outputs;
      let applyProject = job.apply_project === 1;
      if (job.state === 'cleanup_pending') {
        if (keep && JSON.stringify([...new Set(keep)].sort()) !== selection)
          throw new KeyError('conflict', 'Cleanup already has a saved file selection.');
        if (!job.problem) return job;
        if (apply === false) applyProject = false;
        else if (apply === true && !applyProject) throw new KeyError('conflict', 'This job was accepted without applying changes.');
      } else {
        const offered = this.outputs(job);
        if (offered.length && keep === undefined) throw new KeyError('invalid_argument', 'Choose which files to keep.');
        applyProject = apply === true;
        if (applyProject && (job.state !== 'ready' || !job.project_review || !projectReview.parse(JSON.parse(job.project_review)).can_apply))
          throw new KeyError('invalid_state', 'This patch can only be kept as a file.');
        const wanted = [...new Set([...(keep ?? []), ...(applyProject ? ['project-changes.patch'] : [])])].sort();
        if (wanted.some(name => !offered.some(file => file.name === name)))
          throw new KeyError('invalid_argument', 'A selected file is not part of this job.');
        selection = JSON.stringify(wanted);
      }
      if (!['ready', 'failed', 'cleanup_pending'].includes(job.state)) throw new KeyError('invalid_state', 'The job is still running.');
      const order = this.queue(job.machine_id, job.id, 'solo_cleanup', actor);
      this.db.prepare(`UPDATE solo_jobs SET state='cleanup_pending',brief=NULL,
        answer=CASE WHEN work_kind='answer' AND state IN ('ready','cleanup_pending') THEN answer ELSE NULL END,
        clarification=NULL,fingerprint='',problem=NULL,project_review=NULL,team_receipt=NULL,keep_outputs=?,apply_project=?,order_id=?,
        folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,ssh_target=NULL,prior_folder=NULL WHERE id=?`)
        .run(selection, applyProject ? 1 : 0, order, id);
      return this.get(id)!;
    });
    if (row.state === 'cleanup_pending') this.signal(row.machine_id);
    return this.view(row);
  }

  plan(machine: string, order: string, id: string, features: { files?: boolean; folders?: boolean; preflight?: boolean; additionalSource?: boolean; ssh?: boolean; edits?: boolean; claude?: boolean; hermes?: boolean; hermesModel?: boolean; teams?: boolean; apply?: boolean } = {}) {
    const job = this.get(id);
    const fetched = this.db.prepare("SELECT result FROM pc_actions WHERE id=? AND machine_id=? AND state='fetched'").get(order, machine) as { result: string | null } | undefined;
    if (!job || job.machine_id !== machine || job.order_id !== order || !fetched)
      throw new KeyError('not_found', 'Job order not found.');
    const unsupported = (problem: SetupProblem, message: string): never => {
      // Another copy of the connector can ask for the same order. Only close it if a plan has not already been issued.
      if (job.state === 'queued' || (job.state === 'cleanup_pending' && !fetched.result)) {
        tx(this.db, () => {
          this.db.prepare("UPDATE pc_actions SET state='failed',finished_at=?,result=? WHERE id=?")
            .run(this.now(), JSON.stringify({ problem }), order);
          this.db.prepare("UPDATE solo_jobs SET state=CASE WHEN state='cleanup_pending' THEN state ELSE 'failed' END,problem=? WHERE id=?")
            .run(problem, id);
        });
      }
      throw new KeyError('invalid_state', message);
    };
    if (job.state === 'cleanup_pending') {
      if (job.work_kind === 'files' && !features.files) unsupported('requires_file_jobs', 'This order requires a connector with file job support.');
      if (job.apply_project && !features.apply) unsupported('requires_patch_apply', 'This order requires patch application support.');
      if (!fetched.result) this.db.prepare('UPDATE pc_actions SET result=? WHERE id=?').run(JSON.stringify({ plan_issued: true }), order);
      return { job_id: id, operation: 'solo_cleanup', work_kind: job.work_kind, apply_project: job.apply_project === 1,
        keep: JSON.parse(job.keep_outputs ?? '[]'), catalog: this.outputs(job) };
    }
    if (job.state !== 'queued' && job.state !== 'running') throw new KeyError('not_found', 'Job order not found.');
    if (job.run_as === 'team' && !features.teams) unsupported('requires_team_jobs', 'This order requires support for temporary teams.');
    if (job.work_kind === 'files' && !features.files) unsupported('requires_file_jobs', 'This order requires a connector with file job support.');
    if (job.ssh_target && !features.ssh) unsupported('requires_ssh_jobs', 'This order requires a connector that supports SSH verification.');
    const client = job.coding_client ?? job.client;
    if (client === 'hermes' && !features.hermes) unsupported('requires_hermes_jobs', 'This order requires support for Hermes file jobs.');
    if (job.model && !features.hermesModel)
      unsupported('requires_hermes_job_model', 'Update this PC’s connector to use a selected Hermes model.');
    if (job.work_kind === 'files' && client === 'claude' && !features.claude)
      unsupported('requires_claude_jobs', 'This order requires support for Claude file jobs.');
    const source = job.folder_grant ? soloFolderGrant.parse(JSON.parse(job.folder_grant)) : null;
    const prior = this.priorFolder(job);
    const additionalSource = features.files && features.folders && features.additionalSource;
    if (source && (!features.folders || ((prior?.grant ?? source).mode === 'edit' && !features.edits)))
      unsupported('requires_project_access', 'This order requires project access support.');
    if (prior && !additionalSource) unsupported('requires_project_access', 'This job requires a connector that supports a second folder.');
    const registerSsh = job.work_kind === 'files' && features.ssh && !job.ssh_target;
    if ((source && additionalSource && !prior) || registerSsh) this.db.prepare("UPDATE pc_actions SET result=json_patch(COALESCE(result,'{}'),?) WHERE id=?")
      .run(JSON.stringify({ plan_issued: true, ...(source && additionalSource && !prior ? { additional_source: true } : {}),
        ...(registerSsh ? { register_ssh_target: true } : {}) }), order);
    const clientRetry = job.folder_request && (this.db.prepare(`SELECT id FROM pc_actions WHERE machine_id=? AND kind='check'
      AND state='failed' AND json_extract(payload,'$.operation')='solo_start' AND json_extract(payload,'$.job_id')=?
      AND json_extract(result,'$.problem')=? ORDER BY finished_at DESC,rowid DESC LIMIT 1`).get(machine, id, CLIENT_SETUP) as { id: string } | undefined);
    this.db.prepare("UPDATE solo_jobs SET state='running' WHERE id=? AND state='queued'").run(id);
    return { job_id: id, operation: 'solo_start', destination_id: job.destination, approval: job.approval, client, brief: job.brief, work_kind: job.work_kind, run_as: job.run_as,
      ...(job.model ? { model: job.model } : {}),
      ...(job.work_kind === 'files' && (client === 'codex' || client === 'claude') ? { renewable: true as const } : {}),
      ...(job.clarification ? { clarification: job.clarification } : {}), ...(job.continued_text ? { continued_text: true } : {}),
      ...(job.work_kind === 'answer' ? { text_actions: true as const } : { folder_diagnostics: true as const }),
      ...(additionalSource ? { additional_source: true as const, ...(prior ? { sources: [prior] } : {}) } : {}),
      ...(source ? { client_setup_retry: true as const, ...(clientRetry ? { retry_client_from: clientRetry.id } : {}) } : {}),
      ...(source ? { source } : {}), ...(job.ssh_target ? { ssh_target: job.ssh_target, ssh_evidence: true } : {}),
      ...(registerSsh ? { register_ssh_target: true as const } : {}),
      ...(job.work_kind === 'files' && features.folders && features.preflight && !job.folder_request && !source ? { folder_preflight: true } : {}) };
  }

  /** Record the target of an active Files job before approval or remote work can continue. */
  registerSshTarget(machine: string, order: string, id: string, alias: string) {
    return tx(this.db, () => {
      const job = this.get(id);
      const fetched = this.db.prepare(`SELECT 1 FROM pc_actions WHERE id=? AND machine_id=? AND kind='check'
        AND state='fetched' AND expires_at>? AND json_extract(payload,'$.operation')='solo_start'
        AND json_extract(payload,'$.job_id')=? AND json_extract(result,'$.register_ssh_target')=1`)
        .get(order, machine, this.now(), id);
      if (!job || job.machine_id !== machine || job.order_id !== order || job.state !== 'running' ||
          job.work_kind !== 'files' || (job.folder_request && !job.folder_grant) || !fetched)
        throw new KeyError('not_found', 'Active SSH job order not found.');
      if (job.ssh_target && job.ssh_target !== alias) throw new KeyError('conflict', 'This job already has an SSH target.');
      if (!job.ssh_target) this.db.prepare('UPDATE solo_jobs SET ssh_target=? WHERE id=?').run(alias, id);
      return { ok: true as const };
    });
  }

  receive(machine: string, order: string, state: 'done' | 'failed', result: z.infer<typeof soloResult>) {
    const row = this.db.prepare('SELECT * FROM solo_jobs WHERE machine_id=? AND order_id=?').get(machine, order) as Job | undefined;
    if (!row) throw new KeyError('not_found', 'Job order not found.');
    if (row.state === 'cleanup_pending') {
      if (state === 'done' && result === null) {
        this.remove(row);
      }
      else if (state === 'failed' && result && 'problem' in result) this.db.prepare('UPDATE solo_jobs SET problem=? WHERE id=?').run(result.problem, row.id);
      else throw new KeyError('invalid_argument', 'Invalid cleanup result.');
    } else if (row.state === 'queued' || row.state === 'running') {
      if (state === 'done' && result && 'folder_request' in result && row.work_kind === 'files') {
        const ask: FolderRequest = result.folder_request;
        let prior = this.priorFolder(row);
        if (result.next_source) {
          const issued = this.db.prepare("SELECT 1 FROM pc_actions WHERE id=? AND json_extract(result,'$.additional_source')=1").get(order);
          if (!issued || row.state !== 'running' || !row.folder_request || !row.folder_grant || prior || result.unavailable || result.mismatch || ask.mode === 'edit')
            throw new KeyError('invalid_argument', 'This job cannot request an additional folder.');
          const folder = soloFolder.parse(JSON.parse(row.folder_request));
          const grant = soloFolderGrant.parse(JSON.parse(row.folder_grant));
          if (folderPathKey(ask.path) === folderPathKey(folder.path) || ask.detected_destination === grant.destination_id)
            throw new KeyError('conflict', 'This folder is already approved for the job.');
          prior = { folder, grant };
        } else if (row.folder_request && JSON.stringify(ask) !== row.folder_request) {
          throw new KeyError('conflict', 'The requested folder changed.');
        }
        if (!result.next_source && Boolean(row.folder_grant) !== Boolean(result.unavailable))
          throw new KeyError('invalid_argument', 'Invalid folder request result.');
        if (result.mismatch && !result.unavailable) throw new KeyError('invalid_argument', 'Invalid folder mismatch result.');
        this.db.prepare("UPDATE solo_jobs SET state='running',folder_request=?,folder_grant=NULL,prior_folder=?,problem=?,outputs=COALESCE(?,outputs),folder_wait_deadline=? WHERE id=?")
          .run(JSON.stringify(ask), prior ? JSON.stringify(prior) : null, result.mismatch ? 'source_mismatch' : result.unavailable ? 'source_unavailable' : null, result.outputs ? JSON.stringify(result.outputs) : null, this.now() + SOLO_ORDER_WAIT_MS, row.id);
        return;
      }
      if (state === 'failed' && result && 'problem' in result && row.ssh_target && sshProblem(result.problem)) {
        this.db.prepare("UPDATE solo_jobs SET state='failed',problem=? WHERE id=?").run(result.problem, row.id);
        return;
      }
      if (state === 'failed' && result && 'problem' in result && result.problem === CLIENT_SETUP) {
        if (row.state !== 'running' || !row.folder_request || !row.folder_grant || result.ssh || result.outputs || result.review || result.team || result.question)
          throw new KeyError('invalid_argument', 'A client setup retry requires an approved folder and a pre-launch result.');
        this.db.prepare("UPDATE solo_jobs SET state='failed',problem=? WHERE id=?").run(CLIENT_SETUP, row.id);
        return;
      }
      const files = result && 'outputs' in result && result.outputs !== undefined ? result.outputs : null;
      if (files && row.work_kind !== 'files') throw new KeyError('invalid_argument', 'File results require a file job.');
      const catalog = files ? JSON.stringify(files) : null;
      const review = result && 'review' in result && result.review ? result.review : null;
      const editable = this.priorFolder(row)?.grant ?? (row.folder_grant ? soloFolderGrant.parse(JSON.parse(row.folder_grant)) : null);
      if (review && (editable?.mode !== 'edit' || !files?.some(f => f.name === 'project-changes.patch')))
        throw new KeyError('invalid_argument', 'A diff requires an approved project edit and its patch file.');
      const reviewJson = review ? JSON.stringify(review) : null;
      const team = result && 'team' in result && result.team ? result.team : null;
      if ((team && row.run_as !== 'team') || (row.run_as === 'team' && state === 'done' && !team?.every(member => member.completed)))
        throw new KeyError('invalid_argument', 'Invalid temporary team result.');
      const receipt = team ? JSON.stringify(team) : null;
      const ssh = result && 'ssh' in result && result.ssh ? result.ssh : null;
      if (ssh && !row.ssh_target) throw new KeyError('invalid_argument', 'SSH evidence requires an SSH job.');
      const evidence = ssh ? JSON.stringify(ssh) : null;
      const success = state === 'done' && result && 'answer' in result && (row.work_kind === 'answer' || files?.length) ? result : null;
      if (success && (!row.ssh_target || (ssh?.verification === 'passed' && ssh.attempted > 0))) {
        this.db.prepare("UPDATE solo_jobs SET state='ready',answer=?,outputs=?,project_review=?,team_receipt=?,ssh_evidence=?,folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,prior_folder=NULL WHERE id=?")
          .run(success.answer, catalog, reviewJson, receipt, evidence, row.id);
        return;
      }
      const failure = state === 'failed' && result && 'problem' in result ? result : null;
      if (!success && !failure) throw new KeyError('invalid_argument', 'Invalid job result.');
      const problem = failure?.problem ?? (ssh?.verification === 'failed' ? 'ssh_verification_failed' : ssh?.verification === 'unknown' ? 'ssh_outcome_unknown' : 'ssh_verification_required');
      if (isTextContinuation(problem) && row.work_kind !== 'answer') throw new KeyError('invalid_argument', 'This continuation requires a text job.');
      this.db.prepare("UPDATE solo_jobs SET state='failed',problem=?,answer=?,outputs=COALESCE(?,outputs),project_review=?,team_receipt=?,ssh_evidence=?,folder_request=NULL,folder_grant=NULL,folder_wait_deadline=NULL,prior_folder=NULL WHERE id=?")
        .run(problem, failure?.problem === 'needs_clarification' ? failure.question ?? null : null, catalog, reviewJson, receipt,
          evidence ?? (row.ssh_target && (success || problem === 'ssh_outcome_unknown') ? noSshReceipt : null), row.id);
      if (success) return 'failed' as const;
    }
  }
}
