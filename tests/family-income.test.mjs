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
// account identity, isolated browser storage and Supabase's REST transport.
const src = file => new URL('../' + file, import.meta.url);
const workerCode = `
import { parentPort, workerData as env } from 'node:worker_threads';
const send = msg => parentPort.postMessage(msg);
await import(env.indexeddb);
globalThis.window = new EventTarget();
globalThis.document = new EventTarget();
globalThis.WebSocket = undefined; // Only the in-memory RPC adapter may handle requests.
// In manual tests keep background polls out of the intervals between explicit syncs.
document.hidden = env.manual;
let online = true, broken = null;
Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } } });
const types = new Map(), pending = new Map();
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, delay) => delay === 20000 ? null : interval(fn, delay);
let n = 0;
globalThis.fetch = async (url, opts) => {
  const name = new URL(url).pathname.split('/').at(-1);
  types.set(name,(types.get(name)||0)+1);
  // Keep the family view unavailable even after a fallback to paged reads.
  if (!online || broken === name || (broken === 'family_state' && name === 'family_state_part')) {
    throw new TypeError('simulated network error');
  }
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
  try {
    let value;
    if (msg.op==='rows') value=lib.getFamilyState();
    else if (msg.op==='save') finance.saveTransactions(msg.args[0]);
    else if (msg.op==='failNext') broken=msg.args[0];
    else if (msg.op==='calls') value=types.get(msg.args[0])||0;
    else if (msg.op==='online') { online=msg.args[0]; window.dispatchEvent(new Event(online?'online':'offline')); }
    else if (msg.op==='visible') { document.hidden=!msg.args[0]; document.dispatchEvent(new Event('visibilitychange')); }
    else if (msg.op==='resume') window.dispatchEvent(new Event('focus'));
    else if (msg.op==='personal') {
      const rows=lib.getPersonalTransferRows();
      value={rows,totals:finance.totals(rows),wallet:finance.getTransactions(),categories:rows.map(r=>finance.getCategoryById(r.category).name)};
    }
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
async function eventually(client, match, label, view = 'rows') {
  const end=Date.now()+3200;
  let last;
  do {
    last=await client(view);
    if(match(last)) return last;
    await pause(25);
  } while (Date.now()<end);
  assert.fail(label+': '+JSON.stringify(last));
}

async function familyPair(t, manual = false) {
  const root=await mkdtemp(join(tmpdir(), 'kopeyka-family-'));
  const db=new PGlite(); const workers = new Map();
  t.after(async()=>{for(const w of workers.values()) await w.terminate(); await db.close(); await rm(root,{recursive:true,force:true});});
  await db.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key,is_anonymous bool default false);
    create function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $fn$;
    grant usage on schema auth to authenticated;`);
  for(const name of ['family-schema.sql','family-profile.sql','family-parts.sql']) await db.exec(await readFile(src(name),'utf8'));
  for(const name of ['family-sync.js','family-realtime.js','sync-ledger.js','finance.js','wallet-transport.js','wallet-upload.js']) await copyFile(src(name),root+'/'+name);
  await Promise.all(Object.entries({
    'worker.mjs':workerCode,'account-scope.js':stubScope,'account-auth.js':stubAuth,
    'package.json':'{"type":"module"}','account-sync.js':"export const getAccountName=()=> 'Тест';",
    'account-config.js':"export const SUPABASE_URL='https://test.invalid',SUPABASE_KEY='test';"
  }).map(([name,value])=>writeFile(root+'/'+name,value)));
  let job = Promise.resolve();
  function account(uid) {
    const w=new Worker(pathToFileURL(root+'/worker.mjs'), {workerData:{uid,manual,code:'KP1-'+randomBytes(32).toString('base64url'),indexeddb:import.meta.resolve('fake-indexeddb/auto')}});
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
  await A('syncFamilyNow');
  assert.equal((await A('rows')).members.length, 2);
  const familyId = (await A('rows')).group.id;
  return { A, B, a, b, familyId, db };
}

test('two isolated family accounts: received transfer counts in personal income despite failed family view', {timeout:30000}, async t=>{
  const { A, B, b, familyId, db } = await familyPair(t);
  const transfer = { id:randomUUID(), familyId, memberId:b, amount:1234.56, date:'2026-12-11' };
  const B0=await B('personal');
  await B('online',false);
  await B('failNext','family_state');
  await A('sendTransfer',transfer);
  assert.deepEqual((await B('personal')).rows,[]);
  await B('online',true);
  const incoming=await eventually(B,x=>x.rows.length===1,'recipient income arrives automatically','personal');
  assert.equal(incoming.rows[0].id,'transfer-'+transfer.id);
  assert.equal(incoming.rows[0].amount,1234.56);
  assert.equal(incoming.rows[0].type,'income');
  assert.deepEqual(incoming.categories,['Перевод от семьи']);
  assert.equal(incoming.totals.income,1234.56);
  assert.deepEqual(incoming.wallet,B0.wallet);
  assert.equal((await A('personal')).totals.expense,1234.56);
  await assert.rejects(B('syncFamilyNow')); // Unavailable family state is still a full failure.
  await A('sendTransfer',transfer); // Same receipt, even when the network retries.
  await B('failNext','family_head');
  const second = { ...transfer, id:randomUUID(), amount:4.44 };
  await A('sendTransfer',second);
  await assert.rejects(B('syncFamilyNow'));
  assert.equal((await B('personal')).rows.length,2);
  assert.equal((await B('personal')).totals.income,1239);
  await B('failNext',null);
  await B('syncFamilyNow');
  const current=await B('rows');
  assert.equal(current.transfers.filter(row=>row.id===transfer.id).length,1);
  assert.equal(current.transactions.length,0); // No duplicate ordinary income in the family ledger.
  const audit=await db.query('select count(*)::int as n from kopeyka_family.transfers');
  assert.equal(audit.rows[0].n,2);
});

