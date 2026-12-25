import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { uploadEncryptedSlices, unconfirmedSlice } from '../wallet-upload.js';

const source = readFileSync(new URL('../account-sync.js', import.meta.url), 'utf8');
const use = (a,b) => source.slice(source.indexOf(a), source.indexOf(b));
const load = use('const LAST_SYNC', 'function auth(') + use('async function api(', 'async function synchronize(');
const uid = 'test-owner';
const envelope = { v: 1, alg: 'A256GCM', iv: '1234567890abcdef', ciphertext: 'A'.repeat(8192)+'B'.repeat(50) };
const page = i => ({ owner:uid, rev:17, v:1, alg:envelope.alg, iv:envelope.iv,
  total:envelope.ciphertext.length, part:envelope.ciphertext.slice(i*8192, (i+1)*8192) });
const ok = value => new Response(JSON.stringify(value));
const http = status => new Response('', {status});
const broken = () => { throw new TypeError('no response'); };

function mock(...sequence) {
  const android = sequence[0] === 'android';
  if (android) sequence.shift();
  const calls = [];
  const job = { uid, controller: new AbortController(), progress(){} };
  const ctx = {
    uploadEncryptedSlices, unconfirmedSlice,
    location: android ? {origin:'https://appassets.androidplatform.net'} : undefined,
    TextEncoder, AbortController, URLSearchParams, TypeError, crypto: webcrypto, Event,
    window: { dispatchEvent(){} }, navigator:{onLine:true}, SUPABASE_KEY: 'synthetic',
    baseUrl:()=> 'https://example.invalid', useParts:false,
    guard: j => { if (j.controller.signal.aborted) throw new Error('changed'); },
    ensureAccountSession: async () => ({ uid, accessToken: 'fictional' }),
    setTimeout: (callback,ms) => ms===350 ? setTimeout(callback,0) : 0, clearTimeout,
    walletFetch: async (url, opts, web) => {
      calls.push({path:new URL(url).pathname.split('/').pop(), body:opts.body && JSON.parse(opts.body), web});
      const answer=sequence.shift();
      return typeof answer==='function' ? answer() : answer;
    }
  };
  const {lookup,readParts,upload,revisionChanged}=runInNewContext(load+'\n({lookup,readParts,upload,revisionChanged})',ctx);
  return { calls, ctx, job, revisionChanged, read:()=>lookup(job,'account_wallets','owner,rev,data',true),
    parts:()=>readParts(job), write:()=>upload(job,17,envelope) };
}

const slice = (offset, size) => ok({...page(0), part:envelope.ciphertext.slice(offset,offset+size)});
const staged = count => Array.from({length:count},()=>ok(-1));

test('Android posts at most 1024 characters and retries the identical interrupted nonfinal slice once',async()=>{
  const m=mock('android',...staged(7),broken,ok(-1),ok(18));
  assert.equal(await m.write(),18);
  assert.equal(m.calls.length,10);
  assert.deepEqual(m.calls[7],m.calls[8]);
  const parts=m.calls.filter((_,i)=>i!==8);
  assert.equal(parts.map(c=>c.body.p_chunk).join(''), envelope.ciphertext);
  for (const [index,c] of parts.entries()) {
    assert.equal(c.path,'write_account_wallet_slice');
    assert.equal(c.web,false);
    assert.equal(c.body.p_index,index);
    assert.equal(c.body.p_expected,17);
    assert.ok(c.body.p_chunk.length<=1024);
    assert.ok(JSON.stringify(c.body).length<1500);
    assert.equal(c.body.p_digest,createHash('sha256').update(envelope.ciphertext).digest('hex'));
  }
});
test('A lost final acknowledgement is confirmed only by the same encrypted wallet, never by replay',async()=>{
  for (const other of [false,true]) {
    const pages = Array.from({length:5}, (_,i)=>ok({...page(0),rev:18,
      part:envelope.ciphertext.slice(i*2048,(i+1)*2048),iv:other?'1111111111111111':envelope.iv}));
    const m=mock('android',...staged(8),broken,...pages);
    assert.equal(await m.write(),other?0:18);
    assert.equal(m.calls.filter(c=>c.path==='write_account_wallet_slice').length,9);
    assert.ok(m.calls.slice(9).every(c=>c.path==='read_account_wallet_slice'));
  }
});
test('No commit is claimed after a rejected slice, stale revision, or repeated interruption',async()=>{
  const denied=mock('android',http(403));
  await assert.rejects(denied.write(),/отклонил сессию/);
  assert.equal(denied.calls.length,1);
  const stale=mock('android',ok(0));
  assert.equal(await stale.write(),0);
  assert.equal(stale.calls.length,1);
  const lost=mock('android',http(504),broken);
  await assert.rejects(lost.write(),/части 1 из 9/);
  assert.equal(lost.calls.length,2);
  const pages=Array.from({length:5},(_,i)=>slice(i*2048,2048));
  const last=mock('android',...staged(8),new Response('{'),...pages);
  await assert.rejects(last.write(),/части 9 из 9/);
  assert.equal(last.calls.length,14);
});
test('Android reduces interrupted first reads and resumes later failures at the same offset',async()=>{
  for (const offset of [0,2048]) {
    const sequence = offset ? [slice(0,2048),broken] : [new Response('{"part":')];
    for(let pos=offset;pos<envelope.ciphertext.length;pos+=1024) sequence.push(slice(pos,1024));
    const m=mock('android',...sequence);
    const result=await m.parts();
    assert.equal(result[0].data.ciphertext,envelope.ciphertext);
    assert.ok(m.calls.every(x=>x.path==='read_account_wallet_slice' && !x.web));
    const attempt=m.calls.findIndex(x=>x.body.p_size===1024);
    assert.equal(attempt,offset / 2048 + 1);
    assert.deepEqual(m.calls[attempt].body,{p_index:offset/1024,p_expected:offset?17:0,p_size:1024});
    assert.ok(m.calls.slice(attempt+1).every(x=>x.body.p_size===1024&&x.body.p_expected===17));
  }
});
test('Android slices keep the revision pinned and back off only for interrupted reads',async()=>{
  const mixed=mock('android',slice(0,2048),http(504),ok({owner:uid,rev:18}));
  assert.equal(await mixed.parts(),mixed.revisionChanged);
  assert.deepEqual(mixed.calls.map(x=>x.body.p_index),[0,1,2]);
  const denied=mock('android',http(403));
  await assert.rejects(denied.parts(), /отклонил сессию/);
  assert.equal(denied.calls.length,1);
  const down=mock('android',broken,broken,broken);
  await assert.rejects(down.parts(),/Локальные операции сохранены/);
  assert.deepEqual(down.calls.map(x=>[x.body.p_size,x.web]),[[2048,false],[1024,false],[1024,true]]);
});
test('A legacy backend gets a fresh bounded read from zero, even on a mid-read 404',async()=>{
  const m=mock('android',slice(0,2048),http(404),ok(page(0)),ok(page(1)));
  assert.equal(await m.parts(),m.revisionChanged);
  assert.equal((await m.parts())[0].data.ciphertext,envelope.ciphertext);
  assert.deepEqual(m.calls.map(x=>x.body.p_index),[0,1,0,1]);
  assert.equal(m.calls[2].path,'read_account_wallet_part');
});

