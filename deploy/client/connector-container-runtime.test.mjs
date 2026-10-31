import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogPayload, localContainerRuntime, readContainerCatalog } from './connector/container-runtime.mjs';
import { keyIdOf } from './connector/release.mjs';
import { validateOrder } from './connector/orders.mjs';

test('container orders select only a release-signed plan, and cleanup prevents delayed replays', async () => {
  const home=mkdtempSync(join(tmpdir(),'container-order-fixture-'));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const public_key=publicKey.export({format:'der',type:'spki'}).toString('base64');
  const id=keyIdOf(public_key), trust=()=>({keys:[{id,public_key}]});
  const clock=1_850_000_000_000;
  const catalog=JSON.stringify({format:1,sequence:2,expires_at:clock+600_000,plans:[{
    id:'test-plan',version:'1.2.3',image:'example.invalid/fixture@sha256:'+'a'.repeat(64),
    command:'/bin/test',user:'65534:65534',args:[],env:{},cpus:2,memory_mb:256,
  }]});
  const envelopeFor=(text)=>({catalog:text,key_id:id,signature:sign(null,catalogPayload(text),privateKey).toString('base64')});
  const envelope=envelopeFor(catalog);
  assert.equal(readContainerCatalog(envelope,trust(),clock+600_000),null);
  assert.equal(readContainerCatalog(envelopeFor(catalog.replace('65534:65534','0:0')),trust(),clock),null);
  assert.equal(readContainerCatalog({...envelope,catalog:catalog+' '},trust()),null);
  const catalogFile=join(home,'catalog.json');
  writeFileSync(catalogFile,JSON.stringify(envelope));
  const payload={operation:'start',work_id:'fixture',plan:'test-plan',device:'0',deadline:String(clock+60_000),cache:'no'};
  const order={id:'pca_test',kind:'container_work',payload};
  assert.equal(validateOrder({...order,payload:{...payload,device:'0,all'}}).ok,false);
  assert.equal(validateOrder({...order,payload:{...payload,command:'/bin/sh'}}).ok,false);
  assert.equal(validateOrder(order).ok,true);
  const calls=[];
  let container=null, volume=null;
  const run=async(args)=>{
    calls.push(args);
    if(args[0]==='container' && args[1]==='ls') return container ?? '';
    if(args[0]==='volume' && args[1]==='create') volume=args.at(-1);
    if(args[0]==='volume' && args[1]==='ls') return volume ?? '';
    if(args[0]==='run') {
      assert(args.includes('device=0') && args.includes('--read-only') && args.includes('--cap-drop'));
      assert.equal(args[args.indexOf('--user')+1],'65534:65534');
      assert.equal(args[args.indexOf('--network')+1],'none');
      assert.equal(args[args.indexOf('--entrypoint')+1],'/usr/bin/timeout');
      container=[args[args.indexOf('--name')+1],payload.deadline,args.find((arg)=>arg.startsWith('org.conclave.plan=')).split('=')[1]].join(' ');
    }
    if(args[0]==='container' && args[1]==='rm') container=null;
    if(args[0]==='volume' && args[1]==='rm') volume=null;
    return '';
  };
  try {
    const options={home,catalogFile,hubs:'hub-fixture',devices:'0',trust,run,now:()=>clock};
    const runtime=localContainerRuntime(options);
    assert.equal((await runtime.work('unapproved-hub',payload)).state,'failed');
    assert.equal((await runtime.work('hub-fixture',{...payload,device:'1'})).state,'failed');
    assert.deepEqual(await runtime.work('hub-fixture',payload),{state:'done',result:{status:'started'}});
    writeFileSync(catalogFile,JSON.stringify(envelopeFor(catalog.replace('"sequence":2','"sequence":1'))));
    assert.equal((await runtime.work('hub-fixture',{...payload,work_id:'rollback'})).state,'failed');
    writeFileSync(catalogFile,JSON.stringify(envelope));
    assert.equal((await runtime.work('unapproved-hub',payload)).state,'failed');
    assert.equal((await runtime.work('hub-fixture',{...payload,device:'1'})).state,'failed');
    assert.deepEqual(await runtime.work('hub-fixture',payload),{state:'done',result:{status:'started'}});
    writeFileSync(catalogFile,JSON.stringify(envelopeFor(catalog.replace('"sequence":2','"sequence":1'))));
    assert.equal((await runtime.work('hub-fixture',{...payload,work_id:'rollback'})).state,'failed');
    writeFileSync(catalogFile,JSON.stringify(envelope));
    assert.equal(calls.filter(([command])=>command==='run').length,1);
    assert.deepEqual(await runtime.work('hub-fixture',{operation:'stop',work_id:payload.work_id}),{state:'done',result:{status:'cleaned'}});
    assert.equal(volume,null);
    assert.equal(container,null);
    assert.equal((await localContainerRuntime(options).work('hub-fixture',payload)).state,'failed');
    assert.equal(calls.filter(([command])=>command==='run').length,1);
  } finally { rmSync(home,{force:true,recursive:true}); }
});
