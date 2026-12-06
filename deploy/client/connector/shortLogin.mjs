/** Connector-local identity for one live task hold. The hub receives only its public half. */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleepSync } from './paths.mjs';

const id=/^[A-Za-z0-9_-]{1,100}$/;
const host=/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;
const user=/^[a-z_][a-z0-9_-]{0,31}$/;
const encoding='ssh-ed25519';
const certificatePrefix='ssh-ed25519-cert-v01@openssh.com ';
const integer=(n)=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
const field=(s)=>{const bytes=Buffer.from(s);return Buffer.concat([integer(bytes.length),bytes]);};
const names=['identity','identity.pub','identity-cert.pub','next-cert.pub','state.json'];
const optional=(f)=>{try{return f();}catch(e){if(e.code!=='ENOENT')throw e;return null;}};
const localRoot=(home)=>join(home,'short-logins');
const realmOf=(home,hub)=>join(localRoot(home),createHash('sha256').update(hub).digest('hex').slice(0,24));
const localFile = (path) => optional(() => lstatSync(path))?.isFile() === true;
function readMetadata(path, maximum) {
  if (!localFile(path)) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maximum) throw Error('Unsafe short-login metadata.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}
function record(dir) {
  const value = readMetadata(join(dir, 'state.json'), 2048);
  try { return value === null ? null : JSON.parse(value); } catch { return null; }
}
function directory(path) {
  try {mkdirSync(path,{mode:0o700});} catch(e){if(e.code!=='EEXIST')throw e;}
  const st=lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) throw Error('Unsafe short-login directory.');
  return path;
}
function replace(path,body) {
  const tmp=path+'.'+randomBytes(6).toString('hex');
  writeFileSync(tmp,body,{mode:0o600,flag:'wx'});
  try{renameSync(tmp,path);}finally{optional(()=>unlinkSync(tmp));}
}
function identity(dir) {
  const p=join(dir,'identity.pub');
  const publicLine = readMetadata(p, 150)?.trim();
  if (localFile(join(dir,'identity')) && /^ssh-ed25519 [A-Za-z0-9/+]{68}$/.test(publicLine ?? '')) return publicLine;
  const pair=generateKeyPairSync('ed25519');
  const publicBytes=Buffer.from(pair.publicKey.export({format:'jwk'}).x,'base64url');
  const privateBytes=Buffer.from(pair.privateKey.export({format:'jwk'}).d,'base64url');
  const blob=Buffer.concat([field(encoding),field(publicBytes)]);
  const check=randomBytes(4);
  const core=Buffer.concat([check,check,field(encoding),field(publicBytes),field(Buffer.concat([privateBytes,publicBytes])),field('conclave task login')]);
  const padding=Buffer.from(Array.from({length:8-core.length%8},(_,i)=>i+1));
  const raw=Buffer.concat([Buffer.from('openssh-key-v1\0'),field('none'),field('none'),field(''),integer(1),field(blob),field(Buffer.concat([core,padding]))]);
  const body=raw.toString('base64').match(/.{1,70}/g).join('\n');
  const line=encoding+' '+blob.toString('base64');
  replace(join(dir,'identity'),'-----BEGIN OPENSSH PRIVATE KEY-----\n'+body+'\n-----END OPENSSH PRIVATE KEY-----\n');
  replace(p,line+'\n');
  return line;
}
function cleanup(dir) {
  const st=optional(()=>lstatSync(dir));
  if(!st?.isDirectory()||st.isSymbolicLink()) return;
  for(const name of names) optional(()=>unlinkSync(join(dir,name)));
  // This directory may contain files we do not own. Keep removal non-recursive.
  for (let retries = process.platform === 'win32' ? 3 : 0; ; retries--) {
    try { rmdirSync(dir); return; }
    catch (error) {
      if (error.code === 'ENOENT') return;
      if (retries && ['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error.code)) {
        sleepSync(50);
        continue;
      }
      if (error.code === 'ENOTEMPTY') return;
      throw error;
    }
  }
}
export function pruneShortLogins(home, now = Date.now()) {
  const root = localRoot(home);
  const st = optional(() => lstatSync(root));
  if (!st?.isDirectory() || st.isSymbolicLink()) return;
  for (const realm of readdirSync(root, { withFileTypes: true })) {
    if (!realm.isDirectory() || !/^[0-9a-f]{24}$/.test(realm.name)) continue;
    const base = join(root, realm.name);
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z0-9_-]+--\d+$/.test(entry.name)) continue;
      const dir = join(base, entry.name), state = record(dir);
      if ((state?.current?.until ?? 0) <= now && (state?.next?.until ?? 0) <= now) cleanup(dir);
    }
  }
}