test('Incomplete Android 200 falls back to bounded pages and pins the revision', async()=>{
  const m=mock(new Response('[{'),ok(page(0)),ok(page(1)));
  const result=await m.read();
  assert.equal(result[0].data.ciphertext,envelope.ciphertext);
  assert.deepEqual(m.calls.map(i=>i.path),['account_wallets','read_account_wallet_part','read_account_wallet_part']);
  assert.deepEqual(m.calls.slice(1).map(i=>i.body),[{p_index:0,p_expected:0},{p_index:1,p_expected:17}]);
  assert.equal(m.ctx.useParts,true);
});

test('Interrupted page retries via WebView, then rejects a mixed revision',async()=>{
  const m=mock(broken,ok(page(0)),broken,ok({owner:uid,rev:18}));
  assert.equal(await m.read(),m.revisionChanged);
  assert.equal(m.calls[3].web,true);
  assert.deepEqual(m.calls[3].body,m.calls[2].body);
});

test('Mismatched owner, iv, truncated data and oversized envelopes fail closed',async()=>{
  for (const bad of [{owner:'other'},{iv:'changed'},{part:'short'},{total:4194305}]) {
    const m=mock(ok(page(0)),ok({...page(1),...bad}));
    await assert.rejects(m.parts(), /неизвестный формат/);
    assert.equal(m.calls.length,2);
  }
});

test('Missing RPC after an update falls back to the original API once',async()=>{
  const m=mock(http(404),ok([{owner:uid,rev:17,data:envelope}]));
  m.ctx.useParts=true;
  const rows=await m.parts();
  assert.equal(rows[0].rev,17);
  assert.equal(m.ctx.useParts,false);
  assert.deepEqual(m.calls.map(i=>i.path),['read_account_wallet_part','account_wallets']);
});

test('Large POST rejected for size causes a fresh read before a verified split upload',async()=>{
  const m=mock(http(413),ok(page(0)),ok(page(1)),ok(-1),ok(18));
  assert.equal(await m.write(),0);
  assert.equal(m.ctx.useParts,true);
  assert.equal(m.calls.length,1);
  await m.parts();
  assert.equal(await m.write(),18);
  const chunks=m.calls.slice(3).map(i=>i.body);
  assert.equal(chunks.map(x=>x.p_chunk).join(''),envelope.ciphertext);
  const hash=createHash('sha256').update(envelope.ciphertext).digest('hex');
  chunks.forEach((c,i)=>{
    assert.equal(c.p_index,i);
    assert.equal(c.p_total,envelope.ciphertext.length);
    assert.equal(c.p_expected,17);
    assert.equal(c.p_digest,hash);
  });
});

test('No write replay on network failure, whether before or during a paged transfer',async()=>{
  for (const parts of [false,true]) {
    const m=parts ? mock(ok(-1),broken) : mock(broken);
    m.ctx.useParts=parts;
    await assert.rejects(m.write(), /Нет подтверждения записи/);
    assert.equal(m.calls.length,parts?2:1);
    assert.equal(m.ctx.useParts,true);
  }
});

test('Consecutive gateway timeouts switch to pages, unauthorised reads do not',async()=>{
  const m=mock(http(504),http(504),ok(null));
  assert.equal((await m.read()).length,0);
  assert.deepEqual(m.calls.map(i=>i.path),['account_wallets','account_wallets','read_account_wallet_part']);
  const denied=mock(http(403));
  await assert.rejects(denied.read(),/отклонил сессию/);
  assert.equal(denied.calls.length,1);
});
