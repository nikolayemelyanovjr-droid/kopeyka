import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

// Real client modules, cryptography and family SQL. Test-only adapters provide
// account identity, isolated browser storage and Supabase's REST/socket transport.
const src = file => new URL('../' + file, import.meta.url);
const workerCode = `
import { parentPort, workerData as env } from 'node:worker_threads';
const send = msg => parentPort.postMessage(msg);
await import(env.indexeddb);
globalThis.window = new EventTarget();
globalThis.document = new EventTarget();
document.hidden = false;
let online = true, broken = null;
Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } } });
const types = new Map(), pending = new Map();
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, delay) => delay === 20000 ? null : interval(fn, delay);
let socket, topic, n = 0;
globalThis.WebSocket = class {
  constructor() { socket=this; queueMicrotask(() => this.onopen?.()); }
  send(data) {
    const frame = JSON.parse(data);
    if (frame.event === 'phx_join') topic = frame.topic;
    if (frame.event === 'phx_join' || frame.event === 'heartbeat')
      queueMicrotask(() => this.onmessage?.({data:JSON.stringify({topic:frame.topic,event:'phx_reply',ref:frame.ref,payload:{status:'ok'}})}));
  }
  close() { if (socket === this) socket=null; }
};
globalThis.fetch = async (url, opts) => {
  const name = new URL(url).pathname.split('/').at(-1);
  types.set(name,(types.get(name)||0)+1);
  if (!online || broken === name) { broken = null; throw new TypeError('simulated network error'); }
  const id = ++n;
  const result = await new Promise(resolve => {
    pending.set(id,resolve);
    send({rpc:name,args:JSON.parse(opts.body),id});
  });
  return new Response(JSON.stringify(result.value), {status:result.status});
};
const lib=await import('./family-sync.js');
const finance=await import('./finance.js');
lib.initFamilySync();
parentPort.on('message',async msg=>{
  if (msg.result) { pending.get(msg.id)?.(msg.result); pending.delete(msg.id); return; }
  if (msg.notice) {
    socket?.onmessage?.({data:JSON.stringify({topic,event:'postgres_changes',payload:{data:
      {schema:'public',table:'account_family_notices',type:'UPDATE',record:{owner:msg.notice}}}})});
    return;
  }
  try {
    let value;
    if (msg.op==='rows') value=lib.getFamilyState();
    else if (msg.op==='save') finance.saveTransactions(msg.args[0]);
    else if (msg.op==='failNext') broken=msg.args[0];
    else if (msg.op==='calls') value=types.get(msg.args[0])||0;
    else if (msg.op==='online') { online=msg.args[0]; window.dispatchEvent(new Event(online?'online':'offline')); }
    else if (msg.op==='resume') window.dispatchEvent(new Event('kopeyka:android-resume'));
    else value=await lib[msg.op](...msg.args);
    send({reply:msg.call,value});
  } catch(e) { send({reply:msg.call,error:e.message}); }
});
send({ready:true});
`;
const stubScope = `
import { workerData as env } from 'node:worker_threads';
export const activeAccountId = env.uid, accountSelectionKey = 'selected';
export const isCurrentWalletScope = () => true;
export const logicalStorageKey = key => key;
const map = new Map();
export const walletStorage = {
 keys(){return [...map.keys()];}, get length(){return map.size;}, key(i){return [...map.keys()][i]??null;},
 getItem(k){return map.get(String(k))??null;}, setItem(k,v){map.set(String(k),String(v));}, removeItem(k){map.delete(String(k));}
};
`;
const stubAuth = `
import { workerData as env } from 'node:worker_threads';
const state = { uid:env.uid, code:env.code, accessToken:'test-token' };
export const getAccountAuth=()=>state;
export const ensureAccountSession=async()=>state;
`;
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function eventually(client, match, label) {
  const end=Date.now()+3200;
  let last;
  do {
    last=await client('rows');
    if(match(last)) return last;
    await pause(25);
  } while (Date.now()<end);
  assert.fail(label+': '+JSON.stringify(last));
}