export async function syncShortLogins(home,hub,work,issue,now=Date.now()) {
  if (!Array.isArray(work)) return;
  const valid=work.filter((job)=>Number.isSafeInteger(job.hold)&&job.hold>0&&id.test(job.agent)
    && (job.paused === true || (host.test(job.host) && user.test(job.user))));
  const realm=realmOf(home,hub);
  if(!existsSync(realm)&&!valid.length)return;
  directory(localRoot(home));directory(realm);
  const keep=new Set(valid.map((job)=>job.agent+'--'+job.hold));
  for(const item of readdirSync(realm,{withFileTypes:true}))if(item.isDirectory()&&/^[A-Za-z0-9_-]+--\d+$/.test(item.name)&&!keep.has(item.name))cleanup(join(realm,item.name));
  for(const job of valid) {
    if (job.paused === true) continue;
    try {
    const dir=directory(join(realm,job.agent+'--'+job.hold));
    const state=record(dir);
    if(state?.next?.from<=now) {
      const staged=join(dir,'next-cert.pub');
      if(existsSync(staged)) renameSync(staged,join(dir,'identity-cert.pub'));
      state.current=state.next; delete state.next;
      replace(join(dir,'state.json'),JSON.stringify(state));
    }
    if(!job.ready)continue;
    if(state?.next?.until>now)continue;
    const public_key=identity(dir);
    const result=await issue({hold:job.hold,public_key});
    if(typeof result?.certificate!=='string'||!result.certificate.startsWith(certificatePrefix)||!/^[-A-Za-z0-9@.]+ [A-Za-z0-9+/=]+$/.test(result.certificate)||
       !Number.isSafeInteger(result.valid_from)||!Number.isSafeInteger(result.valid_until)||result.valid_until<=now)continue;
    const next={from:result.valid_from,until:result.valid_until};
    const future=next.from>now;
    replace(join(dir,future?'next-cert.pub':'identity-cert.pub'),result.certificate+'\n');
    replace(join(dir,'state.json'),JSON.stringify({host:job.host,user:job.user,current:future?state?.current:next,...(future?{next}:{})}));
    } catch { /* A bad local record or a failed request does not block other holds. */ }
  }
}
export function shortLoginCommand(home,agent,hold,now=Date.now()) {
  if(!id.test(agent)||!Number.isSafeInteger(hold)||hold<1)return null;
  const root=localRoot(home), found=[];
  for(const realm of optional(()=>readdirSync(root,{withFileTypes:true}))??[]) {
    if(!realm.isDirectory()||!/^[0-9a-f]{24}$/.test(realm.name))continue;
    const dir=join(root,realm.name,agent+'--'+hold), st=optional(()=>lstatSync(dir));
    if(!st?.isDirectory()||st.isSymbolicLink())continue;
    const r=record(dir);
    if(!r||!host.test(r.host)||!user.test(r.user))continue;
    const selected=r.next?.from<=now&&r.next.until>now?'next-cert.pub':r.current?.until>now?'identity-cert.pub':null;
    if(!selected)continue;
    const paths=[join(dir,'identity'),join(dir,selected)];
    if(paths.some((p)=>/["\r\n]/.test(p) || !localFile(p))) continue;
    const quote=(p)=>process.platform==='win32'?'"'+p+'"':"'"+p.replaceAll("'","'\\''")+"'";
    found.push('ssh -F none -o IdentityAgent=none -o IdentitiesOnly=yes -o BatchMode=yes -i '+quote(paths[0])+' -o CertificateFile='+quote(paths[1])+' '+r.user+'@'+r.host);
  }
  return found.length===1?found[0]:null;
}
