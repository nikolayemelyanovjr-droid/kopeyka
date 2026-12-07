import { ensureAccountSession, getAccountAuth } from './account-auth.js';
import { SUPABASE_KEY, SUPABASE_URL } from './account-config.js';
import { accountSelectionKey, activeAccountId, isCurrentWalletScope, logicalStorageKey, walletStorage } from './account-scope.js';

const SIDE = 256;
const MAX_JPEG = 80 * 1024;
const MAX_CIPHER = 155648;
const DATA_PREFIX = 'data:image/jpeg;base64,';
const SIGNAL = 'kopeyka.avatar.signal.v1';
const prepared = new WeakMap();
const utf8 = new TextEncoder();
const validRevision = rev => Number.isSafeInteger(rev) && rev >= 0;
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
const hexId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const emit = event => window.dispatchEvent(new Event('kopeyka:account-avatar-' + event));
const invalid = () => new Error('Не удалось прочитать защищённое фото. Сохранённые данные оставлены на месте.');
const noAccount = () => new Error('Аккаунт изменился. Откройте настройки профиля ещё раз.');
const badImage = () => new Error('Выберите изображение JPEG, PNG или WebP.');

function account() {
  if (!activeAccountId || !isCurrentWalletScope()) return null;
  const a = getAccountAuth();
  return a?.uid === activeAccountId && a.code ? a : null;
}
function guard(ctx) {
  const a = account();
  if (!a || a.uid !== ctx.uid || a.code !== ctx.code) throw noAccount();
  return a;
}
function base64(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 24576) raw += String.fromCharCode(...bytes.subarray(i, i + 24576));
  return btoa(raw);
}
function url64(bytes) { return base64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''); }
function unpack(s, max) {
  if (typeof s !== 'string' || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) throw invalid();
  const bytes = Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (url64(bytes) !== s) throw invalid();
  return bytes;
}
function checkedJpeg(s) {
  if (typeof s !== 'string' || !s.length || s.length > Math.ceil(MAX_JPEG / 3) * 4) throw invalid();
  const raw = atob(s);
  if (raw.length > MAX_JPEG || btoa(raw) !== s || !raw.startsWith('\xff\xd8') || !raw.endsWith('\xff\xd9')) throw invalid();
  const byte = i => raw.charCodeAt(i);
  const u16 = i => byte(i) * 256 + byte(i + 1);
  // Only serve a thumbnail with the expected JPEG frame dimensions to the image element.
  for (let i = 2; i + 8 < raw.length && byte(i) === 255;) {
    const kind = byte(i + 1);
    if ([0xc0, 0xc1, 0xc2].includes(kind)) {
      if (u16(i + 5) === SIDE && u16(i + 7) === SIDE) return s;
      break;
    }
    if (kind === 0xff) { i++; continue; }
    const length = u16(i + 2);
    if (length < 2 || kind === 0xda || kind === 0xd9) break;
    i += 2 + length;
  }
  throw invalid();
}
function readAsDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(badImage());
    r.readAsDataURL(blob);
  });
}
async function thumbnail(file) {
  if (!(file instanceof Blob) || !file.size) throw badImage();
  if (file.size > 24 * 1024 * 1024) throw new Error('Выберите фото размером до 24 МБ.');
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = String.fromCharCode(...bytes);
  const mime = signature.startsWith('\xff\xd8\xff') ? 'image/jpeg' : signature.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png' :
    signature.startsWith('RIFF') && signature.slice(8) === 'WEBP' ? 'image/webp' : '';
  if (!mime) throw badImage();
  let image;
  try {
    const blob = file.slice(0, file.size, mime);
    if (globalThis.createImageBitmap) image = await createImageBitmap(blob);
    else {
      image = new Image();
      image.src = await readAsDataURL(blob);
      await image.decode();
    }
    const w = image.naturalWidth || image.width, h = image.naturalHeight || image.height;
    const crop = Math.min(w, h);
    if (!crop || w * h > 128000000) throw badImage();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = SIDE;
    const context = canvas.getContext('2d', { alpha: false });
    context.fillStyle = '#fff';
    context.fillRect(0, 0, SIDE, SIDE);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, (w - crop) / 2, (h - crop) / 2, crop, crop, 0, 0, SIDE, SIDE);
    const data = canvas.toDataURL('image/jpeg', 0.82);
    if (!data.startsWith(DATA_PREFIX)) throw badImage();
    return DATA_PREFIX + checkedJpeg(data.slice(DATA_PREFIX.length));
  } catch { throw new Error('Не удалось подготовить фото. Выберите другое изображение JPEG, PNG или WebP.'); }
  finally { image?.close?.(); }
}
export function prepareAccountAvatar(file) {
  if (!(file instanceof Blob)) return Promise.reject(badImage());
  if (!prepared.has(file)) prepared.set(file, thumbnail(file));
  return prepared.get(file);
}