test('ordinary web family sync survives a persistent transfer endpoint outage on either client', {timeout:30000}, async t=>{
  const { A, B, a, b, familyId, db } = await familyPair(t, true);
  const date = '2026-12-11', receipts = [], entries = [];
  async function transfer(sender, recipient, amount) {
    const item = { id: randomUUID(), familyId, memberId: recipient, amount, date };
    assert.equal(await sender('sendTransfer', item), item.id);
    receipts.push(item);
  }
  function checkLedger(state) {
    const byId = (l, r) => l.id.localeCompare(r.id);
    const rows = state.transactions.map(({ id, type, amount, category, ownerId }) => ({ id, type, amount, category, ownerId }));
    assert.deepEqual(rows.sort(byId), entries.map(({ id, type, amount, category }) => ({ id, type, amount, category, ownerId: a })).sort(byId));
  }
  async function checkTransfers(client, state, known) {
    const { rows } = await client('personal');
    assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
    assert.equal(new Set(state.transfers.map(r => r.id)).size, state.transfers.length);
    for (const receipt of known) {
      const personal = rows.find(row => row.id === 'transfer-' + receipt.id);
      assert.equal(personal?.amount, receipt.amount);
      assert.equal(personal.type, receipt.memberId === state.uid ? 'income' : 'expense');
      assert.equal(state.transfers.find(row => row.id === receipt.id)?.amount, receipt.amount);
    }
    if (known.length === receipts.length) {
      assert.equal(rows.length, receipts.length);
      assert.equal(state.transfers.length, receipts.length);
    }
  }
  await transfer(A, b, 23.45);
  await B('syncFamilyNow');
  for (const endpoint of ['family_member_transfers', 'family_transfers']) {
    for (const failing of [A, B]) {
      const role = failing === A ? 'sender' : 'recipient';
      await t.test(endpoint + ' unavailable on ' + role, async () => {
        const healthy = failing === A ? B : A;
        const before = await failing('syncFamilyNow');
        assert.equal(before.phase, 'ok');
        await checkTransfers(failing, before, receipts);
        const { verifiedAt } = await failing('getPersonalTransferFreshness');
        assert.ok(verifiedAt > 0 && before.lastVerifiedAt > 0);
        const known = receipts.slice();
        const calls = await failing('calls', endpoint);
        const published = await A('calls', 'family_publish');
        await failing('failNext', endpoint); // Remains unavailable through retries and subsequent syncs.
        try {
          // A real committed transfer is missing from this device's last successful read.
          await transfer(healthy, failing === A ? a : b, receipts.length + 10);
          const suffix = String(receipts.length);
          entries.push(
            { id: 'income-' + suffix, type: 'income', amount: 100 + receipts.length, category: 'salary', date, time: '10:00', note: '' },
            { id: 'expense-' + suffix, type: 'expense', amount: 50 + receipts.length, category: 'groceries', date, time: '10:30', note: '' }
          );
          await A('save', entries);
          const onA = await A('syncFamilyNow');
          const onB = await B('syncFamilyNow');
          assert.ok(await A('calls', 'family_publish') > published, 'ordinary transactions reached the database');
          for (const [client, state] of [[A, onA], [B, onB]]) {
            assert.equal(state.phase, client === failing ? 'partial' : 'ok');
            checkLedger(state);
          }
          // Retrying against the same family revision cannot make stale receipts look fresh.
          const retried = await failing('syncFamilyNow');
          assert.equal(retried.phase, 'partial');
          assert.ok(await failing('calls', endpoint) >= calls + 2);
          assert.equal(retried.lastVerifiedAt, before.lastVerifiedAt);
          if (endpoint === 'family_transfers') {
            assert.equal((await failing('getPersonalTransferFreshness')).verifiedAt, verifiedAt);
          } else {
            assert.ok((await failing('getPersonalTransferFreshness')).verifiedAt > verifiedAt);
            assert.equal((await failing('personal')).rows.length, receipts.length);
          }
          await checkTransfers(failing, retried, known);
          checkLedger(retried);
        } finally {
          await failing('failNext', null);
        }
        // The visibility wakeup must recover without a new family revision or a manual refresh.
        const failedCalls = await failing('calls', endpoint);
        await failing('visible', true);
        const recovered = await eventually(failing, state => state.phase === 'ok', 'automatic transfer recovery');
        await failing('visible', false);
        assert.ok(await failing('calls', endpoint) > failedCalls);
        for (const [client, restored] of [[failing, recovered], [healthy, await healthy('syncFamilyNow')]]) {
          assert.equal(restored.phase, 'ok');
          assert.ok(restored.lastVerifiedAt > before.lastVerifiedAt);
          assert.ok((await client('getPersonalTransferFreshness')).verifiedAt > verifiedAt);
          checkLedger(restored);
          await checkTransfers(client, restored, receipts);
        }
        const audit = await db.query('select count(*)::int as n from kopeyka_family.transfers');
        assert.equal(audit.rows[0].n, receipts.length);
      });
    }
  }
});
