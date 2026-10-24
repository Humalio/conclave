/** A connector runs only locally enabled, release-signed container plans. The hub picks an id, a device and a deadline. */
import { execFile } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, readJson } from './paths.mjs';
import { promisify } from 'node:util';
import { keyOf, loadTrust } from './release.mjs';

const context = 'CONCLAVE-CONTAINER-CATALOG/1\n';
const ref = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const image = /^[a-z0-9][a-z0-9./:_-]{2,200}@sha256:[a-f0-9]{64}$/;
const command = /^\/[A-Za-z0-9/_-]{1,120}$/;
const device = /^(?:\d{1,3}|(?:GPU|MIG)-[a-f0-9-]{8,80})$/i;
const envName = /^[A-Z][A-Z0-9_]{0,63}$/;
const execute = promisify(execFile);
const maxRun = 12 * 60 * 60 * 1000;
const containerNamespace = 'org.conclave.work';
const expiresLabel = 'org.conclave.expires';
const signedDigest = 'org.conclave.plan';

export const catalogPayload = (text) => Buffer.from(context + text, 'utf8');
export const containerCommands = {
  start: { operation: /^start$/, work_id: ref, plan: ref, device, deadline: /^[1-9]\d{12}$/, cache: /^(?:yes|no)$/ },
  stop: { operation: /^stop$/, work_id: ref },
};
const isObject = (value) => !!value && !Array.isArray(value) && typeof value === 'object';
const between = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export function readContainerCatalog(envelope, trust, now = Date.now()) {
  if (!isObject(envelope) || typeof envelope.catalog !== 'string' || envelope.catalog.length > 32768
      || typeof envelope.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)) return null;
  const signer = trust.keys.find((entry) => entry.id === envelope.key_id);
  const key = keyOf(signer);
  if (!key || !verify(null, catalogPayload(envelope.catalog), key, Buffer.from(envelope.signature, 'base64'))) return null;
  try {
    const catalog = JSON.parse(envelope.catalog);
    if (catalog.format !== 1 || !Number.isSafeInteger(catalog.sequence) || catalog.sequence < 1
        || !Number.isSafeInteger(catalog.expires_at) || catalog.expires_at <= now || !Array.isArray(catalog.plans) || catalog.plans.length > 20) return null;
    const plans = new Map();
    for (const plan of catalog.plans) {
      if (!isObject(plan) || Object.keys(plan).some((k) => !['id','image','version','command','args','env','cpus','memory_mb','model','runtime','role','network','user'].includes(k))) return null;
      const {id,version,cpus,memory_mb,args,env,model,runtime,role,user,network='none'} = plan;
      const uid = typeof user === 'string' && /^([1-9][0-9]{0,8}):([1-9][0-9]{0,8})$/.test(user);
      if (!uid || typeof network !== 'string' || !ref.test(network) || ['host','bridge','default'].includes(network)) return null;
      if (typeof id !== 'string' || !ref.test(id) || plans.has(id)
        || typeof version !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(version)
        || typeof plan.image !== 'string' || !image.test(plan.image)
        || typeof plan.command !== 'string' || !command.test(plan.command) || plan.command.includes('//')
        || (runtime !== undefined && (typeof runtime !== 'string' || !ref.test(runtime)))
        || (role !== undefined && (typeof role !== 'string' || !ref.test(role)))
        || (model !== undefined && (!isObject(model) || Object.keys(model).length !== 2
          || typeof model.name !== 'string' || !/^[a-z0-9][a-z0-9:._/-]{1,119}$/.test(model.name)
          || typeof model.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(model.sha256)))
        || !between(cpus,1,128) || !between(memory_mb,128,524288)
        || !Array.isArray(args) || args.length > 32 || !args.every((a) => typeof a === 'string' && a.length <= 512 && !a.includes('\0'))
        || !isObject(env) || Object.entries(env).some(([k,v]) => !envName.test(k) || typeof v !== 'string' || v.length > 512 || v.includes('\0'))) return null;
      plans.set(id,{...plan,network});
    }
    return {plans,sequence:catalog.sequence,digest:createHash('sha256').update(envelope.catalog).digest('hex')};
  } catch { return null; }
}

function ownedName(hubKey, id) {
  const suffix = createHash('sha256').update(hubKey+'\0'+id).digest('hex').slice(0,32);
  return 'conclave-work-'+suffix;
}

async function docker(args) {
  try { return (await execute('docker',args,{timeout:40_000,maxBuffer:256*1024})).stdout.trim(); }
  catch { throw new Error('The local container runtime did not confirm the operation.'); }
}

