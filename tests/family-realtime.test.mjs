import test from 'node:test';
import assert from 'node:assert/strict';
import { createFamilyRealtime } from '../family-realtime.js';

test('scoped changes wake the reader; token rotation, offline and reconnect keep the scope', () => {
  const pending = new Map(), sockets = [];
  let tick = 0, wake = 0, online = true, auth = { uid: 'a', code: 'wallet-a', accessToken: 'token-1' };
  const set = fn => { pending.set(++tick, fn); return tick; };
  const clear = id => pending.delete(id);
  class Socket {
    constructor(url) { this.url = url; this.frames = []; sockets.push(this); }
    send(frame) { this.frames.push(JSON.parse(frame)); }
    close() { this.closed = true; }
    reply(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  }
  const client = createFamilyRealtime({ serviceUrl: 'https://test.example', apiKey: 'public',
    session: () => auth, enabled: () => online, onChange: () => wake++, Socket,
    timers: { setTimeout: set, setInterval: set, clearTimeout: clear, clearInterval: clear } });
  client.start();
  const ws = sockets[0]; ws.onopen();
  const join = ws.frames[0];
  assert.equal(new URL(ws.url).protocol, 'wss:');
  assert.equal(join.payload.config.postgres_changes[0].filter, 'owner=eq.a');
  const notice = (owner, table = 'account_family_notices') => ({ topic: join.topic, event: 'postgres_changes',
    payload: { data: { schema: 'public', type: 'UPDATE', table, record: { owner } } } });
  ws.reply(notice('a')); assert.equal(wake, 0);
  ws.reply({ topic: join.topic, event: 'phx_reply', ref: join.ref, payload: { status: 'ok' } });
  assert.equal(wake, 1);
  ws.reply(notice('b')); ws.reply(notice('a', 'account_wallets')); assert.equal(wake, 1);
  ws.reply(notice('a')); assert.equal(wake, 2);
  auth = { ...auth, accessToken: 'token-2' }; client.start();
  assert.equal(ws.frames.at(-1).event, 'access_token');
  ws.onclose(); assert.equal(ws.closed, true); assert.equal(pending.size, 1);
  client.start(); assert.equal(sockets.length, 1); // Do not bypass backoff.
  const [id, fn] = [...pending.entries()][0]; pending.delete(id); fn();
  assert.equal(sockets.length, 2);
  auth = { uid: 'b', code: 'wallet-b', accessToken: 'token-3' }; client.start();
  assert.equal(sockets[1].closed, true);
  sockets[2].onopen(); assert.equal(sockets[2].frames[0].payload.config.postgres_changes[0].filter, 'owner=eq.b');
  online = false; client.start(); assert.equal(sockets[2].closed, true);
});
