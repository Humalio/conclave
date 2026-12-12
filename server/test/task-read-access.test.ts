/**
 * Task read access (specification, "Task read access"): the assignee and reviewer of a live task read the task's attachments, the vault notes it names and the share the assignee handed in, as a live check with no access request; read only, audited.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskKnowledge } from '../src/teams/taskKnowledge.js';
import { NoScope } from '../src/modules/people.js';
import type { Credential } from '../src/keys/keys.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp, type App } from '../src/app.js';
import { intakeOpen } from './intake.js';
import { testConfig, adminLogin } from './hub.js';

const sys = { kind: 'system' as const, id: null };
let app: App, base: string, appKey: string;
const clients: Client[] = [];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function agent(label: string) {
  const a = app.keys.createAgent(label, null, sys);
  const key = app.keys.createSessionKey({ agentId: a.id, label }, sys);
  const client = new Client({ name: label, version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${appKey}` } } }));
  const login = await client.callTool({ name: 'session_login', arguments: { session_key: key.secret } });
  const token = login.structuredContent!.session_token;
  return {
    id: a.id, label, policy: key.credential.policy_id as string,
    loginOn: (pcApp: Credential) => app.keys.login(pcApp, key.secret),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: { session_token: token, ...args } });
      return { error: !!result.isError, data: result.structuredContent as Record<string, any>, content: result.content as { type: string; text?: string; data?: string; mimeType?: string }[] };
    },
  };
}
type Agent = Awaited<ReturnType<typeof agent>>;
const code = (r: { data: Record<string, any> }) => r.data?.error as string | undefined;
const msg = (r: { data: Record<string, any>; content: { text?: string }[] }) => `${r.data?.message ?? ''} ${r.content.map((c) => c.text ?? '').join(' ')}`;

async function team(name: string) {
  const [coord, worker, creator, reviewer, backup, other] = await Promise.all(['coordinator', 'worker', 'creator', 'reviewer', 'backup', 'other'].map((l) => agent(`${name} ${l}`)));
  const t = app.teams.create({ name, goal: 'Attachments', grant_messaging: true, members: [
    { agent_id: coord!.id, role: 'coordinator' }, { agent_id: worker!.id, role: 'worker' }, { agent_id: creator!.id, role: 'worker' },
    { agent_id: reviewer!.id, role: 'reviewer' }, { agent_id: backup!.id, role: 'reviewer' }, { agent_id: other!.id, role: 'worker' },
  ] }, sys);
  app.teams.start(t.id, sys);
  return { t, coord: coord!, worker: worker!, creator: creator!, reviewer: reviewer!, backup: backup!, other: other! };
}
type Team = Awaited<ReturnType<typeof team>>;

/** A task with a brief, created for the creator (a worker), assigned to the worker, who starts it. */
async function briefed(f: Team, files: { path: string; content: string; encoding?: string }[] = [{ path: 'brief.md', content: '# Do the thing' }]) {
  const c = await f.coord.call('task_create', { team_id: f.t.id, title: 'Attach task', reviewer: f.reviewer.id, attachments: files });
  expect(c.error, msg(c)).toBe(false);
  const id = c.data.task.id as string;
  // Only a coordinator creates tasks; the creator rule reads the task's creator, which here is a worker of the team
  // (a coordinator who has since moved to another role, say).
  app.db.prepare('UPDATE tasks SET created_by_agent=? WHERE id=?').run(f.creator.id, id);
  expect((await f.coord.call('task_assign', { task_id: id, agent_id: f.worker.id })).error).toBe(false);
  expect((await f.worker.call('task_start', { task_id: id })).error).toBe(false);
  return id;
}
const setOf = (taskId: string, role: 'brief' | 'submission') => (app.db.prepare('SELECT * FROM shares WHERE task_id=? AND task_role=?').get(taskId, role) as { id: string; status: string; author_agent_id: string } | undefined);
/** Add rules to the agent's key, keeping those its team gave it. */
const grant = (a: Agent, ...rules: { effect: 'allow' | 'deny'; actions: string[]; resource: string }[]) => app.keys.setRules(a.policy, [...app.keys.rules(a.policy), ...rules] as never, 'test', sys);
const reads = async (a: Agent, shareId: string) => !(await a.call('share_info', { share_id: shareId })).error;
/** A share the agent makes and fills itself (a share of its own, as it would before copying). */
async function ownShare(a: Agent, files: { path: string; content: string }[], withIds: string[]) {
  const c = await a.call('share_create', { name: 'Own evidence', with: withIds });
  expect(c.error, msg(c)).toBe(false);
  const id = c.data.share_id as string;
  expect((await a.call('share_upload', { share_id: id, files, final: true })).error).toBe(false);
  return id;
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ah-taskread-'));
  const vaultDir = join(dir, 'vault'); mkdirSync(join(vaultDir, 'Notes'), { recursive: true }); writeFileSync(join(vaultDir, 'Notes', 'plan.md'), '# Plan\nthe input'); writeFileSync(join(vaultDir, 'Notes', 'secret.md'), '# Secret');
  writeFileSync(join(vaultDir, 'Notes', 'lesson.md'), '# Evidence\nA finding');
  writeFileSync(join(vaultDir, 'Notes', 'role-only.md'), '# Role-only evidence\nUnique current-holder finding.');
  writeFileSync(join(vaultDir, 'Notes', 'independent.md'), '# Independent evidence\nUnique independent finding.');
  app = await buildApp(testConfig(dir, { dbFile: join(dir, 'data', 'test.db'), vaultDir, pepper: 'test', publicUrl: 'http://fixture.test', adminPassword: 'fixture password' }));
  intakeOpen(app);
  await app.store.ready;
  await app.fastify.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.fastify.server.address() as { port: number }).port}`;
  const pc = app.keys.createMachine('fixture', null, sys);
  appKey = app.keys.createAppKey({ machineId: pc.id, appName: 'test', maxLiveSessions: 200 }, sys).secret;
});
afterAll(async () => { await Promise.all(clients.map((c) => c.close())); await app.close(); });


const rmsg = async (a: Agent, p: string) => { const r = await a.call('file_read', { path: p }); return r.error ? msg(r) : 'ok'; };
const alias = () => (app as unknown as { vault: { alias: string } }).vault.alias;
/** The file tools are theirs to call (tool grant); what they may read is the question. */
const fileTools = (...as: Agent[]) => as.forEach((a) => grant(a, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:file_*' }, { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:share_*' }));
/** A path rule the team gave (team_id set) on one agent's policy: the team's own path rules. */
let ruleN = 0;
const teamPath = (f: Team, on: Agent, resource: string) => app.db.prepare('INSERT INTO permission_rules(id,policy_id,position,effect,actions,resource,from_template,note,team_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run('rule_tr' + (++ruleN), on.policy, 900 + ruleN, 'allow', JSON.stringify(['fs.read']), 'path:' + resource, null, 'test', f.t.id, Date.now());
const ver = (id: string) => app.teams.task(id)!.version;
const note = (n: string) => `/${alias()}/Notes/${n}`;
const auditCount = (action: string) => (app.db.prepare('SELECT COUNT(*) c FROM audit_events WHERE action=?').get(action) as { c: number }).c;

describe('task read access', () => {
  it('resolves explicit knowledge in task details, review files and agent reads under current source permissions', async () => {
    const f = await team('Knowledge');
    const task = await briefed(f);
    const session = await adminLogin(base,'admin','fixture password');
    const route = '/api/teams/' + f.t.id + '/tasks/' + task;
    const request = async (method: string, url: string, body?: unknown) => {
      const response = await fetch(base + url, { method, headers: {cookie: session.cookie, 'x-csrf-token':session.csrf, ...(body ? {'content-type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {}) });
      const result = await response.json() as any;
      expect(response.status,JSON.stringify(result)).toBe(200);
      return result;
    };
    const source = '/vault/Notes/lesson.md', reason = 'Compare the private evidence.';
    const note = {kind:'note',source,section:'Evidence',reason};
    const post = (body: unknown) => request('POST',route+'/knowledge',body);
    const attached = (await post(note)).relevant_knowledge[0];
    expect(attached).toMatchObject({...note,revision:expect.stringMatching(/^sha256:/)});
    expect((await post(note)).relevant_knowledge).toHaveLength(1);
    const asked = await f.coord.call('team_ask',{team_id:f.t.id,question:'Which baseline should we repeat?'});
    expect(asked.error,msg(asked)).toBe(false);
    const decision = {kind:'decision',source:asked.data.decision_id,reason:'Resolve the baseline before measuring.'};
    await post(decision);
    const consoleRefs = async () => (await request('GET',route)).relevant_knowledge;
    const operatorRefs = await consoleRefs();
    const refs = operatorRefs.map(({access, ...ref}: {access:unknown;[key:string]:unknown}) => ref);
    expect((await request('GET',route+'/review-files')).relevant_knowledge).toEqual(operatorRefs);
    expect(operatorRefs[0].access).toMatchObject({assignee:{state:'denied',agent_id:f.worker.id},reviewer:{state:'denied',agent_id:f.reviewer.id}});
    expect(refs[1]).toMatchObject({...decision,status:'open'});
    const memberView = new TaskKnowledge(app.db,app.vault,app.store,app.decisions,app.teams,() => true,() => true,
      () => { throw Error('A member must never trigger access diagnostics.'); });
    const member = new NoScope('member-fixture',false);
    member.canSee = () => true;
    expect(memberView.console(task,f.t.id,member,app.approvals)).toEqual([refs[0]]);
    const read = () => f.worker.call('task_list',{task_id:task});
    grant(f.worker,{effect:'allow',actions:['tool.invoke'],resource:'tool:team_decisions'});
    let got = await read();
    expect(got.error,msg(got)).toBe(false);
    expect(got.data.tasks[0].relevant_knowledge).toEqual([refs[1]]);
    expect(JSON.stringify(got)).not.toContain(reason);
    grant(f.worker,{effect:'allow',actions:['fs.read'],resource:'path:'+source},{effect:'allow',actions:['tool.invoke'],resource:'tool:file_read'});
    expect((await read()).data.tasks[0].relevant_knowledge).toEqual(refs);
    expect((await consoleRefs())[0].access.assignee.state).toBe('allowed');
    const pc2 = app.keys.createMachine('knowledge-second-pc',null,sys);
    const second = app.keys.createAppKey({machineId:pc2.id,appName:'limited'},sys).credential;
    app.keys.setRules(second.policy_id!, [{effect:'allow',actions:['tool.invoke'],resource:'tool:*'},
      {effect:'deny',actions:['fs.read'],resource:'path:'+source}], 'limited app', sys);
    f.worker.loginOn(second);
    expect((await consoleRefs())[0].access.assignee).toMatchObject({state:'unknown',reason:'mixed_sessions'});
    app.db.prepare('UPDATE session_tokens SET expires_at=0 WHERE app_credential_id=?').run(second.id);
    expect((await consoleRefs())[0].access.assignee.state).toBe('allowed');
    grant(f.worker,{effect:'deny',actions:['tool.invoke'],resource:'tool:team_decisions'});
    got = await read();
    expect(got.data.tasks[0].relevant_knowledge).toEqual([refs[0]]);
    expect(JSON.stringify(got)).not.toContain(decision.reason);
    // A named note is an independent, role-bound source grant. Both reads and the inspector use it.
    grant(f.coord,{effect:'allow',actions:['fs.read'],resource:'path:'+source});
    teamPath(f, f.other, source);
    fileTools(f.reviewer);
    const named = await f.coord.call('task_update',{task_id:task,version:ver(task),notes:[source]});
    expect(named.error,msg(named)).toBe(false);
    expect((await f.reviewer.call('file_read',{path:source})).error).toBe(false);
    expect((await consoleRefs())[0].access.reviewer.state).toBe('allowed');
    const cleared = await f.coord.call('task_update',{task_id:task,version:ver(task),notes:[]});
    expect(cleared.error,msg(cleared)).toBe(false);
    expect((await consoleRefs())[0].access.reviewer.state).toBe('denied');
    const submitted = await f.worker.call('task_submit',{task_id:task,summary:'Measured the baseline.'});
    expect(submitted.error,msg(submitted)).toBe(false);
    grant(f.reviewer,{effect:'allow',actions:['tool.invoke'],resource:'tool:team_decisions'});
    const delivery = await f.reviewer.call('work_next',{kinds:['review_requested'],wait_seconds:0});
    expect(delivery.data.item.task.relevant_knowledge).toEqual([refs[1]]);
    expect(JSON.stringify(delivery)).not.toContain(reason);
    const renamed = '/vault/Notes/renamed.md';
    await request('POST','/api/vault/files/rename',{from:source,to:renamed,base_revision:attached.revision});
    expect(JSON.stringify(await read())).not.toContain('renamed.md');
    const updated = (await post({...note,source:renamed})).relevant_knowledge;
    expect(updated).toHaveLength(2);
    expect(updated[0]).toMatchObject({id:attached.id,source:renamed});
    const remaining = (await request('DELETE',route+'/knowledge/'+attached.id)).relevant_knowledge;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({...refs[1],access:{assignee:{state:'denied'},reviewer:{state:'allowed'}}});
    app.db.prepare('UPDATE session_tokens SET expires_at=0 WHERE session_credential_id IN (SELECT id FROM credentials WHERE agent_id=?)').run(f.worker.id);
    app.db.prepare('UPDATE tasks SET reviewer_agent_id=NULL WHERE id=?').run(task);
    expect((await consoleRefs())[0].access).toEqual({
      assignee:{state:'unknown',reason:'no_live_session',agent_id:f.worker.id}, reviewer:{state:'unassigned',agent_id:null}
    });
  });
  it('checks the recovered path on every agent read and never offers a protected copy as a recovery candidate', async () => {
    const f = await team('Portable ACL'), task = await briefed(f);
    const rel = 'Notes/portable-reader.md', next = 'Notes/portable-renamed.md', path = '/vault/'+rel;
    writeFileSync(join(app.config.vaultDir,rel),'Historical evidence.');
    const {cookie,csrf}=await adminLogin(base,'admin','fixture password');
    const route = '/api/teams/'+f.t.id+'/tasks/'+task+'/knowledge';
    const admin = async (method:string,url:string,body?:unknown) => {
      const r=await fetch(base+url,{method,headers:{cookie,'x-csrf-token':csrf,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
      expect(r.status).toBe(200);
      return r.json() as Promise<any>;
    };
    const reason = 'Private access-test rationale.';
    const ref=(await admin('POST',route,{kind:'note',source:path,reason})).relevant_knowledge[0];
    const endpoint=route+'/'+ref.id+'/identity';
    const enabled=await admin('POST',endpoint+'/enable',{base_revision:ref.revision});
    grant(f.worker,{effect:'allow',resource:'tool:file_read',actions:['tool.invoke']},{effect:'allow',resource:'path:'+path,actions:['fs.read']});
    const read=async()=>JSON.stringify(await f.worker.call('task_list',{task_id:task}));
    expect(await read()).toContain(reason);
    renameSync(join(app.config.vaultDir,rel),join(app.config.vaultDir,next));
    writeFileSync(join(app.config.vaultDir,next),readFileSync(join(app.config.vaultDir,next),'utf8')+' New evidence.');
    await app.store.reconcile([rel,next]);
    expect((await admin('GET',endpoint)).source).toBe('/vault/'+next);
    let agentView=await read();
    for(const text of [reason,next,enabled.portable_id]) expect(agentView).not.toContain(text);
    grant(f.worker,{effect:'allow',resource:'path:/vault/'+next,actions:['fs.read']});
    expect(await read()).toContain(reason);
    const protectedDir='99 Conclave', protectedNote=protectedDir+'/portable-copy.md';
    mkdirSync(join(app.config.vaultDir,protectedDir),{recursive:true});
    copyFileSync(join(app.config.vaultDir,next),join(app.config.vaultDir,protectedNote));
    await app.store.reconcile([protectedNote]);
    expect((await admin('GET',endpoint)).candidates).toEqual([]);
    renameSync(join(app.config.vaultDir,next),join(app.config.vaultDir,protectedDir,'moved.md'));
    await app.store.reconcile([next,protectedDir+'/moved.md']);
    expect(await admin('GET',endpoint)).toMatchObject({state:'missing',candidates:[]});
    agentView=await read();
    for(const text of [reason,protectedNote,enabled.portable_id]) expect(agentView).not.toContain(text);
  });

  it('the reviewer opens the attachment and a named note with no access request, read only', async () => {
    const f = await team('Read ok');
    grant(f.coord, { effect: 'allow', actions: ['fs.read'], resource: `path:/${alias()}/Notes/**` });
    teamPath(f, f.other, note('plan.md'));
    fileTools(f.worker, f.reviewer, f.backup, f.other);
    const id = await briefed(f, [{ path: 'shot.png', content: PNG, encoding: 'base64' }]);
    const brief = setOf(id, 'brief')!;
    const before = auditCount('task.note_read');
    expect((await f.reviewer.call('file_read', { path: note('plan.md') })).error, 'not named yet').toBe(true);
    const u = await f.coord.call('task_update', { task_id: id, version: ver(id), notes: [note('plan.md')] });
    expect(u.error, msg(u)).toBe(false);
    for (const a of [f.reviewer, f.worker]) {
      const r = await a.call('file_read', { path: note('plan.md') });
      expect(r.error, a.label + msg(r)).toBe(false);
      expect(r.data.content).toContain('the input');
      expect((await a.call('file_stat', { path: note('plan.md') })).error).toBe(false);
    }
    expect(await reads(f.reviewer, brief.id)).toBe(true);
    expect(auditCount('task.note_read')).toBe(before + 2);
    expect(auditCount('task.notes')).toBeGreaterThan(0);
    // Only the named note, and read only.
    expect((await f.reviewer.call('file_read', { path: note('secret.md') })).error).toBe(true);
    expect((await f.reviewer.call('file_update', { path: note('plan.md'), content: 'x' })).error).toBe(true);
    expect((await f.creator.call('file_read', { path: note('plan.md') })).error, 'a member who is neither').toBe(true);
  });

  it('a note its namer cannot read is refused when named, and a hand-set one is still refused to the assignee', async () => {
    const f = await team('Read refused');
    grant(f.coord, { effect: 'allow', actions: ['fs.read'], resource: `path:/${alias()}/Notes/**` });
    teamPath(f, f.other, note('plan.md'));
    fileTools(f.worker, f.reviewer, f.backup, f.other);
    const id = await briefed(f);
    const v = ver(id);
    const r = await f.coord.call('task_update', { task_id: id, version: v, notes: [note('secret.md')] });
    expect(r.error).toBe(true);
    expect(code(r)).toBe('denied');
    expect((await f.worker.call('file_read', { path: note('secret.md') })).error).toBe(true);
    // Outside the team's own paths is refused even though the namer can read it (secret.md); inside them it is accepted.
    expect(msg(r)).toContain('outside the paths this team is given');
    expect((await f.coord.call('task_update', { task_id: id, version: ver(id), notes: [note('plan.md')] })).error).toBe(false);
  });

  it('an operator deny or a lost team path stops the read; a reserved folder is never opened this way', async () => {
    const f = await team('Read deny');
    fileTools(f.worker, f.reviewer, f.backup, f.other);
    grant(f.coord, { effect: 'allow', actions: ['fs.read'], resource: `path:/${alias()}/Notes/**` });
    teamPath(f, f.other, note('plan.md'));
    const id = await briefed(f);
    expect((await f.coord.call('task_update', { task_id: id, version: ver(id), notes: [note('plan.md')] })).error).toBe(false);
    expect(await rmsg(f.worker, note('plan.md'))).toBe('ok');
    grant(f.worker, { effect: 'deny', actions: ['fs.read'], resource: `path:${note('plan.md')}` } as never);
    expect((await f.worker.call('file_read', { path: note('plan.md') })).error, 'explicit deny wins').toBe(true);
    expect((await f.worker.call('file_stat', { path: note('plan.md') })).error, 'explicit deny wins for stat').toBe(true);
    expect(await rmsg(f.reviewer, note('plan.md'))).toBe('ok');
    app.db.prepare('DELETE FROM permission_rules WHERE team_id=?').run(f.t.id);
    expect((await f.reviewer.call('file_read', { path: note('plan.md') })).error, 'the team no longer covers it').toBe(true);
  });

  it('access ends with the reviewer change and with the task', async () => {
    const f = await team('Read ends');
    grant(f.coord, { effect: 'allow', actions: ['fs.read'], resource: `path:/${alias()}/Notes/**` });
    teamPath(f, f.other, note('plan.md'));
    fileTools(f.worker, f.reviewer, f.backup, f.other);
    const id = await briefed(f);
    let v = ver(id);
    const brief = setOf(id, 'brief')!;
    expect((await f.coord.call('task_update', { task_id: id, version: v, notes: [note('plan.md')] })).error).toBe(false);
    expect(await rmsg(f.reviewer, note('plan.md'))).toBe('ok');
    expect((await f.reviewer.call('file_read', { path: note('plan.md') })).error).toBe(false);
    v = ver(id);
    expect((await f.coord.call('task_update', { task_id: id, version: v, reviewer: f.backup.id })).error).toBe(false);
    expect((await f.reviewer.call('file_read', { path: note('plan.md') })).error, 'old reviewer').toBe(true);
    expect(await reads(f.reviewer, brief.id), 'old reviewer, attachment').toBe(false);
    expect((await f.backup.call('file_read', { path: note('plan.md') })).error, 'new reviewer').toBe(false);
    app.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(id);
    for (const a of [f.worker, f.backup]) {
      expect((await a.call('file_read', { path: note('plan.md') })).error, a.label).toBe(true);
      expect(await reads(a, brief.id), a.label + ' attachment').toBe(false);
    }
  });

  it('updates both holders’ source access and hides lost sources from the same existing MCP logins', async () => {
    const f = await team('Knowledge holders');
    const roleNote = note('role-only.md'), independentNote = note('independent.md');
    fileTools(f.worker, f.other, f.reviewer, f.backup);
    grant(f.coord, { effect: 'allow', actions: ['fs.read'], resource: 'path:' + roleNote });
    teamPath(f, f.creator, roleNote);
    for (const agent of [f.worker, f.reviewer]) {
      grant(agent, { effect: 'allow', actions: ['fs.read'], resource: 'path:' + independentNote },
        { effect: 'allow', actions: ['tool.invoke'], resource: 'tool:team_decisions' });
    }
    for (const agent of [f.other, f.backup]) grant(agent, { effect: 'deny', actions: ['tool.invoke'], resource: 'tool:team_decisions' });

    const task = await briefed(f), route = `/api/teams/${f.t.id}/tasks/${task}`;
    const session = await adminLogin(base, 'admin', 'fixture password');
    const operator = async (method: string, suffix = '', body?: unknown) => {
      const response = await fetch(base + route + suffix, { method, headers: { cookie: session.cookie, 'x-csrf-token': session.csrf,
        ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const result = await response.json() as any;
      expect(response.status, JSON.stringify(result)).toBe(200);
      return result;
    };
    const title = 'Which private baseline is authoritative?', context = 'The competing baseline was measured on the hidden fixture.';
    const asked = await f.coord.call('team_ask', { team_id: f.t.id, question: title, context });
    expect(asked.error, msg(asked)).toBe(false);
    const decisionId = asked.data.decision_id;
    const roleReason = 'Use the private comparison for this review.';
    const decisionReason = 'Apply this decision before final review.';
    await operator('POST', '/knowledge', { kind: 'note', source: roleNote, section: 'Role-only evidence', reason: roleReason });
    await operator('POST', '/knowledge', { kind: 'note', source: independentNote, reason: 'Separately shared instruction.' });
    await operator('POST', '/knowledge', { kind: 'decision', source: decisionId, reason: decisionReason });
    const named = await f.coord.call('task_update', { task_id: task, version: ver(task), notes: [roleNote] });
    expect(named.error, msg(named)).toBe(false);

    const readDecision = (agent: Agent) => agent.call('team_decisions', { team_id: f.t.id, decision_id: decisionId });
    const taskRead = (agent: Agent) => agent.call('task_list', { task_id: task });
    const runRead = async (agent: Agent, expected: { role: boolean; independent: boolean; decision: boolean }) => {
      const direct = [];
      for (const path of [roleNote, independentNote]) direct.push(await agent.call('file_read', { path }));
      const decision = await readDecision(agent);
      expect(direct.map((r) => !r.error), agent.label).toEqual([expected.role, expected.independent]);
      expect(!decision.error, agent.label).toBe(expected.decision);
      const taskResult = await taskRead(agent);
      expect(taskResult.error, msg(taskResult)).toBe(false);
      expect(taskResult.data.tasks[0].relevant_knowledge?.map((ref: { source: string }) => ref.source) ?? [], agent.label)
        .toEqual([expected.role && roleNote, expected.independent && independentNote, expected.decision && decisionId].filter(Boolean));
      const encoded = JSON.stringify(taskResult);
      if (!expected.role) for (const privateTerm of [roleNote, 'role-only.md', 'Role-only evidence', 'Unique current-holder finding', roleReason]) expect(encoded, agent.label).not.toContain(privateTerm);
      if (!expected.independent) for (const privateTerm of [independentNote, 'independent.md', 'Independent evidence', 'Unique independent finding']) expect(encoded, agent.label).not.toContain(privateTerm);
      if (!expected.decision) for (const privateTerm of [decisionId, title, context, decisionReason]) expect(encoded, agent.label).not.toContain(privateTerm);
    };
    const operatorStates = async (worker: Agent, reviewer: Agent, originals: boolean[]) => {
      const refs = (await operator('GET')).relevant_knowledge;
      expect((await operator('GET', '/review-files')).relevant_knowledge).toEqual(refs);
      expect(refs.map((ref: any) => [ref.access.assignee.agent_id, ref.access.reviewer.agent_id]))
        .toEqual([[worker.id, reviewer.id], [worker.id, reviewer.id], [worker.id, reviewer.id]]);
      expect(refs.map((ref: any) => [ref.access.assignee.state, ref.access.reviewer.state])).toEqual([
        ['allowed', 'allowed'], originals.map((holds) => holds ? 'allowed' : 'denied'), originals.map((holds) => holds ? 'allowed' : 'denied'),
      ]);
    };
    await operatorStates(f.worker, f.reviewer, [true, true]);
    await runRead(f.worker, { role: true, independent: true, decision: true });
    await runRead(f.reviewer, { role: true, independent: true, decision: true });
    await runRead(f.other, { role: false, independent: false, decision: false });
    await runRead(f.backup, { role: false, independent: false, decision: false });

    await operator('POST', '/reassign', { agent_id: f.other.id });
    await operatorStates(f.other, f.reviewer, [false, true]);
    await runRead(f.worker, { role: false, independent: true, decision: true });
    await runRead(f.other, { role: true, independent: false, decision: false });
    expect((await f.other.call('task_start', { task_id: task })).error).toBe(false);
    expect((await f.other.call('task_submit', { task_id: task, summary: 'Measured after reassignment.' })).error).toBe(false);
    const nextReview = { kinds: ['review_requested'], wait_seconds: 0 };
    const initialReview = await f.reviewer.call('work_next', nextReview);
    expect(initialReview.error, msg(initialReview)).toBe(false);
    expect(initialReview.data.item.task.relevant_knowledge.map((ref: { source: string }) => ref.source)).toEqual([roleNote, independentNote, decisionId]);

    const reassigned = await f.coord.call('task_update', { task_id: task, version: ver(task), reviewer: f.backup.id });
    expect(reassigned.error, msg(reassigned)).toBe(false);
    await operatorStates(f.other, f.backup, [false, false]);
    await runRead(f.reviewer, { role: false, independent: true, decision: true });
    const noLongerReview = await f.reviewer.call('work_next', nextReview);
    expect(noLongerReview.error, msg(noLongerReview)).toBe(false);
    expect(noLongerReview.data.status).toBe('idle');
    expect(JSON.stringify(noLongerReview)).not.toContain(roleNote);
    const review = await f.backup.call('work_next', nextReview);
    expect(review.error, msg(review)).toBe(false);
    expect(review.data.item.task.relevant_knowledge.map((ref: { source: string }) => ref.source)).toEqual([roleNote]);
    for (const privateTerm of [independentNote, 'Independent evidence', 'Unique independent finding', decisionId, title, context, decisionReason]) expect(JSON.stringify(review)).not.toContain(privateTerm);
    await runRead(f.backup, { role: true, independent: false, decision: false });
  });

  it('the reviewer reads the submitted evidence while the task lives, every read is audited, and a share the submitter cannot read is not copied in', async () => {
    const f = await team('Read share');
    fileTools(f.worker, f.reviewer, f.backup, f.other);
    const id = await briefed(f);
    const own = await ownShare(f.worker, [{ path: 'ev.md', content: 'evidence' }], [f.coord.id]);
    const s = await f.worker.call('task_submit', { task_id: id, summary: 'done', share_id: own });
    expect(s.error, msg(s)).toBe(false);
    const set = app.teams.task(id)!.share_id!;
    const before = auditCount('task.share_read');
    const r = await f.reviewer.call('share_read', { share_id: set, version: 1, path: 'ev.md' });
    expect(r.error, msg(r)).toBe(false);
    expect(auditCount('task.share_read')).toBe(before + 1);
    app.db.prepare("UPDATE tasks SET status='changes_requested' WHERE id=?").run(id);
    expect((await f.reviewer.call('share_read', { share_id: set, version: 1, path: 'ev.md' })).error).toBe(false);
    expect((await f.reviewer.call('share_comment', { share_id: set, text: 'hi' })).error, 'read only').toBe(true);
    const theirs = await ownShare(f.other, [{ path: 'x.md', content: 'x' }], [f.coord.id]);
    const again = await f.worker.call('task_submit', { task_id: id, summary: 'again', share_id: theirs });
    expect(again.error, 'a share the submitter cannot read is refused').toBe(true);
  });
});