export function localContainerRuntime({
  home, catalogFile=process.env.CONCLAVE_CONTAINER_CATALOG,
  cacheVolume=process.env.CONCLAVE_CONTAINER_MODEL_CACHE,
  devices=process.env.CONCLAVE_CONTAINER_DEVICES,
  hubs=process.env.CONCLAVE_CONTAINER_HUBS,
  networks=process.env.CONCLAVE_CONTAINER_NETWORKS,
  trust=loadTrust, run=docker, now=Date.now,
}={}) {
  const configured=typeof home==='string' && typeof catalogFile==='string' && catalogFile.length>0;
  const stops=home ? join(home,'orders','container-stops.json') : null;
  const sequenceFile=home ? join(home,'orders','container-catalog.json') : null;
  const allow = (raw) => new Set(typeof raw === 'string' ? raw.split(/[\s,]+/).filter(Boolean) : []);
  const allowedHubs=allow(hubs), allowedDevices=allow(devices), allowedNetworks=allow(networks);
  let pending=Promise.resolve();
  const serialize=(fn)=>{const next=pending.then(fn); pending=next.catch(()=>{}); return next;};
  const modelCache=typeof cacheVolume==='string' && ref.test(cacheVolume) ? cacheVolume : null;
  const done=(status)=>({state:'done',result:{status}});
  const refused=()=>({state:'failed',result:{status:'refused'}});
  function catalog() {
    if (!configured) return null;
    try {
      const candidate=readContainerCatalog(JSON.parse(readFileSync(catalogFile,'utf8')),trust(),now());
      if (!candidate) return null;
      const last=readJson(sequenceFile,null);
      if (last && (last.sequence>candidate.sequence || (last.sequence===candidate.sequence && last.digest!==candidate.digest))) return null;
      if (!last || last.sequence!==candidate.sequence) {
        mkdirSync(join(home,'orders'),{recursive:true});
        atomicWrite(sequenceFile,JSON.stringify({sequence:candidate.sequence,digest:candidate.digest}));
      }
      return candidate.plans;
    }
    catch { return null; }
  }
  async function running(filter) {
    const output = await run(['container','ls','--all','--filter','label='+containerNamespace,...filter,'--format',
      '{{.Names}} {{.Label "'+expiresLabel+'"}} {{.Label "'+signedDigest+'"}}']);
    return output.split('\n').filter(Boolean).map(line=>line.split(' ')).filter(([name])=>/^conclave-work-[a-f0-9]{32}$/.test(name));
  }
  async function volumeNamed(name) {
    const output=await run(['volume','ls','--filter','name=^'+name+'$','--filter','label='+containerNamespace,'--format','{{.Name}}']);
    return output.split('\n').includes(name);
  }
  async function clean(name, exists) {
    if (exists) await run(['container','rm','--force',name]);
    if (await volumeNamed(name)) await run(['volume','rm',name]);
  }
  async function work(hubKey,payload,hubId) {
    if (!configured || !allowedHubs.has(hubId)) return refused();
    const name=ownedName(hubKey,payload.work_id);
    const closed=readJson(stops,{}) ?? {};
    const current=await running(['--filter','name=^/'+name+'$']);
    if (payload.operation==='stop') {
      mkdirSync(join(home,'orders'),{recursive:true});
      closed[name]=now()+maxRun;
      atomicWrite(stops,JSON.stringify(Object.fromEntries(Object.entries(closed).filter(([,at])=>at>now()))));
      try { await clean(name,current.some(([n])=>n===name)); }
      catch { return {state:'failed',result:{status:'dirty'}}; }
      const remaining=await running(['--filter','name=^/'+name+'$']);
      const leftovers=await volumeNamed(name);
      return remaining.length || leftovers ? {state:'failed',result:{status:'dirty'}} : done('cleaned');
    }
    const plans=catalog(), plan=plans?.get(payload.plan), expires=Number(payload.deadline), at=now();
    if (closed[name]>at || !plan || !allowedDevices.has(payload.device) || expires<=at || expires>at+maxRun || (payload.cache==='yes' && !modelCache)) return refused();
    if (plan.network !== 'none') {
      if (!allowedNetworks.has(plan.network)) return refused();
      if (await run(['network','inspect','--format','{{.Internal}}',plan.network]) !== 'true') return refused();
    }
    const digest=createHash('sha256').update(JSON.stringify([plan,payload.device,payload.deadline,payload.cache])).digest('hex');
    const existing=current.find(([n])=>n===name);
    if (existing) return existing[2]===digest ? done('started') : refused();
    try { await run(['image','inspect',plan.image]); }
    catch { await run(['pull',plan.image]); }
    if (now() >= expires) return refused();
    if(payload.cache==='yes') await run(['volume','inspect',modelCache]);
    await run(['volume','create','--label',containerNamespace,'--label',expiresLabel+'='+expires,name]);
    try {
      const mounts=['--mount','type=volume,source='+name+',target=/work'];
      if(payload.cache==='yes') mounts.push('--mount','type=volume,source='+modelCache+',target=/models,readonly');
      await run(['run','--detach','--name',name,'--label',containerNamespace,'--label',expiresLabel+'='+expires,'--label',signedDigest+'='+digest,
        '--network',plan.network,'--user',plan.user,'--pull','never','--gpus','device='+payload.device,'--cpus',String(plan.cpus),'--memory',plan.memory_mb+'m','--pids-limit','256',
        '--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=256m',
        ...mounts,...Object.entries(plan.env).flatMap(([k,v])=>['--env',k+'='+v]),'--init','--entrypoint','/usr/bin/timeout',plan.image,'--kill-after=15s',String(Math.max(1,Math.ceil((expires-now())/1000))),plan.command,...plan.args]);
      return done('started');
    } catch {
      const found=await running(['--filter','name=^/'+name+'$']);
      await clean(name,found.some(([n])=>n===name));
      return refused();
    }
  }
  async function sweep() {
    if (!configured) return;
    const at=now();
    for(const [name,expires] of await running([])) if(Number(expires)<=at) await clean(name,true);
    const volumes=await run(['volume','ls','--filter','label='+containerNamespace,'--format','{{.Name}} {{.Label "'+expiresLabel+'"}}']);
    for(const line of volumes.split('\n')){
      const [name,expires]=line.split(' ');
      if(/^conclave-work-[a-f0-9]{32}$/.test(name) && Number(expires)<=at) await clean(name,false);
    }
  }
  return {work:(hubKey,payload,hubId=hubKey)=>serialize(()=>work(hubKey,payload,hubId)),sweep:()=>serialize(sweep),configured};
}
