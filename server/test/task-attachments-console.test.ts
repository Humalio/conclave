/**
 * Task attachments, part 3 (docs/dashboard-ux.md, task screen "Attachments"): the operator's task screen gets the brief's
 * latest version and every submission version as a round; the board carries the count; the operator's Attach adds
 * images and HTML mockups to the brief, guarded by the task's version; a member of the project gets the count and never
 * a file, a name or the Attach route.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { HAS_ACCOUNT_PROVIDER } from './builtins.js';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, unlinkSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type App } from '../src/app.js';
import type { Who } from '../src/teams/teams.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base = '';
type S = { cookie: string; csrf: string };
let admin: S, lena: S, lenaId: string;
const PW = 'attachments console password 1234';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const HTML = Buffer.from('<!doctype html><html><body><p>Rename team</p></body></html>').toString('base64');
const call = async (who: S, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie: who.cookie, 'x-csrf-token': who.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
let team = '', task = '', worker = { id: '', cred: '' }, coord: Who;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-attach-console-'));
  mkdirSync(join(dir, 'vault', 'Evidence'), { recursive: true });
  writeFileSync(join(dir, 'vault', 'Evidence', 'review-source.md'), '# Private review evidence\nUnique scope-checked finding.');
  app = await buildApp(testConfig(dir, { modulesUnsafeDev: HAS_ACCOUNT_PROVIDER }));
  await app.store.ready;
  await app.fastify.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  admin = await adminLogin(base);
  const project = (await call(admin, 'POST', '/projects', { key: 'ATT', name: 'Attachments project' })).body.project.id as string;
  const mk = (label: string) => {
    const a = app.keys.createAgent(label, null, sys);
    const k = app.keys.createSessionKey({ agentId: a.id, label: `${label} key` }, sys);
    return { id: a.id, cred: k.credential.id };
  };
  const c = mk('Att coordinator'); worker = mk('Developer 2');
  const t = app.teams.create({ name: 'Att team', goal: 'goal', members: [{ agent_id: c.id, role: 'coordinator' }, { agent_id: worker.id, role: 'worker' }] }, sys);
  app.teams.start(t.id, sys);
  app.db.prepare('UPDATE teams SET project_id=? WHERE id=?').run(project, t.id);
  team = t.id;
  const who: Who = { agentId: c.id, credId: c.cred, tokenHash: `th_${c.id}`, rules: app.keys.rulesFor(c.cred), cap: [] };
  coord = who;
  task = app.teams.create_task(who, { operator_request: { source: 'Fixture request', start_now: true }, team_id: t.id, title: 'Rename a team', description: 'See the mockup.' }).id;
  app.db.prepare("UPDATE tasks SET status='in_progress', assignee_agent_id=? WHERE id=?").run(worker.id, task);
  if (HAS_ACCOUNT_PROVIDER) {
    const u = await call(admin, 'POST', '/users', { username: 'lena' });
    expect(u.status, u.body?.message).toBe(200);
    lenaId = u.body.user.id;
    const first = await adminLogin(base, 'lena', u.body.password);
    expect((await call(first, 'POST', '/me/password', { current: u.body.password, new: PW })).status).toBe(200);
    expect((await call(admin, 'PUT', `/users/${u.body.user.id}/grants`, { grants: [{ project_id: project, components: ['tasks'] }] })).status).toBe(200);
    lena = await adminLogin(base, 'lena', PW);
  }
});
afterAll(async () => { await app?.close(); });

const view = async (who = admin) => (await call(who, 'GET', `/teams/${team}/tasks/${task}`)).body.task;

it('checks only the attached note on this task, against its project, when the operator requests it', async () => {
  const project = app.teams.mustTeam(team).project_id!;
  const ref = `[Reviewed finding F-L3-25, rev 1](#bp/${project}%7CF-L3-25)`;
  writeFileSync(join(app.config.vaultDir,'citation.md'),ref);
  app.db.prepare(`INSERT INTO bp_items(id,project_id,kind,key,title,created_by_kind,created_at,updated_by_kind,updated_at,rev)
    VALUES('fixture-pin',?,'finding','F-L3-25','Finding','admin',1,'admin',1,1)`).run(project);
  const route = `/teams/${team}/tasks/${task}/knowledge`;
  const r = await call(admin,'POST',route,{kind:'note',source:'/vault/citation.md',reason:'Check the reviewed finding.'});
  const path = route + '/' + r.body.relevant_knowledge[0].id + '/citations';
  expect((await call(admin,'GET',path)).body).toMatchObject({state:'current',citations:[{key:'F-L3-25',revision:1,current_revision:1}]});
  app.db.prepare("UPDATE bp_items SET archived=1 WHERE id='fixture-pin'").run();
  expect((await call(admin,'GET',path)).body).toMatchObject({state:'unverified',citations:[{key:'F-L3-25',current_revision:null}]});
  app.db.prepare("UPDATE bp_items SET rev=2,archived=0 WHERE id='fixture-pin'").run();
  expect((await call(admin,'GET',path)).body).toMatchObject({state:'needs_review',citations:[{key:'F-L3-25',current_revision:2}]});
  app.db.prepare("UPDATE bp_items SET deleted_at=3 WHERE id='fixture-pin'").run();
  expect((await call(admin,'GET',path)).body).toMatchObject({state:'unverified',citations:[{key:'F-L3-25',current_revision:null}]});
  expect((await call(admin,'GET',path.replace('/tasks/'+task,'/tasks/other'))).status).toBe(404);
  if (HAS_ACCOUNT_PROVIDER) expect((await call(lena,'GET',path)).status).toBe(403);
});

it('enrolls one linked note, preserves earlier evidence and safely follows a continuous same-folder move across two scans', async () => {
  const root=app.config.vaultDir, old='Portable Original.md', dest='Portable Renamed.md', path=(name:string)=>'/vault/'+name;
  writeFileSync(join(root,old),'---\r\ntags: [paper]\r\n---\r\nOriginal evidence\r\n');
  const route=`/teams/${team}/tasks/${task}/knowledge`;
  const r=await call(admin,'POST',route,{kind:'note',source:path(old),reason:'Prior evidence.'});
  const ref=r.body.relevant_knowledge.find((x:any)=>x.source===path(old));
  const identity=route+'/'+ref.id+'/identity';
  const revised=readFileSync(join(root,old),'utf8')+'An external edit.\r\n';
  writeFileSync(join(root,old),revised);
  await app.store.observe([old]);
  const preview=(await call(admin,'GET',identity)).body;
  expect(preview.state).toBe('untracked');
  expect((await call(admin,'POST',identity+'/enable',{base_revision:ref.revision})).status).toBe(409);
  expect(readFileSync(join(root,old),'utf8')).toBe(revised);
  const x=await call(admin,'POST',identity+'/enable',{base_revision:preview.revision});
  expect(x.body,x.text).toMatchObject({state:'tracked',source:path(old)});
  const id=x.body.portable_id;
  expect(readFileSync(join(root,old),'utf8')).toBe(revised.replace('---\r\n','---\r\nconclave_note_id: '+id+'\r\n'));
  const original=app.store.fileByPath(old)!;
  expect(await app.store.revisionText(original,preview.revision)).toBe(revised);
  const get=async()=>(await call(admin,'GET',`/teams/${team}/tasks/${task}`)).body.relevant_knowledge.find((n:any)=>n.id===ref.id);
  expect((await get()).revision).toBe(ref.revision);
  renameSync(join(root,old),join(root,dest));
  writeFileSync(join(root,dest),readFileSync(join(root,dest),'utf8')+'Moved and edited.\r\n');
  await app.store.reconcile([dest]);
  await app.store.reconcile([old]);
  expect((await call(admin,'GET',identity)).body).toMatchObject({state:'tracked',source:path(dest),portable_id:id});
  expect(await get()).toMatchObject({source:path(dest),revision:ref.revision,status:null});
  const moved=app.store.fileByPath(dest)!;
  expect(moved.id).not.toBe(original.id);
  expect(app.store.hasRevision(moved.id,ref.revision)).toBe(false);
  writeFileSync(join(root,old),'An unrelated new document at the former path.');
  await app.store.reconcile([old]);
  expect(app.store.fileByPath(old)!.id).not.toBe(original.id);
  expect((await call(admin,'GET',`/teams/${team}/tasks/other/knowledge/${ref.id}/identity`)).status).toBe(404);
  if(HAS_ACCOUNT_PROVIDER) expect((await call(lena,'GET',identity)).status).toBe(403);
});

it('keeps duplicates, replaced old paths and cross-folder matches unresolved until an operator confirms this reference', async()=>{
  const root=app.config.vaultDir, old='Identity Parent.md', a='Moved/a.md', b='Copy/b.md';
  for (const dir of ['Moved','Copy']) mkdirSync(join(root,dir),{recursive:true});
  writeFileSync(join(root,old),'Source notes.\n');
  const route=`/teams/${team}/tasks/${task}/knowledge`;
  const attached=await call(admin,'POST',route,{kind:'note',source:'/vault/'+old,reason:'Confidential rationale.'});
  const ref=attached.body.relevant_knowledge.find((x:any)=>x.source==='/vault/'+old);
  const endpoint=route+'/'+ref.id+'/identity';
  const enabled=(await call(admin,'POST',endpoint+'/enable',{base_revision:ref.revision})).body;
  expect(enabled.state).toBe('tracked');
  const original=app.store.fileByPath(old)!;
  copyFileSync(join(root,old),join(root,b));
  await app.store.observe(b.split('/'));
  // An upgraded vault may have an unchanged, already indexed copy from before portable markers existed.
  app.db.prepare('DELETE FROM vault_note_markers WHERE file_id=?').run(app.store.fileByPath(b)!.id);
  app.db.prepare("DELETE FROM system_settings WHERE key='vault.portable_marker_cursor'").run();
  await app.store.scan();
  expect((await call(admin,'GET',endpoint)).body.reason).toContain('Other files');
  renameSync(join(root,old),join(root,a));
  // Replace the source before the hub has ever observed its disappearance.
  writeFileSync(join(root,old),'Unrelated file replacing the original.\n');
  await app.store.reconcile([b,a,old]);
  expect(app.store.fileByPath(old)!.id).not.toBe(original.id);
  const view=(await call(admin,'GET',endpoint)).body;
  expect(view).toMatchObject({state:'ambiguous',source:'/vault/'+old});
  expect(view.candidates.map((x:any)=>x.source).sort()).toEqual(['/vault/'+b,'/vault/'+a].sort());
  const missing=(await call(admin,'GET',`/teams/${team}/tasks/${task}`)).body.relevant_knowledge.find((x:any)=>x.id===ref.id);
  expect(missing).toMatchObject({status:'missing',current_revision:null,source:'/vault/'+old});
  expect((await call(admin,'GET',route+'/'+ref.id+'/citations')).body.state).toBe('unverified');
  const c=view.candidates.find((x:any)=>x.source==='/vault/'+a);
  writeFileSync(join(root,a),readFileSync(join(root,a),'utf8')+'Edited after preview.\n');
  expect((await call(admin,'POST',endpoint+'/confirm',{source:c.source,base_revision:c.revision})).status).toBe(409);
  unlinkSync(join(root,b));
  await app.store.reconcile([b,a]);
  const fresh=(await call(admin,'GET',endpoint)).body;
  expect(fresh.state).toBe('missing');
  expect(fresh.candidates).toHaveLength(1);
  expect((await call(admin,'POST',endpoint+'/confirm',{source:fresh.candidates[0].source,base_revision:fresh.candidates[0].revision})).body)
    .toMatchObject({state:'tracked',source:'/vault/'+a});
  expect(app.store.hasRevision(app.store.fileByPath(a)!.id,ref.revision)).toBe(false);
});

it('shows current acceptance criteria for completed work, matching either the criterion or its parent once', async () => {
  const project = app.teams.mustTeam(team).project_id;
  const closed = app.teams.create_task(coord, { team_id: team, title: 'Reviewed change', description: 'Check the outcome', operator_request: { source: 'Test', start_now: true } });
  app.db.prepare("UPDATE tasks SET status='done',plan_refs=? WHERE id=?").run(JSON.stringify(['FR-01', 'FR-01/AC1']), closed.id);
  app.db.prepare(`INSERT INTO bp_items(id,project_id,kind,key,parent_key,title,status,created_by_kind,created_at,updated_by_kind,updated_at)
    VALUES('fixture-ac',?,'ac','FR-01/AC1','FR-01','Passes on the target device','open','admin',1,'admin',1)`).run(project!);
  const path = `/teams/${team}/tasks/${closed.id}`;
  expect((await call(admin, 'GET', path)).body.task.criteria).toEqual([{ key:'FR-01/AC1', title:'Passes on the target device', status:'open' }]);
  // Every project grant includes Blueprint, so a member who may read the task reads its criteria too.
  if (HAS_ACCOUNT_PROVIDER) expect((await call(lena, 'GET', path)).body.task.criteria).toHaveLength(1);
  app.db.prepare("UPDATE bp_items SET archived=1 WHERE id='fixture-ac'").run();
  expect((await call(admin, 'GET', path)).body.task.criteria).toEqual([]);
});
/** The worker hands in a round of files, as task_submit does. */
async function submitRound(files: { path: string; content: string }[]) {
  const A = app.taskAttachments, w = { agentId: worker.id, credId: worker.cred, actor: { kind: 'agent' as const, id: worker.id } };
  const staged = (await A.stage(w, files.map((f) => ({ ...f, encoding: 'base64' as const })), undefined))!;
  A.commit(app.teams.task(task)!, 'submission', staged, w);
}

