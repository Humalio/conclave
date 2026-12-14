import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';
import { addDestination, reportDestinations } from '../../deploy/client/connector/destinations.mjs';
import { syncProjectRepository } from '../../deploy/client/connector/projectRepository.mjs';

it('restores a private draft on a later PC and returns a commit without overwriting the first PC’s draft', async () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-handoff-'));
  const config = testConfig(join(root, 'hub'));
  mkdirSync(config.vaultDir, { recursive: true });
  const app = await buildApp(config);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  try {
    const url = await app.fastify.listen({host: '127.0.0.1', port: 0});
    const { cookie, csrf } = await adminLogin(url);
    const system = {kind: 'system' as const, id: null};
    const project = app.blueprint.createProject({key: 'SYNC', name: 'Repository handoff'}, {kind: 'operator', id: 'admin'});
    const path = '/api/projects/' + project.id + '/repository';
    const consoleApi = (method: string, target: string, body?: unknown) =>
      json(method, target, {cookie,'x-csrf-token': csrf}, body);
    async function json(method: string, target: string, headers: Record<string,string>, body?: unknown) {
      const r = await fetch(url + target, {method, headers:{...headers,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
      const value = await r.json() as any;
      if (!r.ok) throw Object.assign(Error(method+' '+target+' '+r.status+' '+JSON.stringify(value)), {status:r.status});
      return value;
    }
    await consoleApi('PUT',path,{enabled:true});
    async function pc(label: string, resume: boolean) {
      const machine=app.keys.createMachine(label,null,system);
      const auth={authorization:'Bearer '+app.keys.createAppKey({machineId:machine.id,appName:'claude-code'},system).secret};
      const folder=join(root,label,'work'),home=join(root,label,'connector'),scratch=join(root,label,'scratch');
      for(const dir of [folder,home,scratch])mkdirSync(dir,{recursive:true});
      const dest=addDestination(home,folder,'Project checkout',{hubKey:'one',repositorySync:true,repositoryProject:project.id}).destination;
      await json('POST','/connector/v1/check-in',auth,{version:'1.0.31', platform:'test',node:process.version,git:'git',clients:[],destinations:reportDestinations(home,true,'one')});
      await consoleApi('POST',path+'/attachments',{machine_id:machine.id,destination_id:dest.id,branch:'main',resume});
      async function tick(){
        const {attachments}=await json('GET','/connector/v1/project-repositories',auth);
        expect(attachments).toHaveLength(1);
        const attachment=attachments[0],wire='/connector/v1/project-repositories/'+attachment.id;
        const result=await syncProjectRepository({folder,scratch,attachment,selected:['notes.txt'],api:{
          read:(kind:string)=>json('GET',wire+'/'+kind,auth),
          put:(kind:string,body:unknown)=>json('PUT',wire+'/'+kind,auth,body),
        }});
        await json('POST',wire+'/status',auth,result); return result;
      }
      return {folder,tick};
    }
    const a=await pc('first',false);
    git(a.folder,'init','-b','main');
    git(a.folder,'config','user.name','User A');git(a.folder,'config','user.email','a@test.invalid');
    git(a.folder,'remote','add','origin','https://example.invalid/team/project.git');
    writeFileSync(join(a.folder,'tracked.txt'),'first\n');
    writeFileSync(join(a.folder,'.gitattributes'), '*.txt text eol=lf\n');
    git(a.folder,'add','.gitattributes','tracked.txt');git(a.folder,'commit','-m','Initial version');
    writeFileSync(join(a.folder,'tracked.txt'),'staged\n');git(a.folder,'add','tracked.txt');
    writeFileSync(join(a.folder,'tracked.txt'),'working\n');writeFileSync(join(a.folder,'notes.txt'),'private notes\n');
    writeFileSync(join(a.folder,'unselected.txt'),'keep locally\n');
    await a.tick();
    // Only the hub and the newly enrolled PC participate in this restore.
    const b=await pc('second',true);
    await b.tick();
    expect(git(b.folder,'show',':tracked.txt')).toBe('staged');
    expect(readFileSync(join(b.folder,'tracked.txt'),'utf8')).toBe('working\n');
    expect(readFileSync(join(b.folder,'notes.txt'),'utf8')).toBe('private notes\n');
    expect(git(b.folder,'status','--porcelain')).not.toContain('unselected.txt');
    git(b.folder,'config','user.name','User B');git(b.folder,'config','user.email','b@test.invalid');
    git(b.folder,'add','tracked.txt','notes.txt');git(b.folder,'commit','-m','Work from the second PC');
    await b.tick();
    await a.tick();
    expect(git(a.folder,'remote','get-url','origin')).toBe('https://example.invalid/team/project.git');
    expect(git(a.folder,'show',':tracked.txt')).toBe('staged');
    expect(readFileSync(join(a.folder,'tracked.txt'),'utf8')).toBe('working\n');
    expect(readFileSync(join(a.folder,'unselected.txt'),'utf8')).toBe('keep locally\n');
    // Uploads of shared history, resumes and detaches are audited, by ids only.
    const events=(action:string)=>app.db.prepare('SELECT target_id,details FROM audit_events WHERE action=? ORDER BY id').all(action) as {target_id:string;details:string}[];
    const uploads=events('repository.upload');
    expect(uploads.length).toBeGreaterThanOrEqual(2);
    expect(uploads.every(e=>e.target_id===project.id)).toBe(true);
    expect(Object.keys(JSON.parse(uploads.at(-1)!.details)).sort()).toEqual(['attachment_id','base','branch','head','machine_id']);
    expect(JSON.stringify(uploads)).not.toContain(root);
    const {attachments}=await consoleApi('GET',path);
    expect(attachments).toHaveLength(2);
    await consoleApi('POST',path+'/attachments/'+attachments[0].id+'/resume',{});
    expect(events('repository.resume').map(e=>JSON.parse(e.details).attachment_id)).toEqual([attachments[0].id]);
    // The private checkpoint stays while one of its owner's folders still syncs the branch, and goes with the last one.
    const checkpoints=()=>app.db.prepare("SELECT COUNT(*) n FROM repository_bundles WHERE project_id=? AND owner<>''").get(project.id);
    const shared=()=>app.db.prepare("SELECT COUNT(*) n FROM repository_bundles WHERE project_id=? AND owner=''").get(project.id);
    await consoleApi('DELETE',path+'/attachments/'+attachments[0].id);
    expect(checkpoints()).toEqual({n:1});
    await consoleApi('DELETE',path+'/attachments/'+attachments[1].id);
    expect(checkpoints()).toEqual({n:0});
    expect(shared()).toEqual({n:1});
    expect(events('repository.detach').map(e=>JSON.parse(e.details).attachment_id)).toEqual([attachments[0].id,attachments[1].id]);
  } finally { await app.close(); }
}, 90_000);
