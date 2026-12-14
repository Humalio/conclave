import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { tx, type Db } from '../db/db.js';
import { KeyError, StatusError, type Keys } from '../keys/keys.js';
import type { Connector } from '../connector/connector.js';
import type { People } from '../modules/people.js';
import type { Actor, Audit } from '../audit/audit.js';
import { boundOperatorSeat } from '../admin/operatorSeat.js';
import { BUNDLE_MAX, validateBundle } from './bundle.js';

const adminPath = '/api/projects/:id/repository';
const pcPath = '/connector/v1/project-repositories';
const hash = z.string().regex(/^[a-f0-9]{40}$/);
const branchName = z
  .string()
  .max(180)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/)
  .refine(
    (s) =>
      s !== 'HEAD' &&
      !s.includes('..') &&
      !s.endsWith('.') &&
      s.split('/').every((p) => p && !p.startsWith('.') && !p.endsWith('.lock'))
  );
const absent = () => new StatusError('not_found', 'No such project repository or attachment.', 404);
const conflict = (message: string) => new StatusError('conflict', message, 409);
const params = (req: FastifyRequest) => req.params as { id: string; attachment: string; kind: string };
type Binding = {
  id: string;
  project_id: string;
  machine_id: string;
  destination_id: string;
  approval: string;
  branch: string;
  owner: string;
  machine_label: string;
  destination_label: string;
  head: string | null;
  status: string;
  checkpoint: string | null;
  unselected: number | null;
  observed_at: number | null;
  resume_head: string | null;
};
interface Deps {
  db: Db;
  keys: Keys;
  users: People;
  connector: Connector;
  audit: Audit;
  dataDir: string;
  pcOwner: (id: string) => string | null;
  additionalAccounts: () => boolean;
}

