/**
 * Note tracking for task knowledge (docs/vault.md, "Relevant knowledge"): the identity enable and confirm routes, and how
 * the hub follows an enrolled note through in-place edits, a replacing save, a rename and a copy (observe, replaced,
 * reconcile, rebind), keeps a former file's history apart, drops it with the last link to the file, and keeps vault notices going when
 * tracking fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, cookie: string, csrf: string, team: string;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'note-tracking-'));
  const config = testConfig(dir);
  mkdirSync(join(config.vaultDir, 'Notes'), { recursive: true });
  app = await buildApp(config);
  await app.store.ready;
  base = await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  ({ cookie, csrf } = await adminLogin(base));
  const coord = app.keys.createAgent('Coordinator', null, sys);
  const { credential } = app.keys.createSessionKey({ agentId: coord.id, label: 'Coordinator key' }, sys);
  team = app.teams.create({ name: 'Notes team', goal: 'Track notes', members: [{ agent_id: coord.id, role: 'coordinator', credential_id: credential.id }] }, sys).id;
  app.teams.start(team, sys);
});
afterAll(async () => { await app?.close(); });

const call = async (method: string, url: string, body?: unknown) => {
  const r = await fetch(base + url, { method, headers: { cookie, 'x-csrf-token': csrf, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() as any };
};
const ok = async (method: string, url: string, body?: unknown) => { const r = await call(method, url, body); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body; };
const abs = (rel: string) => join(app.config.vaultDir, ...rel.split('/'));
const histories = () => (app.db.prepare('SELECT file_id FROM portable_note_histories').all() as { file_id: string }[]).map((r) => r.file_id);
const fileOf = (ref: string) => (app.db.prepare('SELECT file_id FROM task_knowledge WHERE id=?').get(ref) as { file_id: string }).file_id;
const bindingOf = (ref: string) => app.db.prepare('SELECT * FROM task_note_identities WHERE reference_id=?').get(ref) as { portable_id: string; last_path: string; verified_revision: string | null } | undefined;

/** A task with one linked note, enabled for tracking. */
async function tracked(name: string, text = '---\ntags: [demo]\n---\n# Evidence\n\nFirst finding.\n') {
  const rel = `Notes/${name}.md`;
  writeFileSync(abs(rel), text);
  const task = (await ok('POST', `/api/teams/${team}/tasks`, { title: `Use ${name}` })).task.id as string;
  const route = `/api/teams/${team}/tasks/${task}/knowledge`;
  const ref = (await ok('POST', route, { kind: 'note', source: `/vault/${rel}`, reason: 'The finding this task builds on.' })).relevant_knowledge[0];
  const identity = `${route}/${ref.id}/identity`;
  expect(await ok('GET', identity)).toMatchObject({ state: 'untracked', revision: ref.revision, portable_id: null });
  return { rel, task, route, ref: ref.id as string, identity, revision: ref.revision as string };
}

