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
const count = name => types.set(name, (types.get(name)||0)+1);
const cutAt = 16 * 1024;
async function request(name, body) {
  count(name);
  if (!online || broken === name) { broken = null; throw new TypeError('simulated network error'); }
  const id = ++n;
  const result = await new Promise(resolve => {
    pending.set(id,resolve);
    send({rpc:name,args:JSON.parse(body),id});
  });
  const text = JSON.stringify(result.value);
  const interrupted = name === 'family_state' && result.status === 200 && Buffer.byteLength(text) > cutAt;
  if (interrupted) count('interrupted');
  return {status: result.status, body: text, interrupted};
}
globalThis.fetch = async (url, opts) => {
  const {status, body, interrupted} = await request(new URL(url).pathname.split('/').at(-1), opts.body);
  if (!interrupted) return new Response(body, {status});
  // The HTTP status and initial bytes arrived, but consuming the 200 body fails.
  const bytes = new TextEncoder().encode(body);
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes.slice(0, cutAt)); },
    pull(controller) { controller.error(new TypeError('simulated interrupted response')); }
  }), {status, headers: {'Content-Length': String(bytes.length)}});
};
if (env.android) {
  globalThis.location = window.location = new URL('https://appassets.androidplatform.net/assets/index.html');
  window.prompt = (channel, payload) => {
    if (channel === 'kopeyka:wallet-cancel:v1') return 'accepted';
    if (channel !== 'kopeyka:wallet-http:v1') throw new Error('unexpected bridge channel');
    const {id, method, path, body} = JSON.parse(payload);
    if (method !== 'POST' || !path.startsWith('rpc/family_')) throw new Error('unexpected bridge request');
    const name = path.slice(4);
    count('native:'+name);
    const reply = detail => window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {detail:{id,...detail}}));
    request(name, body).then(result => {
      if (result.interrupted) reply({error:true, readingBody:true});
      else reply({status:result.status, body:result.body});
    }, () => reply({error:true}));
    return 'accepted';
  };
}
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

