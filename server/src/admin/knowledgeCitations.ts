import { marked } from 'marked';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/db.js';
import { KeyError } from '../keys/keys.js';
import type { ModuleRegistry } from '../modules/registry.js';
import { sha256Hex } from '../util/crypto.js';
import type { VaultStore } from '../vault/store.js';
import type { Vault } from '../vault/vault.js';
import { adminOnly } from './scopes.js';

const MAX_BYTES = 64 * 1024;
const MAX_PINS = 32;
type State = 'current' | 'needs_review' | 'unverified';
interface Citation { key: string; revision: number; current_revision: number | null; state: State }
interface Report { state: State; citations: Citation[]; reason: string | null }
const unverified = (reason: string): Report => ({ state: 'unverified', citations: [], reason });

/** Compare explicit, same-project Blueprint links. The note supplies no URL to fetch. */
export function compareCitations(body: string, publicUrl: string, project: string, current: (key: string) => number | null): Report {
  const base = new URL(publicUrl);
  const pins = new Map<string, { key: string; revision: number }>();
  let incomplete = false, truncated = false;
  try {
    marked.walkTokens(marked.lexer(body), token => {
      if (token.type !== 'link' || !token.href.includes('#bp/')) return;
      if (!/\brev(?:ision)?\b/i.test(token.text)) return;
      const pin = /(?:^|\s)([A-Za-z0-9][A-Za-z0-9./_-]*),\s*rev(?:ision)?\s+([1-9]\d*)\s*$/i.exec(token.text);
      if (!pin) { incomplete = true; return; }
      const [, key, digits] = pin;
      const revision = Number(digits);
      try {
        const url = new URL(token.href, base);
        const fragment = decodeURIComponent(url.hash.slice('#bp/'.length));
        if (url.username || url.password || url.origin !== base.origin || url.search || !url.hash.startsWith('#bp/') ||
            url.pathname.replace(/\/$/, '') !== base.pathname.replace(/\/$/, '') || fragment !== project + '|' + key ||
            !Number.isSafeInteger(revision) || key!.length > 160) { incomplete = true; return; }
        const identity = key + '@' + digits;
        if (!pins.has(identity) && pins.size >= MAX_PINS) { truncated = true; return; }
        pins.set(identity, { key: key!, revision });
      } catch { incomplete = true; }
    });
  } catch { return unverified('The note could not be parsed as Markdown.'); }
  if (!pins.size) return unverified(incomplete ? 'The note has no verifiable revision pins for this project.' : 'No explicitly revision-pinned Blueprint links were found.');
  const citations: Citation[] = [...pins.values()].map(({ key, revision }) => {
    const current_revision = current(key);
    const state = current_revision === null ? 'unverified' : current_revision === revision ? 'current' : 'needs_review';
    return { key, revision, current_revision, state };
  });
  const partial = truncated || incomplete || citations.some(c => c.state === 'unverified');
  const state = citations.some(c => c.state === 'needs_review') ? 'needs_review' : partial ? 'unverified' : 'current';
  const reason = truncated ? 'The note contains more than 32 distinct pins. Only the first 32 were compared.'
    : partial ? 'Some revision pins could not be verified.' : null;
  return { state, citations, reason };
}

export function registerKnowledgeCitations(api: FastifyInstance, db: Db, vault: Vault, store: VaultStore, modules: ModuleRegistry, publicUrl: string): void {
  api.get('/api/teams/:id/tasks/:taskId/knowledge/:referenceId/citations', async req => {
    if (req.member || req.admin?.role !== 'admin') throw adminOnly();
    const { id, taskId, referenceId } = req.params as { id: string; taskId: string; referenceId: string };
    const link = db.prepare(`SELECT k.file_id, t.project_id, i.last_path, i.verified_revision FROM task_knowledge k
      LEFT JOIN task_note_identities i ON i.reference_id=k.id
      JOIN tasks a ON a.id=k.task_id JOIN teams t ON t.id=a.team_id
      WHERE k.kind='note' AND k.id=? AND k.task_id=? AND t.id=?`).get(referenceId, taskId, id) as { file_id: string; project_id: string | null; last_path: string | null; verified_revision: string | null } | undefined;
    if (!link) throw new KeyError('not_found', 'Task note not found.');
    if (!modules.isOn('vault') || !modules.isOn('blueprint') || !link.project_id) return unverified('The vault or project Blueprint is unavailable.');
    const f = store.fileById(link.file_id);
    if (!f?.is_text || f.deleted_at || !f.current_revision || (link.last_path && (link.last_path !== f.path || link.verified_revision !== f.current_revision))) return unverified('The linked note is unavailable.');
    try { vault.normalise(vault.virtual(f.path.split('/'))); }
    catch { return unverified('The linked note is unavailable.'); }
    if (!/\.md$/i.test(f.path) || f.size === null || f.size > MAX_BYTES) return unverified('The check supports Markdown notes up to 64 KiB.');
    const bytes = store.getBlobSync(f.current_revision);
    if (!bytes || bytes.length !== f.size || 'sha256:' + sha256Hex(bytes) !== f.current_revision) return unverified('The current stored note revision is unavailable.');
    const lookup = db.prepare('SELECT rev FROM bp_items WHERE project_id=? AND key=? AND deleted_at IS NULL AND archived=0');
    return compareCitations(bytes.toString('utf8'), publicUrl, link.project_id,
      key => (lookup.get(link.project_id, key) as { rev: number } | undefined)?.rev ?? null);
  });
}