describe('the identity routes', () => {
  it('enable adds the note ID once, from the revision the operator saw, and is admin-only', async () => {
    const t = await tracked('enable');
    expect((await call('POST', t.identity + '/enable', { base_revision: 'sha256:' + '0'.repeat(64) })).status).toBe(409);
    const on = await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    expect(on).toMatchObject({ state: 'tracked', source: `/vault/${t.rel}` });
    expect(readFileSync(abs(t.rel), 'utf8')).toContain(`conclave_note_id: ${on.portable_id}`);
    // Enabling again is a no-op; the linked revision moved with the metadata-only write.
    expect(await ok('POST', t.identity + '/enable', { base_revision: t.revision })).toMatchObject({ state: 'tracked', portable_id: on.portable_id });
    expect(histories()).toContain(fileOf(t.ref));
    expect([401, 403]).toContain((await fetch(base + t.identity)).status);
  });

  it('confirm moves the link to the file the operator chose among copies, and refuses any other', async () => {
    const t = await tracked('confirm');
    const { portable_id } = await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    const before = fileOf(t.ref);
    copyFileSync(abs(t.rel), abs('Notes/confirm-a.md'));
    renameSync(abs(t.rel), abs('Notes/confirm-b.md'));
    await app.store.reconcile([t.rel, 'Notes/confirm-a.md', 'Notes/confirm-b.md']);
    const view = await ok('GET', t.identity);
    expect(view).toMatchObject({ state: 'ambiguous', portable_id });
    expect(view.candidates.map((c: any) => c.source).sort()).toEqual(['/vault/Notes/confirm-a.md', '/vault/Notes/confirm-b.md']);
    const chosen = view.candidates.find((c: any) => c.source.endsWith('confirm-b.md'));
    expect((await call('POST', t.identity + '/confirm', { source: '/vault/Notes/other.md', base_revision: chosen.revision })).status).toBe(409);
    expect(await ok('POST', t.identity + '/confirm', { source: chosen.source, base_revision: chosen.revision })).toMatchObject({ state: 'tracked', source: '/vault/Notes/confirm-b.md' });
    expect(fileOf(t.ref)).not.toBe(before);
    expect(app.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='knowledge.identity.confirm'").get()).toEqual({ n: 1 });
  });
});

describe('following a tracked note', () => {
  it('an edit in place keeps it tracked at the new revision', async () => {
    const t = await tracked('observe');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    writeFileSync(abs(t.rel), readFileSync(abs(t.rel), 'utf8') + '\nSecond finding.\n');
    await app.store.reconcile([t.rel]);
    const view = await ok('GET', t.identity);
    expect(view.state).toBe('tracked');
    expect(bindingOf(t.ref)!.verified_revision).toBe(view.revision);
  });

  it('a replacing save (a new file renamed over the note) rebinds by itself, and the old file keeps its own history', async () => {
    const t = await tracked('replace');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    const old = fileOf(t.ref);
    writeFileSync(abs('Notes/.replace.md.tmp'), readFileSync(abs(t.rel), 'utf8') + '\nSaved by replacing.\n');
    renameSync(abs('Notes/.replace.md.tmp'), abs(t.rel));
    await app.store.reconcile([t.rel]);
    expect(await ok('GET', t.identity)).toMatchObject({ state: 'tracked', source: `/vault/${t.rel}` });
    const now = fileOf(t.ref);
    expect(now).not.toBe(old);
    expect(app.store.fileById(old)!.deleted_at).not.toBeNull();
    // Both files keep a separate history: the revision the task cited stays on the old one.
    expect(histories()).toContain(now);
    expect(histories()).toContain(old);
  });

  it('a replacing save with another note ID, or a second copy, is not rebound by itself', async () => {
    const t = await tracked('replace-other');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    copyFileSync(abs(t.rel), abs('Notes/replace-other-copy.md'));
    writeFileSync(abs('Notes/.r.tmp'), readFileSync(abs(t.rel), 'utf8') + '\nEdited.\n');
    renameSync(abs('Notes/.r.tmp'), abs(t.rel));
    await app.store.reconcile([t.rel, 'Notes/replace-other-copy.md']);
    expect((await ok('GET', t.identity)).state).toBe('ambiguous');
    const u = await tracked('replace-new-id');
    await ok('POST', u.identity + '/enable', { base_revision: u.revision });
    writeFileSync(abs('Notes/.n.tmp'), '---\nconclave_note_id: 7e83c464-5a6e-4e84-a854-a663f66c276b\n---\nSomething else.\n');
    renameSync(abs('Notes/.n.tmp'), abs(u.rel));
    await app.store.reconcile([u.rel]);
    expect((await ok('GET', u.identity)).state).toBe('missing');
  });

  it('a rename in the same folder rebinds by itself', async () => {
    const t = await tracked('rename');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    renameSync(abs(t.rel), abs('Notes/renamed.md'));
    await app.store.reconcile([t.rel, 'Notes/renamed.md']);
    expect(await ok('GET', t.identity)).toMatchObject({ state: 'tracked', source: '/vault/Notes/renamed.md' });
  });

  it('removing the link drops the file\'s separate history', async () => {
    const t = await tracked('unlink');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    const file = fileOf(t.ref);
    expect(histories()).toContain(file);
    expect((await ok('DELETE', `${t.route}/${t.ref}`)).relevant_knowledge).toEqual([]);
    expect(histories()).not.toContain(file);
    expect(bindingOf(t.ref)).toBeUndefined();
  });

  it('a failure in note tracking still tells the other listeners, and leaves the link unverified', async () => {
    const t = await tracked('guard');
    await ok('POST', t.identity + '/enable', { base_revision: t.revision });
    const seen: string[] = [];
    const listen = (e: { path: string }) => { seen.push(e.path); };
    app.store.listeners.push(listen);
    const observe = app.store.portable.observe;
    app.store.portable.observe = () => { throw new Error('tracking broke'); };
    try {
      writeFileSync(abs(t.rel), readFileSync(abs(t.rel), 'utf8') + '\nUnseen edit.\n');
      await app.store.reconcile([t.rel]);
    } finally {
      app.store.portable.observe = observe;
      app.store.listeners.splice(app.store.listeners.indexOf(listen), 1);
    }
    expect(seen).toContain(t.rel);
    expect(bindingOf(t.ref)!.verified_revision).toBeNull();
    expect((await ok('GET', t.identity)).state).not.toBe('tracked');
  });
});