let dbPromise;
function database() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open('kopeyka-private-avatars', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('accounts');
    r.onsuccess = () => { const db = r.result; db.onversionchange = () => { db.close(); dbPromise = null; }; resolve(db); };
    r.onerror = () => { dbPromise = null; reject(new Error('Хранилище фото на устройстве недоступно.')); };
  });
  return dbPromise;
}
// Check and install changes atomically. A delayed server response never clears a newer local edit.
async function state(ctx, update) {
  const db = await database();
  guard(ctx);
  return new Promise((resolve, reject) => {
    const tx = db.transaction('accounts', update ? 'readwrite' : 'readonly');
    const store = tx.objectStore('accounts');
    const read = store.get(ctx.uid);
    let value, failure;
    read.onsuccess = () => {
      try {
        guard(ctx);
        value = read.result || { rev: 0, cloud: null, pending: null };
        if (!validRevision(value.rev) || (value.rev > 0) !== Boolean(value.cloud)) throw invalid();
        if (update) {
          const next = update(value);
          if (next !== value) { store.put(next, ctx.uid); value = next; }
        }
      } catch (e) { failure = e; tx.abort(); }
    };
    tx.oncomplete = () => resolve(value);
    tx.onabort = tx.onerror = () => reject(failure || new Error('Не удалось сохранить фото. Проверьте свободное место на устройстве.'));
  });
}
function checkedRecord(x) {
  if (!x || x.v !== 1 || !hexId(x.id) || !validRevision(x.base) || !Number.isSafeInteger(x.at) || x.at < 0) throw invalid();
  const writer = x.writer ?? x.id, seq = x.seq ?? 0;
  if (!hexId(writer) || !validRevision(seq)) throw invalid();
  if (x.jpeg !== null) checkedJpeg(x.jpeg);
  return { v: 1, id: x.id, writer, seq, at: x.at, base: x.base, jpeg: x.jpeg };
}
async function keyFor(ctx) {
  if (!ctx.key) {
    const raw = unpack(ctx.code.replace(/^KP1-/, ''), 43);
    if (raw.length !== 32) throw invalid();
    const root = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    ctx.key = crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: utf8.encode(ctx.uid),
      info: utf8.encode('kopeyka:avatar:v1:key') }, root, { name: 'AES-GCM', length: 256 }, false, ['encrypt','decrypt']);
  }
  return ctx.key;
}
function cipher(ctx, slot, iv) {
  return { name: 'AES-GCM', iv, additionalData: utf8.encode(`kopeyka:avatar:v1:${ctx.uid}:${slot}`), tagLength: 128 };
}
async function seal(ctx, slot, record) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(cipher(ctx, slot, iv), await keyFor(ctx), utf8.encode(JSON.stringify(record)));
  const ciphertext = url64(new Uint8Array(bytes));
  if (ciphertext.length > MAX_CIPHER) throw new Error('Миниатюра фото превышает доступный размер.');
  return { v: 1, alg: 'A256GCM', iv: url64(iv), ciphertext };
}
async function unseal(ctx, slot, box) {
  try {
    if (box?.v !== 1 || box.alg !== 'A256GCM') throw invalid();
    const iv = unpack(box.iv, 16);
    if (iv.length !== 12) throw invalid();
    const bytes = await crypto.subtle.decrypt(cipher(ctx, slot, iv), await keyFor(ctx), unpack(box.ciphertext, MAX_CIPHER));
    return checkedRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch { throw invalid(); }
}

let ready = false, photo = '', memoryUid = null, memoryCode = null, viewSequence = 0, editSequence = 0;
let boundUid = null, boundCode = null;
let phase = 'off', lastError = '', due = null, active = null, another = false;
export function getAccountAvatar() {
  const a = account();
  return a && a.uid === memoryUid && a.code === memoryCode ? photo : '';
}
export function getAccountAvatarStatus() { return account() ? { phase, error: lastError } : { phase: 'off', error: '' }; }
function status(next, error = '') {
  if (phase === next && lastError === error) return;
  phase = next; lastError = error; emit('status');
}
function context() {
  const a = account();
  if (!a) throw noAccount();
  return { uid: a.uid, code: a.code };
}
async function renderCached(ctx) {
  const ticket = ++viewSequence;
  const row = await state(ctx);
  const record = row.pending ? await unseal(ctx, 'pending:' + row.pending.id, row.pending.box) :
    row.cloud ? await unseal(ctx, 'rev:' + row.rev, row.cloud) : null;
  guard(ctx);
  if (ticket !== viewSequence) return;
  const next = record?.jpeg ? DATA_PREFIX + record.jpeg : '';
  const changed = memoryUid !== ctx.uid || memoryCode !== ctx.code || next !== photo;
  memoryUid = ctx.uid; memoryCode = ctx.code; photo = next;
  if (changed) emit('changed');
}
function signal() {
  // Only a nonce crosses tabs. Other tabs decrypt their own account's local cache.
  try { walletStorage.setItem(SIGNAL, newId()); } catch { /* Realtime and polling remain available. */ }
}
async function change(file) {
  const ctx = context(), ticket = ++editSequence;
  // Reserve the local gesture order before asynchronous decoding. A replace following
  // a not-yet-acknowledged delete supersedes that device's own tombstone.
  const row = await state(ctx, prev => ({ ...prev, writer: prev.writer || newId(), seq: (prev.seq || 0) + 1 }));
  if (row.pending) await unseal(ctx, 'pending:' + row.pending.id, row.pending.box);
  else if (row.cloud) await unseal(ctx, 'rev:' + row.rev, row.cloud);
  const jpeg = file === null ? null : (await prepareAccountAvatar(file)).slice(DATA_PREFIX.length);
  const id = newId();
  const box = await seal(ctx, 'pending:' + id, { v: 1, id, writer: row.writer, seq: row.seq, at: Date.now(), base: row.rev, jpeg });
  guard(ctx);
  if (ticket !== editSequence) return;
  await state(ctx, previous => ticket !== editSequence || row.seq !== previous.seq ? previous : { ...previous, pending: { id, box } });
  guard(ctx);
  await renderCached(ctx);
  signal();
  status(navigator.onLine === false ? 'offline' : 'pending');
  schedule(100);
}
export function setAccountAvatar(file) {
  if (!(file instanceof Blob)) return Promise.reject(badImage());
  return change(file);
}
export function removeAccountAvatar() { return change(null); }

function origin() {
  const u = new URL(SUPABASE_URL);
  if (!SUPABASE_KEY || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw new Error('Сервис аккаунтов ещё не настроен.');
  return u.origin;
}
async function request(ctx, path, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    guard(ctx);
    if (navigator.onLine === false) throw new Error('Нет сети. Фото сохранено на устройстве.');
    const session = await ensureAccountSession(attempt === 1);
    guard(ctx);
    if (session?.uid !== ctx.uid || !session.accessToken) throw noAccount();
    const headers = { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.accessToken, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const timer = setTimeout(cancel, 20000);
    ctx.stop.signal.addEventListener('abort', cancel, { once: true });
    try {
      const response = await fetch(origin() + '/rest/v1/' + path, { method: body ? 'POST' : 'GET', headers,
        body: body ? JSON.stringify(body) : undefined, credentials: 'omit', redirect: 'error', cache: 'no-store',
        referrerPolicy: 'no-referrer', signal: abort.signal });
      guard(ctx);
      if (response.status === 401 && !attempt) continue;
      if (!response.ok) throw new Error([401,403].includes(response.status)
        ? 'Сессия аккаунта истекла. Войдите повторно, чтобы синхронизировать фото.'
        : 'Не удалось синхронизировать фото. Изменения сохранены на устройстве.');
      const text = await response.text();
      guard(ctx);
      if (text.length > MAX_CIPHER + 4096) throw invalid();
      try { return JSON.parse(text); } catch { throw invalid(); }
    } catch (e) {
      guard(ctx);
      if (e instanceof TypeError || e.name === 'AbortError') throw new Error('Сервис фото недоступен. Повторите синхронизацию после восстановления связи.');
      throw e;
    } finally { clearTimeout(timer); ctx.stop.signal.removeEventListener('abort', cancel); }
  }
}
async function lookup(ctx, head) {
  const table = head ? 'account_avatar_heads' : 'account_avatars';
  const params = new URLSearchParams({ select: head ? 'owner,rev' : 'owner,rev,data', owner: 'eq.' + ctx.uid });
  const rows = await request(ctx, table + '?' + params);
  if (!Array.isArray(rows) || rows.length > 1) throw invalid();
  const row = rows[0];
  if (row && (row.owner !== ctx.uid || !validRevision(row.rev) || !row.rev)) throw invalid();
  return row || null;
}
function keepLocal(local, remote, remoteRev) {
  if (!remote) return true;
  if (local.id === remote.id) return false;
  if (local.writer === remote.writer && local.seq !== remote.seq) return local.seq > remote.seq;
  if (local.base === remoteRev) return true; // An explicit choice made after seeing this revision.
  // Concurrent removal takes precedence. An old cached photo cannot resurrect a removed photo.
  if ((local.jpeg === null) !== (remote.jpeg === null)) return local.jpeg === null;
  if (local.base !== remote.base) return local.base > remote.base;
  return local.at !== remote.at ? local.at > remote.at : local.id > remote.id;
}
async function exchange(ctx) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const cache = await state(ctx);
    if (!cache.pending) {
      const head = await lookup(ctx, true);
      if ((head?.rev || 0) === cache.rev) {
        if (memoryUid !== ctx.uid || memoryCode !== ctx.code) await renderCached(ctx);
        return;
      }
    }
    const row = await lookup(ctx, false);
    let rev = row?.rev || 0, cloud = row?.data || null;
    if (rev < cache.rev || (rev && !cloud)) throw invalid();
    const remote = cloud ? await unseal(ctx, 'rev:' + rev, cloud) : null;
    if (remote && remote.base >= rev) throw invalid();
    const pending = cache.pending;
    if (pending) {
      const local = await unseal(ctx, 'pending:' + pending.id, pending.box);
      if (local.id !== pending.id || local.base > rev) throw invalid();
      if (keepLocal(local, remote, rev)) {
        cloud = await seal(ctx, 'rev:' + (rev + 1), local);
        const saved = await request(ctx, 'rpc/write_account_avatar', { p_expected: rev, p_data: cloud });
        if (saved === 0) continue;
        if (!validRevision(saved) || saved !== rev + 1) throw invalid();
        rev = saved;
      }
    }
    guard(ctx);
    let updated = false;
    const now = await state(ctx, previous => {
      if (previous.rev > rev) return previous;
      const remainder = pending && previous.pending?.id === pending.id ? null : previous.pending;
      if (previous.rev === rev && remainder === previous.pending) return previous;
      updated = true;
      return { ...previous, rev, cloud, pending: remainder };
    });
    if (updated) { await renderCached(ctx); signal(); }
    if (!now.pending) return;
  }
  throw new Error('Фото менялось на другом устройстве. Повторите синхронизацию.');
}
export function syncAccountAvatarNow() {
  if (active) return active.promise;
  let ctx;
  try { ctx = context(); } catch (e) { return Promise.reject(e); }
  ctx.stop = new AbortController();
  active = ctx; another = false;
  clearTimeout(due);
  ctx.promise = (async () => {
    try { await exchange(ctx); guard(ctx); status('ok'); return getAccountAvatarStatus(); }
    catch (e) { status(account() ? (navigator.onLine === false ? 'offline' : 'error') : 'off', account() ? e.message : ''); throw e; }
    finally { active = null; if (another) schedule(160); }
  })();
  status('syncing');
  return ctx.promise;
}
function schedule(delay = 200) {
  if (!ready || !account() || navigator.onLine === false) return;
  if (active) { another = true; return; }
  clearTimeout(due);
  due = setTimeout(() => syncAccountAvatarNow().catch(() => {}), delay);
}

