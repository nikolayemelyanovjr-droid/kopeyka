import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';

const script = readFileSync(new URL('../wallet-transport.js', import.meta.url), 'utf8');
const uuid = '11111111-2222-4333-a111-111111111111';
const req = 'https://test-project.supabase.co/rest/v1/account_wallets?' +
    new URLSearchParams({select:'owner,rev,data',owner:'eq.'+uuid});
const headers = {apikey: 'fictional-key', Authorization: 'Bearer fictional-token'};
const android = 'https://appassets.androidplatform.net';
const refreshPath = '/auth/v1/token?grant_type=refresh_token';
const refresh = 'https://test-project.supabase.co' + refreshPath;
const refreshOptions = {
  method:'POST', headers:{apikey:headers.apikey}, body:JSON.stringify({refresh_token:'fictional-refresh'})
};
const rpc = 'https://test-project.supabase.co/rest/v1/rpc/';
const uploadSlices = ['write_account_wallet_slice', 'family_publish_slice'];
const writes = ['write_account_wallet', 'write_account_wallet_part', 'family_publish_part', 'family_publish', ...uploadSlices];
const familyReads = ['family_state_part', 'family_state_slice', 'family_head', 'family_transfers', 'family_member_transfers'];

function harness(origin, reply = true, acknowledgement = 'accepted') {
  const calls = [];
  const window = new EventTarget();
  window.prompt = (name, value) => {
    calls.push({name, value});
    if (name.endsWith('cancel:v1')) return 'cancelled';
    const {id} = JSON.parse(value);
    if (reply) queueMicrotask(() => window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1',
      {detail:{id, status:200, body: JSON.stringify([{owner:uuid,rev:1}])}})));
    return acknowledgement;
  };
  const fetch = async (url, opts) => { calls.push({url, opts}); return 'web'; };
  const run = runInNewContext(script.replace('export function ', 'function ')+'\nwalletFetch', {
    location:{origin}, window, fetch, crypto:webcrypto, URL, DOMException
  });
  return {run,calls,window};
}
test('Web path preserves fetch and never calls Android bridge', async () => {
  const h = harness('https://nikolayemelyanovjr-droid.github.io');
  assert.equal(await h.run(req,{headers,method:'GET'}),'web');
  assert.equal(h.calls[0].url,req);
  assert.equal(await h.run(refresh,refreshOptions),'web');
  assert.deepEqual(h.calls[1], {url:refresh, opts:refreshOptions});
});

test('Android refresh uses only the one-shot private callback, without a bearer token', async () => {
  const h = harness(android, false);
  const pending = h.run(refresh, refreshOptions, true);
  const {id} = JSON.parse(h.calls[0].value);
  assert.deepEqual(JSON.parse(h.calls[0].value), {id, path:refreshPath, method:'POST',
    key:headers.apikey, body:refreshOptions.body});
  const callback = '__kopeykaRefresh_' + id;
  assert.equal(Object.keys(h.window).includes(callback), false);
  h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {detail:{id,error:true}}));
  h.window[callback]({id:'another', error:true});
  const user = {access_token:'fictional-access', refresh_token:'fictional-rotated'};
  h.window[callback]({id, status:200, body:JSON.stringify(user)});
  assert.equal(callback in h.window, false);
  const response = await pending;
  assert.equal(response.ok,true);
  assert.equal((await response.json()).refresh_token, user.refresh_token);
  assert.equal(h.calls.length,1);
});

test('Android refresh never replays an accepted request and reports only safe failure flags', async () => {
  for (const flags of [{readingBody:true}, {timeout:true}, {timeout:true,readingBody:true}]) {
    const h = harness(android, false);
    const pending = h.run(refresh, refreshOptions);
    const {id} = JSON.parse(h.calls[0].value);
    const callback = '__kopeykaRefresh_' + id;
    h.window[callback]({id, error:true, message:'private data', ...flags});
    await assert.rejects(pending, {name:'TypeError', message:'Wallet transport failed', ...flags});
    assert.equal(callback in h.window, false);
    assert.equal(h.calls.length,1);
  }
});

test('Cancelling refresh removes its private callback and cancels just that native request', async () => {
  const h = harness(android, false);
  const controller = new AbortController();
  const pending = h.run(refresh, {...refreshOptions, signal:controller.signal});
  const {id} = JSON.parse(h.calls[0].value);
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  assert.equal(('__kopeykaRefresh_' + id) in h.window, false);
  assert.deepEqual(h.calls[1], {name:'kopeyka:wallet-cancel:v1', value:id});
  assert.equal(h.calls.length,2);
});

test('Android permits refresh fallback only when native transport explicitly did not start', async () => {
  for (const state of [null, 'not-started']) {
    const h = harness(android, false, state);
    const pending = h.run(refresh, refreshOptions);
    const {id} = JSON.parse(h.calls[0].value);
    if (state === null) {
      await assert.rejects(pending, /transport unavailable/);
      assert.equal(h.calls.length, 1);
    } else {
      assert.equal(await pending, 'web');
      assert.deepEqual(h.calls[1], {url:refresh, opts:refreshOptions});
    }
    assert.equal(('__kopeykaRefresh_' + id) in h.window, false);
  }
});