test('two isolated family accounts: add, edit, delete, reconnect, resume and safe network retry', {timeout:60000}, async t=>{
  const root=await mkdtemp(join(tmpdir(), 'kopeyka-family-'));
  const db=new PGlite(); const workers = new Map();
  t.after(async()=>{for(const w of workers.values()) await w.terminate(); await db.close(); await rm(root,{recursive:true,force:true});});
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key,is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for(const name of ['account-schema.sql','account-wallet-parts.sql','family-schema.sql','family-profile.sql','family-realtime.sql','family-parts.sql','wallet-read-slices.sql','wallet-write-slices.sql']) await db.exec(await readFile(src(name),'utf8'));
  for(const name of ['family-sync.js','family-realtime.js','sync-ledger.js','finance.js','wallet-transport.js','wallet-upload.js']) await copyFile(src(name),root+'/'+name);
  await Promise.all(Object.entries({
    'worker.mjs':workerCode,'account-scope.js':stubScope,'account-auth.js':stubAuth,
    'package.json':'{"type":"module"}','account-sync.js':"export const getAccountName=()=> 'Тест';",
    'account-config.js':"export const SUPABASE_URL='https://test.invalid',SUPABASE_KEY='test';"
  }).map(([name,value])=>writeFile(root+'/'+name,value)));
  const marker = new Map(); let job = Promise.resolve(), suppress = false;
  function account(uid, android = false) {
    const w=new Worker(pathToFileURL(root+'/worker.mjs'), {workerData:{uid,android,code:'KP1-'+randomBytes(32).toString('base64url'),indexeddb:import.meta.resolve('fake-indexeddb/auto')}});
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
  const A=account(a, true),B=account(b);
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
  await A('syncFamilyNow'); // do not rely on the local preview having been published already
  assert.equal((await B('rows')).transactions.length,0);
  await B('online',true);
  await eventually(B,s=>s.transactions.some(x=>x.amount===83),'reconnect catches missed event');
  suppress=true;
  await A('save',[{...base,amount:110}]); await eventually(A,s=>s.transactions.some(x=>x.amount===110),'local edit');
  await A('syncFamilyNow');
  assert.equal((await B('rows')).transactions[0].amount,83);
  await B('failNext','family_head'); const reads=await B('calls','family_head');
  await B('resume');
  await eventually(B,s=>s.transactions.some(x=>x.amount===110),'resume refreshes and retries failed read');
  assert((await B('calls','family_head'))>=reads+2);

  await t.test('Android and web exchange large edits and deletions despite interrupted family_state bodies', async () => {
    for (const name of ['family_head','family_transfers','family_member_transfers','family_publish_slice']) {
      assert.ok(await A('calls','native:'+name), 'Android sync must not depend on WebView for '+name);
    }
    // Keep notices suppressed. Each explicit sync waits for that device's prior work.
    assert.ok(await B('calls','family_state'), 'the browser used ordinary reads for the small family');
    assert.equal(await B('calls','family_state_part'), 0);
    assert.equal(await A('calls','native:family_publish_part'), 0);
    const batch = prefix => Array.from({length: 80}, (_, i) => ({
      ...base, id: prefix+'-'+i, amount: i+1, note: 'Описание '+prefix+' '+i, shareFamilyNote: i%2 === 1
    }));
    const edit = rows => [
      {...rows[0], amount: 125.25, note: 'Обновлено', shareFamilyNote: true},
      {...rows[1], amount: 221.35, note: 'Скрыто после правки', shareFamilyNote: false},
      ...rows.slice(2, -1) // delete the last row
    ];
    function check(state, phone, web) {
      const sorted = rows => rows.sort((a,b) => a.id.localeCompare(b.id));
      const expected = (ownerId, entries) => entries.map(({id,amount,category,note,shareFamilyNote}) => ({
        id,ownerId,amount,category,note:shareFamilyNote ? note : '',hidden:!shareFamilyNote
      }));
      const actual = state.transactions.map(({id,ownerId,amount,category,note,hidden}) => ({id,ownerId,amount,category,note,hidden}));
      assert.deepEqual(sorted(actual),sorted([...expected(a,phone), ...expected(b,web)]));
    }
    async function sendAndRead(sender, rows, reader) {
      await sender('save',rows);
      await sender('syncFamilyNow');
      return reader('syncFamilyNow');
    }

    const phone = batch('android'), web = batch('web');
    const sent = await A('calls','native:family_publish_slice');
    check(await sendAndRead(A, phone, B), phone, []);
    assert.ok(await A('calls','native:family_publish_slice') >= sent+2, 'Android staged multiple encrypted slices on the native bridge');
    assert.equal(await A('calls','native:family_publish_part'),0);
    assert.equal(await B('calls','family_publish_slice'),0);
    assert.ok(await B('calls','interrupted') > 0, 'the browser lost a 200 response after 16 KiB');
    assert.ok(await B('calls','family_state_part') >= 2, 'the browser recovered via membership-scoped parts');
    const nativeReads = await A('calls','native:family_state_slice');
    check(await sendAndRead(B, web, A), phone, web);
    assert.ok(await B('calls','family_publish_part') >= 2, 'the browser also published its large changes in parts');
    assert.ok(await A('calls','native:family_state_slice') >= nativeReads+2, 'Android read multiple native slices');
    assert.equal(await A('calls','native:family_state_part'),0);
    assert.equal(await B('calls','family_state_slice'),0);
    const editedPhone = edit(phone), editedWeb = edit(web);
    check(await sendAndRead(A, editedPhone, B), editedPhone, web);
    check(await sendAndRead(B, editedWeb, A), editedPhone, editedWeb);
    assert.equal(await A('calls','interrupted'), 0, 'Android never needed a full large response');
    assert.equal((await db.query('select count(*)::int as n from kopeyka_family.incoming')).rows[0].n, 0);
  });
});