// A separate channel and revision track only avatar writes. A 1.7 wallet update cannot signal or replace a photo.
let channel = null, retryTimer = null, retryDelay = 1000;
function closeChannel() {
  clearTimeout(retryTimer);
  const ch = channel; channel = null;
  if (!ch) return;
  clearTimeout(ch.timeout); clearInterval(ch.heartbeat);
  ch.ws.onmessage = ch.ws.onclose = ch.ws.onerror = ch.ws.onopen = null;
  try { ch.ws.close(1000, 'paused'); } catch { /* The transport is already closed. */ }
}
function reconnect() {
  closeChannel();
  if (!account() || document.hidden || navigator.onLine === false) return;
  retryTimer = setTimeout(listen, retryDelay + Math.random() * 400);
  retryDelay = Math.min(30000, retryDelay * 2);
}
function send(ch, event, payload, topic = ch.topic) {
  const ref = String(++ch.seq);
  ch.ws.send(JSON.stringify({ topic, event, payload, ref, join_ref: topic === ch.topic ? '1' : null }));
  return ref;
}
function listen() {
  const a = account();
  if (!a || !a.accessToken || document.hidden || navigator.onLine === false || !globalThis.WebSocket) return;
  if (channel && channel.uid === a.uid && channel.code === a.code) {
    if (channel.joined && channel.token !== a.accessToken) {
      try { send(channel, 'access_token', { access_token: a.accessToken }); channel.token = a.accessToken; } catch { reconnect(); }
    }
    return;
  }
  closeChannel();
  let ws;
  try {
    const url = new URL('/realtime/v1/websocket', origin());
    url.protocol = 'wss:'; url.searchParams.set('apikey', SUPABASE_KEY); url.searchParams.set('vsn', '1.0.0');
    ws = new WebSocket(url.href);
  } catch { reconnect(); return; }
  const ch = { ws, uid: a.uid, code: a.code, topic: 'realtime:avatar-head-' + a.uid, seq: 0, joined: false, ping: null };
  const valid = () => channel === ch && account()?.uid === ch.uid && account()?.code === ch.code;
  channel = ch;
  ch.timeout = setTimeout(() => { if (channel === ch) reconnect(); }, 14000);
  ws.onopen = () => {
    if (!valid()) { closeChannel(); return; }
    ch.token = account().accessToken;
    send(ch, 'phx_join', { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, private: false,
      postgres_changes: ['INSERT','UPDATE'].map(event => ({ event, schema: 'public', table: 'account_avatar_heads', filter: 'owner=eq.' + ch.uid })) }, access_token: ch.token });
    ch.heartbeat = setInterval(() => {
      if (!valid() || ch.ping) { reconnect(); return; }
      try { ch.ping = send(ch, 'heartbeat', {}, 'phoenix'); } catch { reconnect(); }
    }, 25000);
  };
  ws.onmessage = e => {
    if (!valid()) { closeChannel(); return; }
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m?.topic === 'phoenix' && m.event === 'phx_reply' && m.ref === ch.ping) { ch.ping = null; return; }
    if (m?.topic !== ch.topic) return;
    if (m.event === 'phx_error' || m.event === 'phx_close' || (m.event === 'system' && m.payload?.status === 'error')) { reconnect(); return; }
    if (m.event === 'phx_reply' && m.ref === '1') {
      if (m.payload?.status !== 'ok') { reconnect(); return; }
      clearTimeout(ch.timeout); ch.joined = true; retryDelay = 1000;
      listen(); schedule(100); return;
    }
    const d = m.payload?.data;
    if (ch.joined && m.event === 'postgres_changes' && d?.schema === 'public' && d.table === 'account_avatar_heads' &&
      ['INSERT','UPDATE'].includes(d.type) && d.record?.owner === ch.uid && validRevision(d.record.rev)) schedule(75);
  };
  ws.onclose = ws.onerror = () => { if (channel === ch) reconnect(); };
}
function resume() {
  if (!account() || document.hidden || navigator.onLine === false) return;
  listen(); schedule(100);
}
function sessionChanged() {
  const a = account();
  if (!a || (active && (a.uid !== active.uid || a.code !== active.code))) active?.stop.abort();
  if (!a || boundUid !== a.uid || boundCode !== a.code) {
    boundUid = a?.uid || null; boundCode = a?.code || null;
    ++viewSequence; ++editSequence; photo = ''; memoryUid = memoryCode = null;
    emit('changed');
    if (!a) { closeChannel(); clearTimeout(due); status('off'); return; }
    hydrate();
  }
  resume();
}
function hydrate() {
  const a = account();
  if (!a) return;
  renderCached({ uid: a.uid, code: a.code }).catch(e => { if (account()?.uid === a.uid) status('error', e.message); });
}
export function initAccountAvatar() {
  if (ready) return;
  ready = true;
  const first = account(); boundUid = first?.uid || null; boundCode = first?.code || null;
  window.addEventListener('kopeyka:account-auth-changed', sessionChanged);
  window.addEventListener('storage', e => {
    if (e.key === accountSelectionKey || e.key === null) { sessionChanged(); return; }
    if (logicalStorageKey(e.key) === SIGNAL) { hydrate(); schedule(180); }
  });
  window.addEventListener('offline', () => { closeChannel(); if (account()) status('offline'); });
  window.addEventListener('online', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('pagehide', closeChannel);
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeChannel(); else resume(); });
  setInterval(() => { if (!document.hidden) schedule(0); }, 30000);
  hydrate(); resume();
}