test('two isolated family accounts: add, edit, delete, reconnect, resume and safe network retry', {timeout:30000}, async t=>{
  const root=await mkdtemp(join(tmpdir(), 'kopeyka-family-'));
  const db=new PGlite(); const workers = new Map();
  t.after(async()=>{for(const w of workers.values()) await w.terminate(); await db.close(); await rm(root,{recursive:true,force:true});});
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key,is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for(const name of ['family-schema.sql','family-profile.sql','family-realtime.sql']) await db.exec(await readFile(src(name),'utf8'));
  for(const name of ['family-sync.js','family-realtime.js','sync-ledger.js','finance.js']) await copyFile(src(name),root+'/'+name);
  await Promise.all(Object.entries({
    'worker.mjs':workerCode,'account-scope.js':stubScope,'account-auth.js':stubAuth,
    'package.json':'{"type":"module"}','account-sync.js':"export const getAccountName=()=> 'Тест';",
    'account-config.js':"export const SUPABASE_URL='https://test.invalid',SUPABASE_KEY='test';"
  }).map(([name,value])=>writeFile(root+'/'+name,value)));
  const marker = new Map(); let job = Promise.resolve(), suppress = false;
  function account(uid) {
    const w=new Worker(pathToFileURL(root+'/worker.mjs'), {workerData:{uid,code:'KP1-'+randomBytes(32).toString('base64url'),indexeddb:import.meta.resolve('fake-indexeddb/auto')}});
    workers.set(uid,w);
    let seq=0, ready; const started=new Promise(resolve=>{ready=resolve;}); const waiting=new Map();
    w.on('message',msg=>{
      if(msg.ready){ready();return;}
      if(msg.reply){const p=waiting.get(msg.reply);waiting.delete(msg.reply);msg.error?p.reject(new Error(msg.error)):p.resolve(msg.value);return;}
      if(!msg.rpc)return;
      job=job.then(async()=>{
        try {
          assert.match(msg.rpc,/^family_[a-z_]+$/);
          const entries=Object.entries(msg.args); entries.forEach(([key])=>assert.match(key,/^p_[a-z_]+$/));
          const value=await db.transaction(async tx=>{
            await tx.exec("set local role authenticated; set local request.jwt.claim.sub='"+uid+"'");
            const args=entries.map(([key],i)=>key+' => $'+(i+1)).join(',');
            const result=await tx.query('select public.'+msg.rpc+'('+args+') as data',entries.map(([,v])=>v));
            return result.rows[0].data;
          });
          w.postMessage({id:msg.id,result:{status:200,value}});
          for(const row of (await db.query('select owner,xmin::text as version from account_family_notices')).rows) {
            if(marker.get(row.owner)===row.version)continue;
            marker.set(row.owner,row.version);
            if(!suppress) workers.get(row.owner)?.postMessage({notice:row.owner});
          }
        } catch(e){console.error(msg.rpc,e.message);w.postMessage({id:msg.id,result:{status:403,value:{message:e.message}}});}
      });
    });
    return async (op,...args)=>{await started;return new Promise((resolve,reject)=>{const call=++seq;waiting.set(call,{resolve,reject});w.postMessage({op,args,call});});};
  }
  const a=randomUUID(),b=randomUUID();
  await db.query('insert into auth.users(id) values ($1),($2)',[a,b]);
  const A=account(a),B=account(b);
  await A('createFamily','Тестовая семья');
  await eventually(A,s=>s.group?.name==='Тестовая семья','created family');
  const invite=await A('createFamilyInvite');
  await B('joinFamily',invite.code);
  await eventually(A,s=>s.members.length===2,'second member is visible automatically');
  const base={id:'test-operation',type:'expense',amount:83,category:'groceries',date:'2026-12-08',time:'10:00',note:'private test note'};
  await A('save',[base]);
  const added=await eventually(B,s=>s.transactions.some(x=>x.id===base.id && x.amount===83),'addition');
  assert.equal(added.transactions.find(x=>x.id===base.id).note,'');
  await A('save',[{...base,amount:92}]);
  await eventually(B,s=>s.transactions.some(x=>x.id===base.id && x.amount===92),'edit');
  await A('save',[]);
  await eventually(B,s=>s.transactions.length===0,'deletion');
  await B('online',false);
  await A('save',[base]); await eventually(A,s=>s.transactions.length===1,'local addition');
  assert.equal((await B('rows')).transactions.length,0);
  await B('online',true);
  await eventually(B,s=>s.transactions.some(x=>x.amount===83),'reconnect catches missed event');
  suppress=true;
  await A('save',[{...base,amount:110}]); await eventually(A,s=>s.transactions.some(x=>x.amount===110),'local edit');
  assert.equal((await B('rows')).transactions[0].amount,83);
  await B('failNext','family_head'); const reads=await B('calls','family_head');
  await B('resume');
  await eventually(B,s=>s.transactions.some(x=>x.amount===110),'resume refreshes and retries failed read');
  assert((await B('calls','family_head'))>=reads+2);
});