describe('the operator attaches to the brief', () => {
  it('adds images and mockups as the brief\'s next version, named on the task screen', async () => {
    const k = await view();
    expect(k.attachments).toEqual({ brief: null, rounds: [] });
    const r = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'sheet-1440.png', content: PNG, encoding: 'base64' }, { path: 'rename-sheet.html', content: HTML, encoding: 'base64' }] });
    expect(r.status, r.text).toBe(200);
    const b = r.body.task.attachments.brief;
    expect(b).toMatchObject({ version: 1, added_by_label: 'The operator', copied_from: null, removed_at: null });
    expect(b.files.map((f: { path: string; type: string }) => [f.path, f.type])).toEqual([['rename-sheet.html', 'text/html'], ['sheet-1440.png', 'image/png']]);
    expect(r.body.task.version).toBe(k.version + 1);
    expect(r.body.task.attachments_count).toBe(2);
  });
  it('replaces a file given again by name and keeps the others', async () => {
    const k = await view();
    const r = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'sheet-1440.png', content: PNG, encoding: 'base64' }] });
    expect(r.status, r.text).toBe(200);
    expect(r.body.task.attachments.brief.version).toBe(2);
    expect(r.body.task.attachments.brief.files).toHaveLength(2);
  });
  it('refuses a stale screen, a file that is not an image or a mockup, and an empty pick', async () => {
    const k = await view();
    const stale = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version - 1, files: [{ path: 'a.png', content: PNG, encoding: 'base64' }] });
    expect(stale.status).toBe(409);
    const txt = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'notes.png', content: Buffer.from('just text').toString('base64'), encoding: 'base64' }] });
    expect(txt.status).toBe(400);
    expect(txt.body.message).toMatch(/not a PNG, JPEG, GIF, WebP or HTML file/);
    expect((await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [] })).status).toBe(400);
    expect((await view()).attachments.brief.version).toBe(2);
  });
  it('refuses Attach during a lockdown, through part 1\'s checks, and attaches again once it ends', async () => {
    expect((await call(admin, 'POST', '/lockdown', { writes_disabled: true })).status).toBe(200);
    try {
      const k = await view();
      const r = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'a.png', content: PNG, encoding: 'base64' }] });
      expect(r.status, r.text).not.toBe(200);
      expect(r.body.message).toMatch(/lockdown/i);
      expect((await view()).attachments.brief.version).toBe(2);
    } finally { await call(admin, 'POST', '/lockdown', { writes_disabled: false }); }
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='task.attach' AND target_id=?").get(task)).toMatchObject({ n: 2 });
  });
  it('refuses a closed task, and a credential file whatever its bytes', async () => {
    const closed = app.teams.create_task(coord, { operator_request: { source: 'Fixture request', start_now: true }, team_id: team, title: 'Closed task', description: 'x' }).id;
    app.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(closed);
    const v = (await call(admin, 'GET', `/teams/${team}/tasks/${closed}`)).body.task.version;
    const r = await call(admin, 'POST', `/teams/${team}/tasks/${closed}/attachments`, { version: v, files: [{ path: 'a.png', content: PNG, encoding: 'base64' }] });
    expect(r.status, r.text).toBe(409);
    expect(r.body.message).toMatch(/cancelled/);
    const k = await view();
    const env = await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'keys.env', content: PNG, encoding: 'base64' }] });
    expect(env.status).toBe(400);
    expect(env.body.message).toMatch(/environment or key file/);
  });
});

