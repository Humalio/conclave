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
const needsLocalCleanup = (problem: string | null) => problem === 'pc_disconnected' || problem === 'order_expired' || problem === 'job_abandoned';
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
export const soloProblem = z.enum(['destination_changed', 'client_missing', 'interrupted', 'no_answer', 'cleanup_off', 'workspace_changed', 'workspace_not_empty', 'filesystem', 'file_run_failed', 'outputs_changed', 'export_failed', 'folder_denied', 'source_unavailable', 'model_credentials', 'apply_unavailable', 'project_changed', 'pc_disconnected', 'order_expired', ...SSH_JOB_PROBLEMS]);
const projectReview = z.object({ preview: z.string().max(20000), truncated: z.boolean(), can_apply: z.boolean().optional(), changed_files: z.number().int().min(1).max(12),
  checks: z.array(z.object({ file: z.string().max(500), operation: z.enum(['syntax', 'node_test']), passed: z.boolean(), unavailable: z.literal(true).optional() }).strict()).max(13) }).strict();
export const soloResult = z.object({ answer: z.string().trim().min(1).max(4000), outputs: outputs.optional(), review: projectReview.optional(), team: teamReceipt.optional() }).strict()
  .or(z.object({ problem: soloProblem, outputs: outputs.optional(), review: projectReview.optional(), team: teamReceipt.optional() }).strict())
  .or(z.object({ folder_request: soloFolder, unavailable: z.literal(true).optional(), outputs: outputs.optional() }).strict()).or(z.null());

type State = 'queued' | 'running' | 'ready' | 'failed' | 'cleanup_pending' | 'removed';
type Job = { id: string; machine_id: string; start_key: string; fingerprint: string; destination: string; approval: string;
  client: z.infer<typeof soloClient>; coding_client: 'hermes' | null; state: State; order_id: string; brief: string | null; answer: string | null; problem: string | null; created_at: number;
  work_kind: z.infer<typeof soloWorkKind>; outputs: string | null; keep_outputs: string | null; folder_request: string | null; folder_grant: string | null; project_review: string | null; team_receipt: string | null; apply_project: number; ssh_target: string | null; run_as: z.infer<typeof soloRunAs> };
type Start = { machine_id: string; destination_id: string; approval: string; client: z.infer<typeof workClient>; brief: string; start_key: string; work_kind: Job['work_kind']; run_as: Job['run_as']; ssh_target?: string };
type Operation = 'solo_start' | 'solo_cleanup';

export class SoloJobs {
  constructor(private db: Db, private now: () => number, private signal: (pc: string) => void) {}

  private get(id: string): Job | undefined {
    return this.db.prepare('SELECT * FROM solo_jobs WHERE id=?').get(id) as Job | undefined;
  }

  private view(row: Job) {
    return { id: row.id, machine_id: row.machine_id, destination_id: row.destination, client: row.coding_client ?? row.client,
      state: row.folder_request && !row.folder_grant && row.state === 'running' ? 'waiting_for_folder'
        : row.state === 'failed' && row.ssh_target && sshProblem(row.problem) ? 'waiting_for_ssh' : row.state,
      ...(row.ssh_target ? { ssh_target: row.ssh_target, ...(row.state === 'failed' && sshProblem(row.problem) ? { retry_order: row.order_id } : {}) } : {}),
      folder_request: row.folder_request && !row.folder_grant && row.state === 'running'
        ? { ...soloFolder.parse(JSON.parse(row.folder_request)), order: row.order_id } : null,
      brief: row.brief, answer: row.answer, problem: row.problem, created_at: row.created_at,
      ...(needsLocalCleanup(row.problem) ? { local_cleanup: true } : {}),
      review: row.project_review ? projectReview.parse(JSON.parse(row.project_review)) : null,
      run_as: row.run_as, team: row.team_receipt ? teamReceipt.parse(JSON.parse(row.team_receipt)) : null,
      work_kind: row.work_kind, outputs: row.state === 'cleanup_pending' ? [] : this.outputs(row), export_folder: row.work_kind === 'files' ? row.id + '-kept' : null };
  }

