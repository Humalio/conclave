import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { adminLogin, testConfig } from './hub.js';

it('maps research directions, hypothesis changes and evidence within one project', async () => {
  const config = testConfig(mkdtempSync(join(tmpdir(), 'roadmap-')));
  mkdirSync(config.vaultDir,{recursive:true});
  const app = await buildApp(config);
  try {
    const actor = {kind:'operator' as const,id:null};
    const p = app.blueprint.createProject({key:'ROAD',name:'Roadmap',kind:'research'},actor);
    app.blueprint.write(p.id,{version:p.version,ops:[
      {op:'upsert',kind:'line',key:'L1',title:'Understand the material',status:'active',fields:{mode:'validate'}},
      {op:'upsert',kind:'hypothesis',key:'H-L1-01',parent_key:'L1',title:'Trial hypothesis',status:'testing',fields:{statement:'A testable premise.'}},
      {op:'upsert',kind:'finding',key:'F-L1-01',parent_key:'L1',title:'Observed direction'},
      {op:'link',from:'F-L1-01',to:'H-L1-01',rel:'evidence'},
    ]},actor);
    app.blueprint.write(p.id,{version:app.blueprint.project(p.id)!.version,ops:[
      {op:'upsert',kind:'hypothesis',key:'H-L1-01',status:'inconclusive'},
    ]},actor);
    const other=app.blueprint.createProject({key:'ELSE',name:'Elsewhere',kind:'research'},actor);
    app.blueprint.write(other.id,{version:other.version,ops:[
      {op:'upsert',kind:'line',key:'L2',title:'Other direction',status:'active',fields:{mode:'explore'}},
    ]},actor);
    const base=await app.fastify.listen({host:'127.0.0.1',port:0});
    const {cookie}=await adminLogin(base);
    const response=await app.fastify.inject({method:'GET',url:`/api/projects/${p.id}/roadmap`,headers:{cookie}});
    expect(response.statusCode,response.body).toBe(200);
    const data=response.json();
    expect(data.items.map((item:{key:string})=>item.key)).toEqual(expect.arrayContaining(['L1','H-L1-01','F-L1-01']));
    expect(data.items).toHaveLength(3);
    expect(data.links).toEqual([{from_key:'F-L1-01',to_key:'H-L1-01',rel:'evidence'}]);
    expect(data.changes.filter((change:{key:string})=>change.key==='H-L1-01').map((change:{status:string})=>change.status))
      .toEqual(['testing','inconclusive']);
  } finally { await app.close(); }
});
