import { randomUUID } from 'node:crypto';
import type { Db } from '../db/db.js';
import { tx } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import type { PersonScope, TeamApprovals } from '../modules/people.js';
import type { VaultStore } from '../vault/store.js';
import type { Vault } from '../vault/vault.js';
import type { Decisions, DecisionView } from './decisions.js';
import type { Teams, Who } from './teams.js';

export interface KnowledgeInput { kind: 'note' | 'decision'; source: string; reason: string; section?: string }
interface Row extends KnowledgeInput { last_path: string | null; verified_revision: string | null; id: string; file_id: string | null; revision: string | null }
export interface KnowledgeReference {
  id: string; kind: KnowledgeInput['kind']; source: string; reason: string; section: string | null;
  title: string; revision: string | null; current_revision: string | null; status: string | null; team_id: string | null; project_id: string | null;
}
export interface KnowledgeSession {
  who: Pick<Who, 'agentId' | 'rules' | 'cap'>;
  permits: (action: string, resource: string) => boolean;
}
interface RoleAccess {
  state: 'allowed' | 'denied' | 'unknown' | 'unassigned';
  agent_id: string | null;
  reason?: 'no_live_session' | 'mixed_sessions' | 'unverified_session';
}
interface Reader {
  note: (relPath: string) => boolean;
  decision: (id: string, team: string) => DecisionView | undefined;
}

export class TaskKnowledge {
  constructor(private db: Db, private vault: Vault, private store: VaultStore, private decisions: Decisions, private teams: Teams, private vaultOn: () => boolean,
    private memberRoute: (route: string) => boolean = () => false,
    private sessions?: (agentId: string) => KnowledgeSession[] | null) {}

  async attach(task: string, team: string, input: KnowledgeInput): Promise<void> {
    let source = input.source, fileId: string | null = null, revision: string | null = null;
    if (input.kind === 'note') {
      if (!this.vaultOn()) throw new KeyError('not_found', 'Vault is unavailable.');
      const { path, rel } = this.vault.normalise(source);
      if (!/\.md$/i.test(path)) throw new KeyError('invalid_argument', 'Choose a Markdown note.');
      revision = await this.store.observe(rel);
      const file = this.store.fileByPath(rel.join('/'));
      if (revision === 'absent' || !file?.is_text) throw new KeyError('not_found', 'Note not found.');
      source = path;
      fileId = file.id;
    } else {
      if (input.section) throw new KeyError('invalid_argument', 'Sections apply to vault notes.');
      const decision = this.decisions.get(source);
      if (decision.team_id !== team) throw new KeyError('invalid_argument', 'Choose a decision from this task’s team.');
    }
    const section = input.section ?? '';
    tx(this.db, () => {
      const existing = input.kind === 'note'
        ? this.db.prepare('SELECT id FROM task_knowledge WHERE task_id=? AND file_id=? AND section=?').get(task,fileId,section)
        : this.db.prepare("SELECT id FROM task_knowledge WHERE task_id=? AND kind='decision' AND source=?").get(task,source);
      if (!existing && (this.db.prepare('SELECT COUNT(*) AS n FROM task_knowledge WHERE task_id=?').get(task) as {n:number}).n >= 24)
        throw new KeyError('invalid_argument', 'A task can link up to 24 knowledge sources.');
      this.db.prepare(`INSERT INTO task_knowledge (id,task_id,kind,source,section,file_id,revision,reason) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET source=excluded.source,revision=excluded.revision,reason=excluded.reason`)
        .run(randomUUID(),task,input.kind,source,section,fileId,revision,input.reason);
    });
  }

  remove(task: string, id: string): void {
    tx(this.db, () => {
      const file = (this.db.prepare('SELECT file_id FROM task_knowledge WHERE task_id=? AND id=?').get(task,id) as { file_id: string | null } | undefined)?.file_id ?? null;
      this.db.prepare('DELETE FROM task_knowledge WHERE task_id=? AND id=?').run(task,id);
      this.store.portable.prune(file); // the linked file's own history row goes with the last reference that names it
    });
  }