test('Only the exact Android refresh POST can use the auth channel', async () => {
  const h = harness(android, false);
  for (const [url, options] of [[refresh, {...refreshOptions, method:'GET'}],
    [refresh, {...refreshOptions, headers}], [refresh + '&extra=1', refreshOptions],
    [refresh.replace('=refresh_token','=password'), refreshOptions],
    [refresh.replace('/auth/', '/rest/v1//auth/'), refreshOptions]]) {
    await assert.rejects(h.run(url, options, true), /transport unavailable/);
  }
  assert.equal(h.calls.length, 0);
});
test('Android copies the scoped wallet response and sends one relative request', async () => {
  const h = harness('https://appassets.androidplatform.net');
  const response = await h.run(req,{headers,method:'GET'});
  assert.equal(response.status,200);
  assert.equal(JSON.parse(await response.text())[0].rev,1);
  assert.equal(h.calls.length,1);
  const x = JSON.parse(h.calls[0].value);
  assert.equal(x.path,'account_wallets?select=owner%2Crev%2Cdata&owner=eq.'+uuid);
  assert.equal(x.method,'GET');
});
test('Android cancel is tied to request id and ignores unrelated callbacks', async () => {
  const h = harness('https://appassets.androidplatform.net',false);
  const controller = new AbortController();
  const p = h.run(req,{headers,method:'GET',signal:controller.signal});
  h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1',{detail:{id:'another'}}));
  controller.abort();
  await assert.rejects(p,{name:'AbortError'});
  assert.equal(h.calls.length,2);
  assert.equal(h.calls[1].value,JSON.parse(h.calls[0].value).id);
});
test('Android submits a write exactly once', async () => {
  const h = harness('https://appassets.androidplatform.net',false);
  const controller = new AbortController();
  const p = h.run('https://test-project.supabase.co/rest/v1/rpc/write_account_wallet',{
    headers,method:'POST',body:'{"p_expected":1}',signal:controller.signal
  });
  controller.abort();
  await assert.rejects(p,{name:'AbortError'});
  assert.equal(h.calls.filter(c=>c.name.endsWith('http:v1')).length,1);
});

test('Only an explicit native refusal before start switches a write to fetch', async () => {
  for (const path of writes) {
    const h = harness(android, false, 'not-started');
    const controller = new AbortController();
    const options = {headers, method:'POST', body:'{"p_expected":1}', signal:controller.signal};
    assert.equal(await h.run(rpc + path, options), 'web');
    controller.abort();
    assert.equal(h.calls.length, 2);
    assert.equal(JSON.parse(h.calls[0].value).path, 'rpc/' + path);
    assert.equal(h.calls[1].url, rpc + path);
    assert.equal(h.calls[1].opts, options);
  }
});

test('A cancelled or ambiguous prompt cannot cause a second write', async () => {
  for (const state of [null, '', 'unknown']) {
    const h = harness(android, false, state);
    await assert.rejects(h.run(rpc + 'write_account_wallet', {
      headers, method:'POST', body:'{}'
    }), /transport unavailable/);
    assert.equal(h.calls.length, 1);
  }
});

test('An accepted native write is never replayed, even with retryRead set', async () => {
  for (const path of writes) {
    const h = harness(android, false);
    const pending = h.run(rpc + path, {headers, method:'POST', body:'{}'}, true);
    const {id} = JSON.parse(h.calls[0].value);
    h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {
      detail: {id, error:true, readingBody:true, message:'private data'}
    }));
    await assert.rejects(pending, {name:'TypeError', readingBody:true, message:'Wallet transport failed'});
    assert.equal(h.calls.length, 1);
  }
});

test('Android sends 1024-character cipher slices once and routes concurrent acknowledgements by ID', async () => {
  const h = harness(android, false);
  const bodies = uploadSlices.map((_, i) => JSON.stringify({
    p_family: i ? uuid : undefined, p_expected: 369, p_iv: 'A'.repeat(16),
    p_digest: 'b'.repeat(64), p_index: 23, p_total: 24576, p_chunk: (i ? 'C' : 'D').repeat(1024)
  }));
  const pending = uploadSlices.map((path, i) =>
    h.run(rpc + path, {headers, method:'POST', body:bodies[i]}, true));
  assert.equal(h.calls.length, 2);
  const calls = h.calls.map(call => JSON.parse(call.value));
  assert.notEqual(calls[0].id, calls[1].id);
  for (const i of [1, 0]) {
    const request = calls[i];
    assert.equal(request.path, 'rpc/' + uploadSlices[i]);
    assert.equal(request.method, 'POST');
    assert.equal(request.body, bodies[i]);
    assert.ok(Buffer.byteLength(request.body) > 1024 && Buffer.byteLength(request.body) <= 2048);
    h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {
      detail: {id:request.id, status:200, body: i ? '370' : '0'}
    }));
  }
  assert.equal(await (await pending[0]).json(), 0);
  assert.equal(await (await pending[1]).json(), 370);
  assert.equal(h.calls.length, 2);
});

