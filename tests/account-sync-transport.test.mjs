import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
globalThis.location = new URL('https://example.invalid');
globalThis.window = new EventTarget();
const { sessionErrorMessage } = await import('../account-auth.js');

const source = readFileSync(new URL('../account-sync.js', import.meta.url), 'utf8');
const apiSrc = source.slice(source.indexOf('async function api('), source.indexOf('function lookup('));
const errorSrc = source.slice(source.indexOf('class SyncError'), source.indexOf('function auth('));
const reply = (status = 200, text = async () => '[]') => ({
  status, ok: status >= 200 && status < 300, headers: new Headers(), text
});
function mock(sequence, { auth, online = true, abortRead = false } = {}) {
  const calls = [], authCalls = [];
  const job = { uid: 'synthetic', controller: new AbortController() };
  const makeApi = runInNewContext(errorSrc+apiSrc+'api', {
    AbortController, TypeError, sessionErrorMessage, navigator: { onLine: online },
    MAX_CIPHERTEXT: 4194304, PART_SIZE: 8192, SUPABASE_KEY: 'synthetic', baseUrl: () => 'https://example.invalid',
    guard: j => { if (j.controller.signal.aborted) throw new Error('scope changed'); },
    ensureAccountSession: async force => { authCalls.push(force); return auth ? auth(force) : { uid: job.uid, accessToken: 'synthetic' }; },
    setTimeout: (callback, ms) => ms === 350 ? setTimeout(callback, 0) : abortRead ? setTimeout(callback, 0) : 0,
    clearTimeout,
    walletFetch: async (_url, init) => { calls.push(init.method); assert.ok(sequence.length,'Unexpected extra request'); return sequence.shift()(init, job); }
  });
  return { job, calls, authCalls, read: () => makeApi(job, 'account_wallets'), write: () => makeApi(job, 'rpc/write_account_wallet', {}) };
}
test('Interrupted 200 body safely retries a read once',async () => {
  const m = mock([() => reply(200,async()=>{ throw new TypeError('body interrupted'); }), () => reply()]);
  assert.equal(JSON.stringify(await m.read()),'[]');
  assert.deepEqual(m.calls,['GET','GET']);
});
test('Repeated broken body gives a download-specific error without exposing details',async () => {
  const bad = () => reply(200,async()=>{ throw new TypeError('private diagnostic'); });
  const m = mock([bad,bad]);
  await assert.rejects(m.read(), /прервалось при загрузке облачной копии/);
  assert.deepEqual(m.calls,['GET','GET']);
});
test('No reply to write is never retried during the same sync',async () => {
  const m=mock([()=>{ throw new TypeError('network dropped'); }]);
  await assert.rejects(m.write(), /Нет подтверждения записи/);
  assert.deepEqual(m.calls,['POST']);
});
test('Explicit 401 renews once independently of one safe read retry',async () => {
  const m=mock([()=>reply(401),()=>reply(503),()=>reply()]);
  await m.read();
  assert.deepEqual(m.authCalls,[false,true,false]);
  assert.deepEqual(m.calls,['GET','GET','GET']);
});
test('Broken JSON is not retried as a transport failure',async () => {
  const m=mock([()=>reply(200,async()=>'{')]);
  await assert.rejects(m.read(), /неизвестный формат/);
  assert.deepEqual(m.calls,['GET']);
});
test('Account change during a failed request prevents retry',async () => {
  const m=mock([(_init, job)=>{ job.controller.abort(); throw new TypeError('interrupted'); }]);
  await assert.rejects(m.read(), /scope changed/);
  assert.deepEqual(m.calls,['GET']);
});
test('Expired or inaccessible session does not get reported as a wallet download',async () => {
  const m=mock([],{auth:()=>{throw new Error('private details');}});
  await assert.rejects(m.read(), /Не удалось обновить вход/);
  assert.deepEqual(m.calls,[]);
});
test('Timed-out download obtains a fresh signal for the retry',async () => {
  let first;
  const m=mock([
    init=>{ first=init.signal; return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(new DOMException('timeout','AbortError')))); },
    init=>{ assert.notEqual(init.signal,first); assert.equal(init.signal.aborted,false); return reply(); }
  ],{abortRead:true});
  await m.read();
  assert.deepEqual(m.calls,['GET','GET']);
});

test('A stalled operation releases the job and reports its last stage',async () => {
  const part=source.slice(source.indexOf('function execute('),source.indexOf('export function syncAccountNow('));
  const statuses=[];
  const h=runInNewContext('let job=null, due=null, changeNumber=0, dirty=true;'+errorSrc+part+'\n({execute,pending:()=>job})',{
    AbortController, setTimeout:(fn)=>setTimeout(fn,1), clearTimeout,
    auth:()=>({uid:'test',code:'test'}), navigator:{onLine:true}, schedule:()=>{},
    report:(...args)=>statuses.push(args), getAccountSyncStatus:()=>statuses.at(-1),
    synchronize:(current)=>{current.stage='загрузка облачной копии'; return new Promise(()=>{});},
    guard:()=>{}
  });
  await assert.rejects(h.execute(),/не завершилась: загрузка облачной копии/);
  assert.equal(h.pending(),null);
  assert.equal(statuses.at(-1)[0],'error');
});