  private outputs(row: Job): z.infer<typeof outputs> {
    return row.outputs ? outputs.parse(JSON.parse(row.outputs)) : [];
  }

  active() {
    return (this.db.prepare("SELECT * FROM solo_jobs WHERE state<>'removed' ORDER BY created_at,id").all() as unknown as Job[]).map(row => this.view(row));
  }

  private remove(row: Job): void {
    this.db.prepare(`UPDATE solo_jobs SET state='removed',destination='',approval='',keep_outputs=NULL,outputs=NULL,
      apply_project=0,problem=NULL,client='codex',coding_client=NULL,work_kind='answer',run_as='agent',order_id='',
      brief=NULL,answer=NULL,fingerprint='',project_review=NULL,team_receipt=NULL,folder_request=NULL,folder_grant=NULL,ssh_target=NULL WHERE id=?`).run(row.id);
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
        problem='order_expired',brief=NULL,answer=NULL,folder_request=NULL,folder_grant=NULL
        WHERE state IN ('queued','running','cleanup_pending') AND problem IS NOT 'pc_disconnected'
        AND EXISTS (SELECT 1 FROM pc_actions a WHERE a.id=solo_jobs.order_id AND a.state='expired')`).run();
    });
  }

  pcDisconnected(machine: string): void {
    this.db.prepare(`UPDATE solo_jobs SET state=CASE WHEN state IN ('queued','running') THEN 'failed' ELSE state END,
      problem='pc_disconnected',folder_request=NULL,folder_grant=NULL WHERE machine_id=? AND state<>'removed'`).run(machine);
  }

  private queue(pc: string, job: string, operation: Operation, actor: Actor): string {
    const id = `pca_${randomToken(10)}`, now = this.now();
    this.db.prepare("INSERT INTO pc_actions(id,machine_id,kind,state,payload,created_at,created_by,expires_at) VALUES (?,?,'check','queued',?,?,?,?)")
      .run(id, pc, JSON.stringify({ operation, job_id: job }), now, actor.id ?? 'operator', now + SOLO_ORDER_WAIT_MS);
    return id;
  }

  start(input: Start, actor: Actor, validateDestination: () => void) {
    const fingerprint = sha256Hex(JSON.stringify([input.destination_id, input.approval, input.client, input.brief, ...(input.work_kind === 'files' ? ['files'] : []), ...(input.run_as === 'team' ? ['team'] : []), ...(input.ssh_target ? ['ssh', input.ssh_target] : [])]));
    const startKey = sha256Hex(input.start_key);
    const row = tx(this.db, () => {
      const saved = this.db.prepare('SELECT * FROM solo_jobs WHERE machine_id=? AND start_key=?').get(input.machine_id, startKey) as Job | undefined;
      if (saved) {
        if (saved.fingerprint && saved.fingerprint !== fingerprint) throw new KeyError('conflict', 'This start key belongs to a different job.');
        return saved;
      }
      validateDestination();
      const id = `job_${randomToken(12)}`;
      const order = this.queue(input.machine_id, id, 'solo_start', actor);
      this.db.prepare("INSERT INTO solo_jobs(id,machine_id,start_key,fingerprint,destination,approval,client,state,order_id,brief,created_at,work_kind,coding_client,run_as,ssh_target) VALUES (?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?)")
        .run(id, input.machine_id, startKey, fingerprint, input.destination_id, input.approval, input.client === 'hermes' ? 'codex' : input.client, order, input.brief, this.now(), input.work_kind,
          input.client === 'hermes' ? 'hermes' : null, input.run_as, input.ssh_target ?? null);
      return this.get(id)!;
    });
    if (row.state === 'queued') this.signal(row.machine_id);
    return this.view(row);
  }

  decideFolder(id: string, order: string, grant: FolderGrant | null, actor: Actor, validate: (machine: string, grant: FolderGrant, client: Start['client']) => void) {
    const row = tx(this.db, () => {
      const job = this.get(id);
      if (!job) throw new KeyError('not_found', 'Job not found.');
      if (job.state !== 'running' || !job.folder_request || job.folder_grant || job.order_id !== order)
        throw new KeyError('conflict', 'This folder request has already changed.');
      if (!grant) {
        this.db.prepare("UPDATE solo_jobs SET state='failed', problem='folder_denied', folder_request=NULL WHERE id=?").run(id);
      } else {
        const requested = soloFolder.parse(JSON.parse(job.folder_request));
        if (grant.checks && grant.mode !== 'edit') throw new KeyError('invalid_argument', 'Test runs require an editable job copy.');
        if (requested.detected_destination && grant.destination_id !== requested.detected_destination)
          throw new KeyError('denied', 'Choose the exact folder named in the brief.');
        if (grant.mode === 'edit' && requested.mode !== 'edit' && !requested.detected_destination) throw new KeyError('denied', 'This job only requested read access.');
        validate(job.machine_id, grant, job.coding_client ?? job.client);
        const next = this.queue(job.machine_id, id, 'solo_start', actor);
        this.db.prepare("UPDATE solo_jobs SET folder_grant=?, order_id=?, state='queued', problem=NULL WHERE id=?")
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
      if (job.state !== 'failed' || !job.ssh_target || !sshProblem(job.problem) || job.order_id !== order)
        throw new KeyError('conflict', 'The SSH approval request has changed.');
      const next = this.queue(job.machine_id, id, 'solo_start', actor);
      this.db.prepare("UPDATE solo_jobs SET order_id=?,state='queued',problem=NULL WHERE id=?").run(next, id);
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
          folder_request=NULL, folder_grant=NULL, ssh_target=NULL WHERE id=?`).run(id);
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
        if (!needsLocalCleanup(job.problem) || keep || apply !== undefined)
          throw new KeyError('invalid_state', 'Manual cleanup can only be confirmed for a job whose PC order ended.');
        this.remove(job);
        return this.get(id)!;
      }
      if (needsLocalCleanup(job.problem)) throw new KeyError('invalid_state', 'Check the job folder on the PC and confirm local cleanup.');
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
      this.db.prepare("UPDATE solo_jobs SET state='cleanup_pending',brief=NULL,answer=NULL,fingerprint='',problem=NULL,project_review=NULL,team_receipt=NULL,keep_outputs=?,apply_project=?,order_id=?,folder_request=NULL,folder_grant=NULL,ssh_target=NULL WHERE id=?").run(selection, applyProject ? 1 : 0, order, id);
      return this.get(id)!;
    });
    if (row.state === 'cleanup_pending') this.signal(row.machine_id);
    return this.view(row);
  }

  plan(machine: string, order: string, id: string, features: { files?: boolean; folders?: boolean; preflight?: boolean; ssh?: boolean; edits?: boolean; claude?: boolean; hermes?: boolean; teams?: boolean; apply?: boolean } = {}) {
    const job = this.get(id);
    if (!job || job.machine_id !== machine || job.order_id !== order ||
        !this.db.prepare("SELECT 1 FROM pc_actions WHERE id=? AND machine_id=? AND state='fetched'").get(order, machine))
      throw new KeyError('not_found', 'Job order not found.');
    if (job.run_as === 'team' && !features.teams) throw new KeyError('invalid_state', 'This order requires support for temporary teams.');
    if (job.work_kind === 'files' && !features.files) throw new KeyError('invalid_state', 'This order requires a connector with file job support.');
    if (job.state === 'cleanup_pending') {
      if (job.apply_project && !features.apply) throw new KeyError('invalid_state', 'This order requires patch application support.');
      return { job_id: id, operation: 'solo_cleanup', work_kind: job.work_kind, apply_project: job.apply_project === 1,
        keep: JSON.parse(job.keep_outputs ?? '[]'), catalog: this.outputs(job) };
    }
    if (job.ssh_target && !features.ssh) throw new KeyError('invalid_state', 'This order requires a connector with SSH job support.');
    const client = job.coding_client ?? job.client;
    if (client === 'hermes' && !features.hermes) throw new KeyError('invalid_state', 'This order requires support for Hermes file jobs.');
    if (job.work_kind === 'files' && client === 'claude' && !features.claude)
      throw new KeyError('invalid_state', 'This order requires support for Claude file jobs.');
    const source = job.folder_grant ? soloFolderGrant.parse(JSON.parse(job.folder_grant)) : null;
    if (source && (!features.folders || (source.mode === 'edit' && !features.edits)))
      throw new KeyError('invalid_state', 'This order requires project access support.');
    if (job.state !== 'queued' && job.state !== 'running') throw new KeyError('not_found', 'Job order not found.');
    this.db.prepare("UPDATE solo_jobs SET state='running' WHERE id=? AND state='queued'").run(id);
    return { job_id: id, operation: 'solo_start', destination_id: job.destination, approval: job.approval, client, brief: job.brief, work_kind: job.work_kind, run_as: job.run_as,
      ...(source ? { source } : {}), ...(job.ssh_target ? { ssh_target: job.ssh_target } : {}),
      ...(job.work_kind === 'files' && features.folders && features.preflight && !job.folder_request && !source ? { folder_preflight: true } : {}) };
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
        if (row.folder_request && JSON.stringify(ask) !== row.folder_request)
          throw new KeyError('conflict', 'The requested folder changed.');
        if (Boolean(row.folder_grant) !== Boolean(result.unavailable))
          throw new KeyError('invalid_argument', 'Invalid folder request result.');
        this.db.prepare("UPDATE solo_jobs SET state='running',folder_request=?,folder_grant=NULL,problem=?,outputs=COALESCE(?,outputs) WHERE id=?")
          .run(JSON.stringify(ask), result.unavailable ? 'source_unavailable' : null, result.outputs ? JSON.stringify(result.outputs) : null, row.id);
        return;
      }
      if (state === 'failed' && result && 'problem' in result && row.ssh_target && sshProblem(result.problem)) {
        this.db.prepare("UPDATE solo_jobs SET state='failed',problem=? WHERE id=?").run(result.problem, row.id);
        return;
      }
      const files = result && 'outputs' in result && result.outputs !== undefined ? result.outputs : null;
      if (files && row.work_kind !== 'files') throw new KeyError('invalid_argument', 'File results require a file job.');
      const catalog = files ? JSON.stringify(files) : null;
      const review = result && 'review' in result && result.review ? result.review : null;
      if (review && (!row.folder_grant || soloFolderGrant.parse(JSON.parse(row.folder_grant)).mode !== 'edit' || !files?.some(f => f.name === 'project-changes.patch')))
        throw new KeyError('invalid_argument', 'A diff requires an approved project edit and its patch file.');
      const reviewJson = review ? JSON.stringify(review) : null;
      const team = result && 'team' in result && result.team ? result.team : null;
      if ((team && row.run_as !== 'team') || (row.run_as === 'team' && state === 'done' && !team?.every(member => member.completed)))
        throw new KeyError('invalid_argument', 'Invalid temporary team result.');
      const receipt = team ? JSON.stringify(team) : null;
      if (state === 'done' && result && 'answer' in result && (row.work_kind === 'answer' || files?.length))
        this.db.prepare("UPDATE solo_jobs SET state='ready',answer=?,outputs=?,project_review=?,team_receipt=?,folder_request=NULL,folder_grant=NULL WHERE id=?").run(result.answer, catalog, reviewJson, receipt, row.id);
      else if (state === 'failed' && result && 'problem' in result)
        this.db.prepare("UPDATE solo_jobs SET state='failed',problem=?,outputs=COALESCE(?,outputs),project_review=?,team_receipt=?,folder_request=NULL,folder_grant=NULL WHERE id=?").run(result.problem, catalog, reviewJson, receipt, row.id);
      else throw new KeyError('invalid_argument', 'Invalid job result.');
    }
  }
}