  console(task: string, team: string, member: PersonScope | undefined, approvals: TeamApprovals): KnowledgeReference[] {
    const refs = this.read(task, team, {
      note: rel => !member || (this.memberRoute('GET /api/vault/preview') && member.canSee(rel)),
      decision: (id, teamId) => {
        if (member && (!this.memberRoute('GET /api/decisions/:id') || (!member.team(teamId,'tasks') && !approvals.isApprover(member.userId,teamId)))) return;
        const decision = this.decisions.get(id);
        return member && decision.team_change ? undefined : decision;
      },
    }, !member);
    if (member || !refs.length) return refs;
    const taskRow = this.teams.task(task);
    const assignee = this.accessFor(task, team, taskRow?.assignee_agent_id ?? null);
    const reviewer = this.accessFor(task, team, taskRow?.reviewer_agent_id ?? null);
    return refs.map(ref => ({ ...ref, access: { assignee: assignee(ref.id), reviewer: reviewer(ref.id) } }));
  }

  private accessFor(task: string, team: string, agentId: string | null): (source: string) => RoleAccess {
    if (!agentId) return () => ({ agent_id: null, state: 'unassigned' });
    const sessions = this.sessions?.(agentId);
    if (!sessions?.length) return () => ({ agent_id: agentId, state: 'unknown', reason: sessions ? 'no_live_session' : 'unverified_session' });
    const views = sessions.map(session => new Set(this.agent(task, team, session).map(ref => ref.id)));
    return source => {
      const allowed = views.filter(view => view.has(source)).length;
      if (allowed === views.length) return { agent_id: agentId, state: 'allowed' };
      if (!allowed) return { agent_id: agentId, state: 'denied' };
      return { agent_id: agentId, state: 'unknown', reason: 'mixed_sessions' };
    };
  }

  canReadNote(path: string, { who, permits }: KnowledgeSession): boolean {
    if (!this.vaultOn() || !permits('tool.invoke', 'tool:file_read')) return false;
    return permits('fs.read', 'path:' + path)
      || !!this.teams.noteReader(who.agentId, path, who.rules, who.cap);
  }

  memberNotes(paths: string[], member: PersonScope): string[] {
    return this.vaultOn() ? paths.filter(path => {
      try { return member.canSee(this.vault.normalise(path).rel.join('/')); }
      catch { return false; }
    }) : [];
  }

  agent(task: string, team: string, session: KnowledgeSession): KnowledgeReference[] {
    return this.read(task, team, {
      note: rel => this.canReadNote(this.vault.virtual(rel.split('/')), session),
      decision: (id, teamId) => session.permits('tool.invoke','tool:team_decisions') ? this.decisions.forAgent(session.who,teamId,'all',1,id)[0] : undefined,
    });
  }

  private read(task: string, team: string, reader: Reader, showMissing = false): KnowledgeReference[] {
    const rows = this.db.prepare(`SELECT k.*, i.last_path, i.verified_revision FROM task_knowledge k
      LEFT JOIN task_note_identities i ON i.reference_id=k.id WHERE k.task_id=? ORDER BY k.rowid`).all(task) as unknown as Row[];
    const refs: KnowledgeReference[] = [];
    for (const row of rows) {
      const {id,kind,source,reason,revision} = row;
      if (kind === 'note') {
        if (!this.vaultOn() || !row.file_id) continue;
        const file = this.store.fileById(row.file_id);
        if (row.last_path && (!file?.current_revision || file.deleted_at || row.verified_revision !== file.current_revision || row.last_path !== file.path)) {
          if (showMissing) refs.push({id,kind,source:this.vault.virtual(row.last_path.split('/')),reason,revision,section:row.section || null,title:row.last_path.split('/').at(-1)!,current_revision:null,status:'missing',team_id:null,project_id:null});
          continue;
        }
        if (!file || file.deleted_at || !file.current_revision || !reader.note(file.path)) continue;
        refs.push({id,kind,source:this.vault.virtual(file.path.split('/')),reason,revision,section:row.section || null,title:file.path.split('/').at(-1)!,current_revision:file.current_revision,status:null,team_id:null,project_id:null});
      } else {
        let d: DecisionView | undefined;
        try { d = reader.decision(source, team); }
        catch (e) { if (e instanceof KeyError && ['not_found','denied'].includes(e.code)) continue; throw e; }
        if (d && d.team_id === team) refs.push({id,kind,source,reason,revision:null,section:null,title:d.question,current_revision:null,status:d.status,team_id:team,project_id:null});
      }
    }
    return refs;
  }
}