describe('review rounds', () => {
  it.runIf(HAS_ACCOUNT_PROVIDER)('gives the exact brief only to an active Decider while the task awaits their review', async () => {
    const brief = 'Keep `at` and `amount`.\r\n\r\n  This is the original.';
    const t = app.teams.createByOperator(sys, {
      team_id: team, title: 'Review the acceptance brief', description: 'Implementation notes.', operator_brief: brief,
    });
    const detail = `/teams/${team}/tasks/${t.id}`, review = detail + '/review-files';
    const source = '/vault/Evidence/review-source.md', reason = 'Read the restricted evidence before reviewing.';
    const question = app.decisions.ask(coord, { team_id: team, question: 'Use the shared decision?' }).id;
    const privateGoal = 'A private proposed team objective.';
    const privateDecision = app.decisions.proposeTeamChange(coord, team, { kind: 'goal', goal: privateGoal });
    expect((await call(admin, 'POST', detail + '/knowledge', { kind: 'note', source, reason })).status).toBe(200);
    expect((await call(admin, 'POST', detail + '/knowledge', { kind: 'decision', source: question, reason: 'Read the team decision.' })).status).toBe(200);
    expect((await call(admin, 'POST', detail + '/knowledge', { kind: 'decision', source: privateDecision.id, reason: 'Read the operator-only decision.' })).status).toBe(200);
    app.db.prepare('UPDATE tasks SET read_notes=? WHERE id=?').run(JSON.stringify([source]), t.id);
    expect(await call(lena, 'GET', review)).toMatchObject({ status: 404 });
    expect((await call(admin, 'PUT', `/teams/${team}/deciders`, { user_ids: [lenaId] })).status).toBe(200);
    const retired = app.keys.createAgent('Former reviewer', null, sys);
    const key = app.keys.createSessionKey({ agentId: retired.id, label: 'Review team key' }, sys).credential;
    app.teams.addMember(team, { agent_id: retired.id, role: 'reviewer', credential_id: key.id }, sys);
    app.keys.setStatus(key.id, 'revoked', 'Fixture', sys);
    try {
      expect(await call(lena, 'GET', review)).toMatchObject({ status: 404 });
      app.teams.adminReassign(team, t.id, worker.id, sys);
      const assignee: Who = { agentId: worker.id, credId: worker.cred, tokenHash: 'fixture-assignee', rules: app.keys.rulesFor(worker.cred), cap: [] };
      app.teams.start_task(assignee, t.id);
      expect(app.teams.submit(assignee, { task_id: t.id, summary: 'Ready to review' })).toMatchObject({ status: 'in_review', reviewer_agent_id: null });
      const readNote = () => call(lena, 'GET', '/vault/preview?path=' + encodeURIComponent(source));
      const expectVisible = async (mayRead: boolean) => {
        const [taskOut, reviewOut, fileOut, decisionOut, privateOut] = await Promise.all([
          call(lena, 'GET', detail), call(lena, 'GET', review), readNote(), call(lena, 'GET', '/decisions/' + question),
          call(lena, 'GET', '/decisions/' + privateDecision.id),
        ]);
        expect(taskOut.status).toBe(200);
        expect(reviewOut).toMatchObject({ status: 200, body: { operator_brief: brief } });
        expect(decisionOut).toMatchObject({ status: 200, body: { decision: { question: 'Use the shared decision?' } } });
        expect(privateOut.status).toBe(404);
        for (const hidden of [privateDecision.id, privateDecision.question, privateGoal, 'Read the operator-only decision.'])
          expect(taskOut.text + reviewOut.text + privateOut.text).not.toContain(hidden);
        expect(taskOut.body.task.notes).toEqual(mayRead ? [source] : []);
        expect(reviewOut.body.relevant_knowledge).toEqual(taskOut.body.relevant_knowledge);
        expect(reviewOut.body.relevant_knowledge.map((ref: { source: string }) => ref.source)).toEqual(mayRead ? [source, question] : [question]);
        expect(reviewOut.text).not.toContain('"access"');
        if (mayRead) expect(fileOut.text).toContain('Unique scope-checked finding.');
        else {
          expect(fileOut.status).not.toBe(200);
          for (const hidden of [source, 'review-source.md', 'Private review evidence', 'Unique scope-checked finding', reason])
            expect(taskOut.text + reviewOut.text + fileOut.text).not.toContain(hidden);
        }
      };
      await expectVisible(false);
      expect((await call(admin, 'PUT', `/users/${lenaId}/folder-grants`, { grants: [{ path: '/Evidence/', mode: 'read' }] })).status).toBe(200);
      await expectVisible(true);
      expect((await call(admin, 'PUT', `/users/${lenaId}/folder-grants`, { grants: [] })).status).toBe(200);
      await expectVisible(false);
      expect((await call(lena, 'GET', detail)).body.task).not.toHaveProperty('operator_brief');
      app.db.prepare('UPDATE tasks SET reviewer_agent_id=? WHERE id=?').run(coord.agentId, t.id);
      expect(await call(lena, 'GET', review)).toMatchObject({ status: 404 });
      app.db.prepare("UPDATE tasks SET status='approved', reviewer_agent_id=NULL WHERE id=?").run(t.id);
      expect(await call(lena, 'GET', review)).toMatchObject({ status: 404 });
    } finally {
      app.teams.removeMember(team, retired.id, sys);
      await call(admin, 'PUT', `/teams/${team}/deciders`, { user_ids: [] });
      await call(admin, 'PUT', `/users/${lenaId}/folder-grants`, { grants: [] });
    }
  });

  it('lists every submission version, oldest first, with who handed it in', async () => {
    await submitRound([{ path: 'before-settings.png', content: PNG }, { path: 'after-settings.png', content: PNG }]);
    await submitRound([{ path: 'after-settings.png', content: PNG }, { path: 'diagram.svg', content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') }]);
    const k = await view();
    expect(k.attachments.rounds.map((v: { version: number }) => v.version)).toEqual([1, 2]);
    expect(k.attachments.rounds[0]).toMatchObject({ added_by_label: 'Developer 2', removed_at: null });
    expect(k.attachments.rounds[1].files.map((f: { path: string }) => f.path)).toEqual(['after-settings.png', 'diagram.svg']);
    // The SVG is not an image to the hub: it is served as a download only.
    expect(k.attachments.rounds[1].files[1].type).not.toMatch(/^image\//);
    // The count is the brief's latest files plus the latest round's.
    expect(k.attachments_count).toBe(4);
  });
  it('names the share a version was copied from', async () => {
    const sub = app.db.prepare("SELECT id FROM shares WHERE task_id=? AND task_role='brief'").get(task) as { id: string };
    app.db.prepare("UPDATE share_versions SET copied_from=? WHERE share_id=(SELECT id FROM shares WHERE task_id=? AND task_role='submission') AND version=2").run(`share:${sub.id}@v1`, task);
    const v = (await view()).attachments.rounds[1];
    expect(v.copied_from).toEqual({ name: 'Brief: Rename a team', version: 1 });
  });
  it('shows a removed set as removed, without its files', async () => {
    app.db.prepare("UPDATE shares SET status='revoked' WHERE task_id=? AND task_role='submission'").run(task);
    const k = await view();
    expect(k.attachments.rounds.every((v: { removed_at: number | null; files: unknown[] }) => v.removed_at && !v.files.length)).toBe(true);
    expect(k.attachments.brief.removed_at).toBeNull();
    expect(k.attachments_count).toBe(2);
    app.db.prepare("UPDATE shares SET status='open' WHERE task_id=? AND task_role='submission'").run(task);
  });
});

describe('the files the screen links to', () => {
  const get = (who: S, path: string) => fetch(`${base}${path}`, { headers: { cookie: who.cookie } });
  it('serves the brief\'s image and mockup at the URLs the console builds, and refuses a member', async () => {
    const v = (await view()).attachments.brief.version;
    const img = await get(admin, `/api/tasks/${task}/attachments/brief/file?path=sheet-1440.png&v=${v}`);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    const mock = await get(admin, `/api/tasks/${task}/attachments/brief/file?path=rename-sheet.html&v=${v}&as=mockup`);
    expect(mock.headers.get('content-type')).toMatch(/^text\/html/);
    expect(mock.headers.get('content-security-policy')).toMatch(/^sandbox; default-src 'none'/);
    if (HAS_ACCOUNT_PROVIDER) expect((await get(lena, `/api/tasks/${task}/attachments/brief/file?path=sheet-1440.png&v=${v}`)).status).not.toBe(200);
  });
  it('reaches a brief of ten versions or more, as Attach makes them', async () => {
    for (let n = (await view()).attachments.brief.version; n < 11; n++) {
      const k = await view();
      expect((await call(admin, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'sheet-1440.png', content: PNG, encoding: 'base64' }] })).status).toBe(200);
    }
    expect((await view()).attachments.brief.version).toBe(11);
    for (const v of [1, 10, 11]) expect((await get(admin, `/api/tasks/${task}/attachments/brief/file?path=sheet-1440.png&v=${v}`)).status, `v${v}`).toBe(200);
  });
});

describe('the count elsewhere', () => {
  it('shows only task-linked reported tokens to the operator once work is done', async () => {
    const now = Date.now(), machine = 'test-token-pc';
    const finished = app.teams.recordDone({ kind: 'admin', actor: sys }, { team_id: team, title: 'Closed task', summary: 'Work complete.' });
    app.db.prepare('INSERT INTO machines (id,name,created_at) VALUES (?,?,?)').run(machine, machine, now);
    const seed = app.db.prepare(`INSERT INTO wake_token_runs (id,machine_id,agent_id,team_id,task_id,day,reserved_input,opened_at,ended_at,counters)
      VALUES (?,?,?,?,?,?,0,?,?,?)`);
    const measured = JSON.stringify({ input: 50, output: 100, cache_read: 200, cache_write: 10, reasoning: 25 });
    seed.run('task-usage-worker', machine, worker.id, team, finished.id, now, now, now, measured);
    seed.run('task-usage-other', machine, worker.id, team, task, now, now, now, measured);
    seed.run('task-usage-running', machine, worker.id, team, finished.id, now, now, null, null);
    seed.run('task-usage-unreported', machine, worker.id, team, finished.id, now, now, now, null);
    const result = await call(admin, 'GET', `/teams/${team}/tasks/${finished.id}`);
    expect(result.body.task.recorded_tokens).toBe(360);
    expect((await view()).recorded_tokens).toBeNull();
    if (HAS_ACCOUNT_PROVIDER) expect((await call(lena, 'GET', `/teams/${team}/tasks/${finished.id}`)).body.task.recorded_tokens).toBeUndefined();
  });

  it('puts the count on the operator\'s board card', async () => {
    const t = (await call(admin, 'GET', `/teams/${team}`)).body.team;
    expect(t.board.find((k: { id: string }) => k.id === task).attachments).toBe(4);
  });
  it.runIf(HAS_ACCOUNT_PROVIDER)('gives a project member the count, never a file, a name or Attach', async () => {
    const r = await call(lena, 'GET', `/teams/${team}/tasks/${task}`);
    expect(r.status).toBe(200);
    expect(r.body.task.attachments_count).toBe(4);
    expect(r.body.task.attachments).toBeUndefined();
    for (const name of ['sheet-1440.png', 'rename-sheet.html', 'after-settings.png', 'diagram.svg', 'shr_']) expect(r.text).not.toContain(name);
    const board = await call(lena, 'GET', `/teams/${team}`);
    expect(board.body.team.board.find((k: { id: string }) => k.id === task).attachments).toBe(4);
    expect(board.text).not.toContain('sheet-1440.png');
    const k = await view();
    const att = await call(lena, 'POST', `/teams/${team}/tasks/${task}/attachments`, { version: k.version, files: [{ path: 'x.png', content: PNG, encoding: 'base64' }] });
    expect(att.status).toBe(403);
    expect((await view()).attachments.brief.version).toBe(k.attachments.brief.version);
  });
});

describe('what the share page is told', () => {
  it('names a task share by its uploader, not the task\'s creator, with the task, who reads it and each file\'s type', async () => {
    const sub = app.db.prepare("SELECT id FROM shares WHERE task_id=? AND task_role='submission'").get(task) as { id: string };
    const s = (await call(admin, 'GET', `/shares/${sub.id}`)).body.share;
    // The hub keeps the creator as the share's author; the console shows who uploaded the files.
    expect(s.author_agent_id).toBe(coord.agentId);
    expect(s.author_label).toBe('Developer 2');
    expect(s.task).toEqual({ id: task, team_id: team, title: 'Rename a team', assignee_label: 'Developer 2', reviewer_label: null });
    expect((await call(admin, 'GET', '/shares')).body.shares.find((x: { id: string }) => x.id === sub.id).author_label).toBe('Developer 2');
    const V = (await call(admin, 'GET', `/shares/${sub.id}/versions`)).body.versions;
    expect(V.map((v: { added_by_label: string }) => v.added_by_label)).toEqual(['Developer 2', 'Developer 2']);
    expect(V[0].files.map((f: { path: string; type: string }) => [f.path, f.type])).toEqual([['after-settings.png', 'image/png'], ['before-settings.png', 'image/png']]);
    if (HAS_ACCOUNT_PROVIDER) expect((await call(lena, 'GET', `/shares/${sub.id}/versions`)).status).toBe(403);
  });
  it('names the operator for what they attached to the brief', async () => {
    const b = app.db.prepare("SELECT id FROM shares WHERE task_id=? AND task_role='brief'").get(task) as { id: string };
    expect((await call(admin, 'GET', `/shares/${b.id}`)).body.share.author_label).toBe('The operator');
    expect((await call(admin, 'GET', `/shares/${b.id}/versions`)).body.versions.at(-1).added_by_label).toBe('The operator');
  });
  it('keeps an agent\'s own share under its author, with no task and no file types', async () => {
    const sh = app.shares.create({ agentId: worker.id, credId: worker.cred }, 'Own notes', null, []);
    app.shares.commitEntries(sh.id, [{ path: 'notes.txt', blob_hash: 'sha256:00', size: 5, is_text: true, stored: false }], { final: true, kind: 'inline' });
    const s = (await call(admin, 'GET', `/shares/${sh.id}`)).body.share;
    expect(s).toMatchObject({ author_label: 'Developer 2', task: null });
    const v = (await call(admin, 'GET', `/shares/${sh.id}/versions`)).body.versions[0];
    expect(v.added_by_label).toBeNull();
    expect(v.files).toEqual([{ path: 'notes.txt', size: 5 }]);
  });
});