export class ProjectRepositories {
  constructor(private readonly d: Deps) {}
  private settings(id: string) {
    const row = this.d.db
      .prepare('SELECT enabled, repository_members FROM project_repositories WHERE project_id=?')
      .get(id) as { enabled: number; repository_members: string } | undefined;
    return { enabled: !!row?.enabled, members: JSON.parse(row?.repository_members ?? '[]') as string[] };
  }
  private account(owner: string) {
    const u = this.d.users.row(owner);
    if (
      !u ||
      u.status !== 'active' ||
      this.d.users.isExpired(u) ||
      !this.d.users.ready(u) ||
      (!this.d.additionalAccounts() && (owner !== boundOperatorSeat(this.d.db) || u.role !== 'admin' || u.external))
    )
      return null;
    return u;
  }
  /** The audit actor for a folder's owner, with their role at the time of the action: a member is recorded as a member. */
  private actor(owner: string): Actor {
    return { kind: 'admin', id: owner, role: this.d.users.row(owner)?.role === 'member' ? 'member' : 'admin' };
  }
  private projectGrant(owner: string, project: string) {
    const u = this.account(owner);
    if (!u || u.role !== 'member') return false;
    const g = this.d.users.memberScope(owner, !!u.external).grants.get(project);
    return !!g?.components.has('blueprint') && g.may_export && g.collab !== 'viewer';
  }
  private can(owner: string, project: string) {
    const u = this.account(owner);
    return (
      !!u && (u.role === 'admin' || (this.settings(project).members.includes(owner) && this.projectGrant(owner, project)))
    );
  }
  /**
   * The folders on a PC this account may attach to this project: the PC user approved each for repository sync with this hub and named
   * this project in the approval. A PC with a linked owner offers them to that owner only; one without, to an admin. An approval that
   * names no project (made by a connector before approvals named one) is offered to no project.
   */
  private destinations(pc: string, owner: string, project: string) {
    const { connector, keys } = this.d;
    const linked = this.d.pcOwner(pc);
    if (
      (linked ? linked !== owner : this.account(owner)?.role !== 'admin') ||
      keys.machine(pc)?.status !== 'active' ||
      connector.measureOnly(pc) ||
      connector.isLocked(pc) ||
      connector.disconnected(pc)
    )
      return [];
    return (connector.status(pc).destinations ?? []).filter((d) => d.repository_approval && d.repository_project === project);
  }
  private head(project: string, branch: string, owner: string) {
    const row = this.d.db
      .prepare('SELECT head FROM repository_bundles WHERE project_id=? AND branch=? AND owner=?')
      .get(project, branch, owner);
    return (row?.head ?? null) as string | null;
  }
  private allowed(b: Binding) {
    return (
      this.settings(b.project_id).enabled &&
      this.can(b.owner, b.project_id) &&
      this.destinations(b.machine_id, b.owner, b.project_id).some((d) => d.id === b.destination_id && d.repository_approval === b.approval)
    );
  }
  private view(b: Binding) {
    return {
      id: b.id,
      project_id: b.project_id,
      machine_id: b.machine_id,
      destination_id: b.destination_id,
      approval: b.approval,
      branch: b.branch,
      head: this.head(b.project_id, b.branch, ''),
      checkpoint: this.head(b.project_id, b.branch, b.owner),
      resume: !!b.resume_head,
      resume_head: b.resume_head
    };
  }
  registerAdmin(api: FastifyInstance) {
    const { db, users, keys, audit } = this.d;
    const who = (req: FastifyRequest) => {
      const owner = req.admin!.id,
        project = params(req).id;
      if (!db.prepare('SELECT id FROM projects WHERE id=?').get(project) || !this.can(owner, project)) throw absent();
      return { owner, project };
    };
    api.get(adminPath, async (req) => {
      const { owner, project } = who(req),
        cfg = this.settings(project),
        admin = this.account(owner)?.role === 'admin';
      const attachments = db
        .prepare(
          'SELECT * FROM repository_attachments WHERE project_id=? AND owner=? ORDER BY machine_label,destination_label'
        )
        .all(project, owner) as unknown as Binding[];
      const branches = db
        .prepare(
          "SELECT DISTINCT branch FROM repository_bundles WHERE project_id=? AND owner IN ('',?) UNION SELECT branch FROM repository_attachments WHERE project_id=? AND owner=? ORDER BY branch"
        )
        .all(project, owner, project, owner)
        .map((row) => ({
          branch: String(row.branch),
          head: this.head(project, String(row.branch), ''),
          checkpoint: this.head(project, String(row.branch), owner)
        }));
      const eligible_pcs = keys
        .machines()
        .map((pc) => ({
          id: pc.id,
          label: pc.name,
          destinations: this.destinations(pc.id, owner, project).map((d) => ({ id: d.id, label: d.label }))
        }))
        .filter((pc) => pc.destinations.length);
      return {
        enabled: cfg.enabled,
        can_manage: admin,
        head: this.head(project, 'main', ''),
        checkpoint: this.head(project, 'main', owner),
        branches,
        eligible_pcs,
        candidates: admin
          ? users
              .projectPeople(project)
              .filter((p) => this.projectGrant(p.id, project))
              .map((p) => ({ id: p.id, name: p.name }))
          : [],
        repository_members: admin ? cfg.members : [],
        attachments: attachments.map((b) => ({
          id: b.id,
          machine_id: b.machine_id,
          machine_label: b.machine_label,
          destination_id: b.destination_id,
          destination_label: b.destination_label,
          branch: b.branch,
          head: b.head,
          checkpoint: b.checkpoint,
          unselected: b.unselected,
          status: b.status,
          observed_at: b.observed_at,
          resume: !!b.resume_head
        }))
      };
    });
    api.put(adminPath, async (req) => {
      const { owner, project } = who(req);
      if (this.account(owner)?.role !== 'admin') throw absent();
      const input = z
        .object({ enabled: z.boolean(), repository_members: z.array(z.string().max(100)).max(100).optional() })
        .strict()
        .parse(req.body);
      const members = input.repository_members ? [...new Set(input.repository_members)] : this.settings(project).members;
      if (input.repository_members && members.some((id) => !this.projectGrant(id, project)))
        throw new KeyError('invalid_argument', 'Choose a current project contributor with export permission.');
      tx(db, () => {
        db.prepare(
          'INSERT INTO project_repositories(project_id,enabled,repository_members) VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled,repository_members=excluded.repository_members'
        ).run(project, Number(input.enabled), JSON.stringify(members));
        for (const row of db.prepare('SELECT DISTINCT owner FROM repository_attachments WHERE project_id=?').all(project)) {
          if (!this.can(String(row.owner), project))
            db.prepare('DELETE FROM repository_attachments WHERE project_id=? AND owner=?').run(project, row.owner!);
        }
        audit.event(
          this.actor(owner),
          'repository.configure',
          { kind: 'project', id: project },
          { enabled: input.enabled, members: members.length }
        );
      });
      return { ok: true };
    });
    api.post(adminPath + '/attachments', async (req) => {
      const { owner, project } = who(req);
      const b = z
        .object({
          machine_id: z.string().min(1).max(100),
          destination_id: z.string().min(1).max(100),
          branch: branchName.default('main'),
          resume: z.boolean().default(false)
        })
        .strict()
        .parse(req.body);
      if (!this.settings(project).enabled) throw conflict('Enable the project repository first.');
      const dest = this.destinations(b.machine_id, owner, project).find((d) => d.id === b.destination_id);
      if (!dest?.repository_approval) throw absent();
      const checkpoint = b.resume ? this.head(project, b.branch, owner) : null;
      if (b.resume && !checkpoint) throw conflict('There is no checkpoint for this branch.');
      const found = db
        .prepare('SELECT * FROM repository_attachments WHERE machine_id=? AND destination_id=?')
        .get(b.machine_id, b.destination_id) as unknown as Binding | undefined;
      if (found) {
        if (
          found.project_id !== project ||
          found.owner !== owner ||
          found.branch !== b.branch ||
          found.approval !== dest.repository_approval
        )
          throw conflict('This folder already has an attachment.');
        if (checkpoint) db.prepare('UPDATE repository_attachments SET resume_head=? WHERE id=?').run(checkpoint, found.id);
        return { ok: true, id: found.id };
      }
      const id = 'repo_' + randomUUID();
      db.prepare(
        'INSERT INTO repository_attachments(id,project_id,owner,machine_id,machine_label,destination_id,destination_label,approval,branch,resume_head) VALUES(?,?,?,?,?,?,?,?,?,?)'
      ).run(
        id,
        project,
        owner,
        b.machine_id,
        keys.machine(b.machine_id)!.name,
        dest.id,
        dest.label,
        dest.repository_approval,
        b.branch,
        checkpoint
      );
      audit.event(
        this.actor(owner),
        'repository.attach',
        { kind: 'project', id: project },
        { machine_id: b.machine_id, branch: b.branch }
      );
      return { ok: true, id };
    });
    const mine = (req: FastifyRequest) => {
      const { owner, project } = who(req);
      const b = db
        .prepare('SELECT * FROM repository_attachments WHERE id=? AND project_id=? AND owner=?')
        .get(params(req).attachment, project, owner) as unknown as Binding | undefined;
      if (!b) throw absent();
      return b;
    };
    api.delete(adminPath + '/attachments/:attachment', async (req) => {
      const b = mine(req);
      tx(db, () => {
        // Removing the owner's last attachment on this branch removes its private checkpoint too (migration 0296).
        db.prepare('DELETE FROM repository_attachments WHERE id=?').run(b.id);
        audit.event(
          this.actor(b.owner),
          'repository.detach',
          { kind: 'project', id: b.project_id },
          { attachment_id: b.id, machine_id: b.machine_id, branch: b.branch }
        );
      });
      return { ok: true };
    });
    api.post(adminPath + '/attachments/:attachment/resume', async (req) => {
      const b = mine(req),
        head = this.head(b.project_id, b.branch, b.owner);
      if (!head || !this.allowed(b)) throw conflict('There is no checkpoint or the folder is unavailable.');
      db.prepare('UPDATE repository_attachments SET resume_head=? WHERE id=?').run(head, b.id);
      audit.event(
        this.actor(b.owner),
        'repository.resume',
        { kind: 'project', id: b.project_id },
        { attachment_id: b.id, machine_id: b.machine_id, branch: b.branch, head }
      );
      return { ok: true };
    });
  }

