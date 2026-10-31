import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp } from '../src/app.js';
import { BUILTIN_MODULES } from '../src/modules/builtin.js';
import { defineModule, ModuleRegistry, MODULE_API } from '../src/modules/registry.js';
import { ADMIN_PASSWORD, ADMIN_USERNAME, testConfig } from './hub.js';

it('serves a module asset only to an authorized console session while the module is on', async () => {
  const dir=mkdtempSync(join(tmpdir(),'module-asset-fixture-'));
  try {
    mkdirSync(join(dir,'vault'));
    const file=join(dir,'fixture.js');
    writeFileSync(file,'export default () => {};');
    const module=defineModule({
      id:'example',name:'Example',summary:'Fixture',moduleApi:MODULE_API,version:'1',
      dependsOn:[],settings:{},tables:[],migrations:[],jobs:[],instructions:[],tools:[],routes:{},
      console:{nav:[],screens:[]}, consoleAsset:pathToFileURL(file),
    });
    const modules=new ModuleRegistry([...BUILTIN_MODULES,module]);
    const app=await buildApp(testConfig(dir),{modules});
    try {
      const url='/modules/example/console.js';
      const absent=await app.fastify.inject({url});
      expect(absent.statusCode).toBe(404);
      expect(absent.headers['cache-control']).toBe('private, no-cache');
      const login=await app.fastify.inject({method:'POST',url:'/api/login',payload:{username:ADMIN_USERNAME,password:ADMIN_PASSWORD}});
      const cookie=login.cookies.map(({name,value})=>name+'='+value).join('; ');
      const headers={cookie,'x-csrf-token':login.json().csrf};
      const allowed=await app.fastify.inject({url,headers});
      expect(allowed.statusCode).toBe(200);
      expect(allowed.body).toBe('export default () => {};');
      expect((await app.fastify.inject({url:'/api/me',headers})).json().modules.some(({id}:{id:string})=>id==='example')).toBe(true);
      const stopped=await app.fastify.inject({method:'POST',url:'/api/modules/example',headers,payload:{on:false,password:ADMIN_PASSWORD}});
      expect(stopped.statusCode).toBe(200);
      expect((await app.fastify.inject({url,headers})).statusCode).toBe(404);
      expect((await app.fastify.inject({url:'/api/me',headers})).json().modules.some(({id}:{id:string})=>id==='example')).toBe(false);
    } finally { await app.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