test('A failed native read can retry over WebView, including read-only family RPCs', async () => {
  for (const [url, options] of [[req, {headers, method:'GET'}],
    [rpc + 'read_account_wallet_part', {headers, method:'POST', body:'{}'}],
    [rpc + 'read_account_wallet_slice', {headers, method:'POST', body:'{"p_index":0,"p_expected":0,"p_size":2048}'}],
    ...familyReads.map(name => [rpc + name, {headers, method:'POST', body:'{}'}])]) {
    const h = harness(android, false);
    const pending = h.run(url, options);
    const {id} = JSON.parse(h.calls[0].value);
    h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {
      detail: {id, error:true, readingBody:true}
    }));
    await assert.rejects(pending, {name:'TypeError', readingBody:true});
    assert.equal(h.calls.length, 1);
    assert.equal(await h.run(url, options, true), 'web');
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].url, url);
    assert.equal(h.calls[1].opts, options);
  }
});

test('Only an explicit read retry can bypass the Android bridge for a family query', async () => {
  for (const path of familyReads) {
    const h = harness(android);
    await h.run(rpc + path, {headers, method:'POST', body:'{}'}, 'true');
    assert.equal(h.calls.length, 1);
    assert.equal(JSON.parse(h.calls[0].value).path, 'rpc/' + path);
  }
});

test('A rejected action or wrong method cannot bypass the bridge as a read retry', async () => {
  for (const [method, name] of [['POST','family_transfer'], ['POST','family_join'], ['POST','family_leave'],
    ['POST','read_account_wallet_slice?other=1'], ['POST','family_state_slice/'],
    ['POST','write_account_wallet_slice?other=1'], ['POST','family_publish_slice/'],
    ['GET','write_account_wallet_slice'], ['GET','family_publish_slice'],
    ['GET','read_account_wallet_slice'], ['GET','family_state_slice'],
    ['POST','family_transfers?other=1'], ['GET','family_head'], ['GET','family_publish']]) {
    const h = harness(android, false, null);
    await assert.rejects(h.run(rpc + name, {headers, method, body:method === 'POST' ? '{}' : undefined}, true),
      /transport unavailable/);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].name, 'kopeyka:wallet-http:v1');
  }
});

test('An aborted read cannot start a fallback fetch', async () => {
  const h = harness(android);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.run(req, {headers, method:'GET', signal:controller.signal}, true), {name:'AbortError'});
  assert.equal(h.calls.length, 0);
});

for (const path of familyReads) test(path + ' and personal reads receive their own replies in reverse order', async () => {
  const h = harness(android, false);
  const options = {headers, method:'POST', body:'{}'};
  const personalPath = path === 'family_state_slice' ? 'read_account_wallet_slice' : 'read_account_wallet_part';
  const personal = h.run(rpc + personalPath, options);
  const family = h.run(rpc + path, options);
  const [a, b] = h.calls.map(call => JSON.parse(call.value));
  assert.notEqual(a.id, b.id);
  assert.equal(a.path, 'rpc/' + personalPath);
  assert.equal(b.path, 'rpc/' + path);
  for (const request of [b, a]) {
    h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {
      detail: {id:request.id, status:200, body:request.path}
    }));
  }
  assert.equal(await (await personal).text(), a.path);
  assert.equal(await (await family).text(), b.path);
  assert.equal(h.calls.length, 2);
});

test('Cancelling one write leaves the other channel running without replaying either', async () => {
  for (const pair of [['write_account_wallet_part', 'family_publish_part'], uploadSlices]) for (const cancel of [0, 1]) {
    const h = harness(android, false);
    const controllers = [new AbortController(), new AbortController()];
    const requests = pair.map((path, i) =>
      h.run(rpc + path, {headers, method:'POST', body:'{}', signal:controllers[i].signal}));
    const ids = h.calls.map(call => JSON.parse(call.value).id);
    controllers[cancel].abort();
    await assert.rejects(requests[cancel], {name:'AbortError'});
    assert.equal(h.calls[2].name, 'kopeyka:wallet-cancel:v1');
    assert.equal(h.calls[2].value, ids[cancel]);
    for (const i of [cancel, 1 - cancel]) {
      h.window.dispatchEvent(new CustomEvent('kopeyka:wallet-http-result:v1', {
        detail: {id:ids[i], status:200, body:String(i)}
      }));
    }
    assert.equal(await (await requests[1 - cancel]).text(), String(1 - cancel));
    assert.equal(h.calls.length, 3);
  }
});
