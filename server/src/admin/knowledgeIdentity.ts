import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { tx, type Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import type { ModuleRegistry } from '../modules/registry.js';
import { portableHeader, PORTABLE_BYTES } from '../vault/portableMarkdown.js';
import type { VaultStore } from '../vault/store.js';
import type { Audit } from '../audit/audit.js';
import { adminOnly } from './scopes.js';
import { refusedPath } from './vaultWrite.js';

const route = '/api/teams/:id/tasks/:taskId/knowledge/:referenceId/identity';
const revision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
interface Ref { id: string; source: string; file_id: string; revision: string }
type State = 'untracked' | 'tracked' | 'missing' | 'ambiguous' | 'unsupported';
type Candidate = {source: string; revision: string};
const changed = () => new KeyError('conflict','The note or link changed. Reopen its identity before continuing.');

export function registerKnowledgeIdentity(api: FastifyInstance, db: Db, store: VaultStore, modules: ModuleRegistry, audit: Audit): void {
  const identity = store.portable, vault = store.vault;
  const get = (req: FastifyRequest): Ref => {
    if (req.member || req.admin?.role !== 'admin') throw adminOnly();
    if (!modules.isOn('vault')) throw new KeyError('not_found','Vault is unavailable.');
    const {id,taskId,referenceId} = req.params as {id:string;taskId:string;referenceId:string};
    const ref = db.prepare(`SELECT k.id,k.source,k.file_id,k.revision FROM task_knowledge k JOIN tasks t ON t.id=k.task_id
      WHERE k.kind='note' AND k.id=? AND k.task_id=? AND t.team_id=?`).get(referenceId,taskId,id) as Ref | undefined;
    if (!ref) throw new KeyError('not_found','Task note not found.');
    return ref;
  };
  const pathOf = (p: string) => vault.virtual(p.split('/'));
  const inspect = (ref: Ref) => {
    const f = store.fileById(ref.file_id), binding = identity.binding(ref.id);
    const path = binding?.last_path ?? f?.path;
    const source = path ? pathOf(path) : ref.source;
    const view = (state: State, rev: string | null, id: string | null, reason: string | null, candidates: Candidate[] = []) =>
      ({state,source,revision:rev,portable_id:id,reason,candidates});
    if (!path || !identity.safePath(path) || refusedPath(path.split('/'),s=>vault.isHidden(s)))
      return view('unsupported',null,null,'This location does not support a portable note ID.');
    const s = f && !f.deleted_at && f.current_revision ? identity.snapshot(f.path) : null;
    const header = s && s.revision === f?.current_revision ? portableHeader(s.bytes) : null;
    if (!binding) {
      if (!header || !s || !modules.featureOn('vault','contribute')) return view('unsupported',null,null,'A current, editable UTF-8 Markdown note up to 256 KiB with supported frontmatter is required.');
      if (!header.id) {
        const sample = '7e83c464-5a6e-4e84-a854-a663f66c276b', proposed = header.insert(sample);
        if (proposed.length > PORTABLE_BYTES || portableHeader(proposed)?.id !== sample)
          return view('unsupported',s.revision,null,'Adding the ID would exceed the size limit or change the frontmatter structure.');
      }
      if (header.id && db.prepare('SELECT 1 FROM task_note_identities i JOIN task_knowledge k ON k.id=i.reference_id WHERE i.portable_id=? AND k.file_id<>?').get(header.id,ref.file_id))
        return view('unsupported',s.revision,header.id,'Another linked file is already enrolled with that ID.');
      return view('untracked',s.revision,header.id,null);
    }
    const cs = identity.candidates(binding.portable_id).filter(c => identity.safePath(c.path) && !refusedPath(c.path.split('/'),s=>vault.isHidden(s)));
    if (binding.verified_revision && binding.last_path === f?.path && binding.verified_revision === s?.revision && header?.id === binding.portable_id &&
        (!binding.physical_id || binding.physical_id === s?.physical))
      return view('tracked',s!.revision,binding.portable_id,cs.length > 1 ? 'Other files carry this ID. The original remains linked.' : null);
    return view(cs.length > 1 ? 'ambiguous' : 'missing',null,binding.portable_id,
      cs.length > 1 ? 'Several files carry this ID. Choose the intended file.' : cs.length ? 'Confirm the intended file to restore this link.' : 'No matching file is currently indexed.',
      cs.map(c=>({source:pathOf(c.path),revision:c.revision})));
  };
  api.get(route, async req => inspect(get(req)));
  api.post(route+'/enable', async req => {
    const ref = get(req), input = z.object({base_revision:revision}).strict().parse(req.body);
    const view = inspect(ref);
    if (view.state === 'tracked') return view;
    if (view.state !== 'untracked' || view.revision !== input.base_revision) throw changed();
    const f = store.fileById(ref.file_id)!;
    const s = identity.snapshot(f.path);
    if (!s || s.revision !== input.base_revision) throw changed();
    const header = portableHeader(s.bytes);
    if (!header) throw changed();
    const marker = header.id ?? randomUUID();
    let expected = s.revision;
    const recheck = () => {
      if (!modules.featureOn('vault','contribute') || !modules.isOn('vault') || get(req).file_id !== f.id || identity.binding(ref.id)) throw changed();
    };
    if (!header.id) {
      const proposed = header.insert(marker);
      if (proposed.length > PORTABLE_BYTES || portableHeader(proposed)?.id !== marker)
        throw new KeyError('invalid_argument','Adding the ID would exceed the size limit or change the frontmatter structure.');
      const actor = req.admin!.id;
      expected = (await store.write(f.path.split('/'),proposed,s.revision,'update',
        {adminId:actor,person:{kind:'operator',userId:actor},recheck: () => {
          recheck();
          const original = identity.snapshot(f.path);
          if (!original || original.revision !== s.revision || original.physical !== s.physical) throw changed();
        }})).revision;
    }
    const next = identity.snapshot(f.path), file = store.fileById(f.id);
    if (!next || next.revision !== expected || !file || file.deleted_at || file.current_revision !== expected || portableHeader(next.bytes)?.id !== marker) throw changed();
    tx(db, () => {
      recheck();
      if (db.prepare('SELECT 1 FROM task_note_identities i JOIN task_knowledge k ON k.id=i.reference_id WHERE i.portable_id=? AND k.file_id<>?').get(marker,f.id)) throw changed();
      identity.register(ref.id,marker,file,next);
      audit.event({kind:'admin',id:req.admin!.id},'knowledge.identity.enable',{kind:'task_knowledge',id:ref.id},{file:file.id,revision:expected});
      // A metadata-only write carries a current evidence pin forward; a previously stale pin stays stale.
      if (!header.id) db.prepare('UPDATE task_knowledge SET revision=? WHERE id=? AND revision=?').run(expected,ref.id,s.revision);
    });
    return inspect(ref);
  });
  api.post(route+'/confirm', async req => {
    const ref = get(req), input = z.object({source:z.string().min(1).max(1024),base_revision:revision}).strict().parse(req.body);
    const view = inspect(ref), binding = identity.binding(ref.id);
    if (!binding || (view.state !== 'missing' && view.state !== 'ambiguous')) throw changed();
    const {rel,path} = vault.normalise(input.source);
    if (!view.candidates.some(c=>c.source === path && c.revision === input.base_revision)) throw changed();
    const candidate = identity.candidates(binding.portable_id).find(c=>c.path === rel.join('/') && c.revision === input.base_revision);
    const s = candidate && identity.snapshot(candidate.path);
    if (!candidate || !s || s.revision !== input.base_revision || s.physical !== candidate.physical_id || portableHeader(s.bytes)?.id !== binding.portable_id) throw changed();
    tx(db, () => {
      identity.rebind(binding,candidate,s);
      audit.event({kind:'admin',id:req.admin!.id},'knowledge.identity.confirm',{kind:'task_knowledge',id:ref.id},{previous_file:ref.file_id,file:candidate.file_id,revision:s.revision});
    });
    return inspect(get(req));
  });
}