  registerPc(f: FastifyInstance) {
    const { db, keys, audit } = this.d;
    const machine = (req: FastifyRequest) => {
      const m = /^Bearer (\S+)$/i.exec(String(req.headers.authorization ?? ''));
      try {
        if (m) {
          const pc = keys.verifyKey(m[1]!, 'app_key').machine_id;
          if (pc) return pc;
        }
      } catch (e) {
        if (!(e instanceof KeyError)) throw e;
      }
      throw new StatusError('unauthorized', 'A current PC app key is required.', 401);
    };
    const binding = (req: FastifyRequest) => {
      const b = db
        .prepare('SELECT * FROM repository_attachments WHERE id=? AND machine_id=?')
        .get(params(req).id, machine(req)) as unknown as Binding | undefined;
      if (!b || !this.allowed(b)) throw absent();
      return b;
    };
    const scope = (req: FastifyRequest, b: Binding) => {
      const kind = params(req).kind;
      if (kind !== 'shared' && kind !== 'checkpoint') throw absent();
      return kind === 'shared' ? '' : b.owner;
    };
    const busy = new Set<FastifyRequest>();
    let validating = 0;
    const reserve = (req: FastifyRequest) => {
      if (busy.size >= 4) throw new StatusError('busy', 'Another repository transfer is running. Retry shortly.', 429);
      busy.add(req);
    };
    const release = async (req: FastifyRequest) => {
      busy.delete(req);
    };
    f.register(async (api) => {
      api.setErrorHandler((e, req, reply) => {
        if (e instanceof StatusError) return reply.code(e.status).send({ error: e.code, message: e.message });
        if (e instanceof z.ZodError)
          return reply.code(400).send({ error: 'invalid_argument', message: 'Invalid repository request.' });
        throw e;
      });
      api.get(pcPath, async (req) => {
        const rows = db
          .prepare('SELECT * FROM repository_attachments WHERE machine_id=?')
          .all(machine(req)) as unknown as Binding[];
        return { attachments: rows.filter((b) => this.allowed(b)).map((b) => this.view(b)) };
      });
      api.get(pcPath + '/:id', async (req) => this.view(binding(req)));
      api.get(
        pcPath + '/:id/:kind',
        {
          onRequest: async (req) => {
            const b = binding(req);
            scope(req, b);
            reserve(req);
          },
          onResponse: release,
          onRequestAbort: release
        },
        async (req) => {
          const b = binding(req),
            owner = scope(req, b);
          const row = db
            .prepare('SELECT head,bundle FROM repository_bundles WHERE project_id=? AND branch=? AND owner=?')
            .get(b.project_id, b.branch, owner) as { head: string; bundle: Uint8Array } | undefined;
          if (!row) throw absent();
          return { head: row.head, bundle: Buffer.from(row.bundle).toString('base64') };
        }
      );
      api.put(
        pcPath + '/:id/:kind',
        {
          bodyLimit: Math.ceil(BUNDLE_MAX / 3) * 4 + 1024,
          onRequest: async (req) => {
            const b = binding(req);
            scope(req, b);
            reserve(req);
          },
          onResponse: release,
          onRequestAbort: release
        },
        async (req) => {
          const b = binding(req),
            owner = scope(req, b);
          const input = z
            .object({
              head: hash,
              base: hash.nullable(),
              bundle: z
                .string()
                .min(1)
                .max(Math.ceil(BUNDLE_MAX / 3) * 4)
            })
            .strict()
            .parse(req.body);
          const check = () => {
            if (this.head(b.project_id, b.branch, owner) !== input.base)
              throw conflict('The saved head changed. Fetch before syncing again.');
          };
          check();
          if (validating >= 2)
            throw new StatusError('busy', 'Another repository validation is running. Retry shortly.', 429);
          validating++;
          let bytes: Buffer;
          try {
            bytes = await validateBundle(
              join(this.d.dataDir, 'repository-validation'),
              input.bundle,
              input.head,
              owner ? null : input.base
            );
          } finally {
            validating--;
          }
          tx(db, () => {
            binding(req);
            check();
            const used = db
              .prepare(
                'SELECT COALESCE(SUM(length(bundle)),0) AS bytes FROM repository_bundles WHERE project_id=? AND NOT (branch=? AND owner=?)'
              )
              .get(b.project_id, b.branch, owner);
            if (Number(used?.bytes) + bytes.length > 512 * 1024 ** 2)
              throw new StatusError('too_large', 'This project reached its repository storage limit.', 413);
            db.prepare(
              'INSERT INTO repository_bundles(project_id,branch,owner,head,bundle) VALUES(?,?,?,?,?) ON CONFLICT(project_id,branch,owner) DO UPDATE SET head=excluded.head,bundle=excluded.bundle'
            ).run(b.project_id, b.branch, owner, input.head, bytes);
            // Shared history is what other members fetch: each upload is recorded, by ids only. Private checkpoints are not.
            if (!owner)
              audit.event(
                this.actor(b.owner),
                'repository.upload',
                { kind: 'project', id: b.project_id },
                { attachment_id: b.id, machine_id: b.machine_id, branch: b.branch, base: input.base, head: input.head }
              );
          });
          return { ok: true, head: input.head };
        }
      );
      api.post(pcPath + '/:id/status', async (req) => {
        const b = binding(req),
          s = z
            .object({
              status: z.enum(['waiting', 'synced', 'dirty', 'diverged', 'error', 'too_large']),
              head: hash.nullable(),
              resumed: hash.optional(),
              checkpoint: hash.nullable().optional(),
              unselected: z.number().int().min(0).max(1_000_000).optional()
            })
            .strict()
            .parse(req.body);
        db.prepare(
          'UPDATE repository_attachments SET status=?,head=?,checkpoint=?,unselected=?,observed_at=?,resume_head=CASE WHEN resume_head=? THEN NULL ELSE resume_head END WHERE id=?'
        ).run(s.status, s.head, s.checkpoint ?? null, s.unselected ?? null, Date.now(), s.resumed ?? null, b.id);
        return { ok: true };
      });
    });
  }
}
