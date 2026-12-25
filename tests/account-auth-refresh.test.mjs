import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import 'fake-indexeddb/auto';

const state = 'kopeyka.account.auth.v1';
const uid = 'test-owner', email = 'private@example.invalid';
const base = 'https://example.invalid';
const refresh = '/auth/v1/token?grant_type=refresh_token';
const wallet = '/rest/v1/account_wallets', write = '/rest/v1/rpc/write_account_wallet';

// Each test gets a fresh module graph (including the real refresh lock and wallet sync).
async function client(t, fault) {
  const root = await mkdtemp(join(tmpdir(), 'kopeyka-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of ['account-auth', 'account-sync', 'account-scope', 'wallet-transport', 'wallet-upload', 'sync-ledger', 'finance', 'usage']) {
    await copyFile(new URL('../' + file + '.js', import.meta.url), join(root, file + '.js'));
  }
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'account-config.js'), `export const SUPABASE_KEY='private-key', SUPABASE_URL='${base}';`);
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  globalThis.location = new URL(base);
  globalThis.WebSocket = undefined;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
  const original = JSON.stringify({ v: 1, uid, email, sessionId: crypto.randomUUID(),
    code: 'KP1-' + Buffer.alloc(32, 42).toString('base64url'), expiresAt: Date.now() - 1000,
    accessToken: 'private-old', refreshToken: 'private-refresh' });
  const store = new Map([[state, original], ['kopeyka.account.selection.v1', JSON.stringify({ uid, epoch: 'test' })]]);
  globalThis.localStorage = {
    get length() { return store.size; },
    key: i => [...store.keys()][i] ?? null,
    getItem: key => store.get(key) ?? null,
    removeItem: key => store.delete(key),
    setItem(key, value) {
      if (key === state && fault === 'quota') throw new DOMException('private-storage', 'QuotaExceededError');
      store.set(key, String(value));
    }
  };
  if (fault === 'timeout') {
    const timer = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 20000 ? 5 : ms, ...args));
  }
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const { pathname, search } = new URL(url);
    calls.push(pathname === '/auth/v1/token' ? pathname + search : pathname);
    if (pathname === wallet || pathname === write) {
      if (options.headers.Authorization !== 'Bearer private-new') return new Response(null, { status: 401 });
      return Response.json(pathname === wallet ? [] : 1);
    }
    if (url !== base + refresh || options.method !== 'POST' ||
        JSON.parse(options.body).refresh_token !== 'private-refresh') throw new Error('Unexpected request');
    if (fault === 'revoked') return Response.json({ error_code: 'refresh_token_not_found', message: 'private-server' }, { status: 400 });
    if (fault === 'invalid') return new Response('{"access_token":"private-truncated');
    if (fault === 'interrupted' || fault === 'timeout') {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"access_token":"private-partial'));
          if (fault === 'interrupted') controller.error(new TypeError('private-transport'));
          else options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
        }
      }));
    }
    return Response.json({ user: { id: fault === 'mismatch' ? 'other' : uid, email },
      access_token: 'private-new', refresh_token: 'private-next', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + (fault === 'clock' ? -60 : 3600) });
  };
  const auth = await import(pathToFileURL(join(root, 'account-auth.js')));
  const sync = await import(pathToFileURL(join(root, 'account-sync.js')));
  return { auth, sync, calls, original, recover() { fault = null; } };
}

for (const [fault, expected] of Object.entries({
  interrupted: /прервалась/i, timeout: /Время ожидания/i, invalid: /неполный/i,
  clock: /дату и время/i, quota: /место/i, revoked: /отклонил/i, mismatch: /другому аккаунту/i
})) {
  test('Refresh failure preserves the session and reports a safe reason: ' + fault, { timeout: 5000 }, async t => {
    const { sync, calls, original } = await client(t, fault);
    await assert.rejects(sync.syncAccountNow(), expected);
    const { error } = sync.getAccountSyncStatus();
    assert.match(error, expected);
    assert.match(error, /Локальные операции сохранены\.$/);
    assert.doesNotMatch(error, /private|refresh_token|access_token|KP1-/i);
    assert.deepEqual(calls, [refresh]);
    assert.ok(localStorage.getItem(state) === original);
  });
}

test('Interrupted 200 responses stop before the wallet, then a later sync can recover', async t => {
  const { sync, calls, original, recover } = await client(t, 'interrupted');
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(sync.syncAccountNow(), /Локальные операции сохранены/);
    assert.deepEqual(calls, Array(attempt).fill(refresh));
    assert.ok(localStorage.getItem(state) === original);
  }
  recover();
  await sync.syncAccountNow();
  assert.deepEqual(calls, [refresh, refresh, refresh, refresh, wallet, write]);
  assert.equal(sync.getAccountSyncStatus().error, '');
  assert.ok(JSON.parse(localStorage.getItem(state)).refreshToken === 'private-next');
});

test('Concurrent refresh callers share one rotation and the wallet uses the result', async t => {
  const { auth, sync, calls } = await client(t);
  const results = await Promise.all([auth.ensureAccountSession(), auth.ensureAccountSession(), sync.syncAccountNow()]);
  assert.ok(results.slice(0, 2).every(result => result.accessToken === 'private-new'));
  assert.deepEqual(calls, [refresh, wallet, write]);
});
