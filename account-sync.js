import { ensureAccountSession, getAccountAuth } from './account-auth.js';
import { SUPABASE_KEY, SUPABASE_URL } from './account-config.js';
import { accountSelectionKey, activeAccountId, isCurrentWalletScope, logicalStorageKey, walletStorage } from './account-scope.js';
import { applyLedger, captureLedger, mergeLedgers, validateLedger } from './sync-ledger.js';
import { applyAccountUsage, captureAccountUsage, mergeAccountUsage, validateAccountUsage } from './usage.js';

const LAST_SYNC = 'kopeyka.cloud.last.v1';
const PROFILE = 'kopeyka.cloud.profile.v1.';
const MAX_CIPHERTEXT = 4194304;
const utf8 = new TextEncoder();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const notify = name => window.dispatchEvent(new Event('kopeyka:' + name));
const safeRev = n => Number.isSafeInteger(n) && n > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');

class SyncError extends Error {
  constructor(message, phase = 'error') { super(message); this.phase = phase; }
}
const invalid = () => new SyncError('Облачная копия повреждена или имеет неизвестный формат. Данные на устройстве сохранены.');
const tooLarge = () => new SyncError('Кошелёк превышает доступный размер облачной копии. Данные сохранены на устройстве.');
const offline = () => new SyncError('Не удалось связаться с сервером. Изменения сохранены на устройстве.', 'offline');
const switched = () => new SyncError('Аккаунт изменился. Откройте приложение заново.', 'off');

function auth() {
  if (!activeAccountId || !isCurrentWalletScope()) return null;
  const account = getAccountAuth();
  return account?.uid === activeAccountId ? account : null;
}
function guard(job) {
  const account = auth();
  if (!account || account.uid !== job.uid || account.code !== job.code || job.controller.signal.aborted) throw switched();
  return account;
}
function baseUrl() {
  if (!SUPABASE_KEY || !SUPABASE_URL) throw new SyncError('Сервис аккаунтов ещё не настроен.');
  const address = new URL(SUPABASE_URL);
  if (address.protocol !== 'https:' || address.username || address.password || address.search || address.hash || address.pathname !== '/') throw new SyncError('Некорректный адрес сервиса аккаунтов.');
  return address.origin;
}

let phase = 'off';
let errorMessage = '';
let lastSync = null;
let knownRev = 0;
let writer;
let started = false;
let job = null;
let due = null;
let dirty = true;
let changeNumber = 0;

function report(next, message = '') {
  if (phase === next && errorMessage === message) return;
  phase = next;
  errorMessage = message;
  notify('account-sync-status');
}
export function getAccountSyncStatus() {
  return auth() ? { phase, lastSync, error: errorMessage } : { phase: 'off', lastSync: null, error: '' };
}

function cleanName(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) throw new Error('Проверьте имя профиля.');
  const name = value.normalize('NFC').trim();
  if ([...name].length > 60) throw new Error('Имя может содержать до 60 символов.');
  return name;
}
function checkedProfile(p) {
  if (!object(p) || !Number.isSafeInteger(p.clock) || p.clock < 0 || p.clock >= Number.MAX_SAFE_INTEGER ||
      typeof p.writer !== 'string' || !/^(?:[a-f0-9]{32})?$/.test(p.writer) || (!p.writer && p.clock !== 0) ||
      typeof p.name !== 'string' || cleanName(p.name) !== p.name) throw invalid();
  return { name: p.name, clock: p.clock, writer: p.writer };
}
function newer(a, b) {
  if (a.clock !== b.clock) return a.clock > b.clock ? a : b;
  if (a.writer !== b.writer) return a.writer > b.writer ? a : b;
  return a.name >= b.name ? a : b;
}
function readProfile() {
  const account = auth();
  if (!account) throw switched();
  let initial = '';
  try { initial = cleanName(account.name || account.lastName || ''); } catch { /* Older signup metadata may have a longer name. */ }
  let best = { name: initial, clock: 0, writer: '' };
  for (const key of walletStorage.keys()) {
    if (!key.startsWith(PROFILE)) continue;
    const stored = walletStorage.getItem(key);
    if (stored !== null) best = newer(best, checkedProfile(JSON.parse(stored)));
  }
  return best;
}
function saveProfile(profile) {
  // Each tab writes its own shard, so competing tabs cannot overwrite a newer stamp.
  writer ??= randomId();
  walletStorage.setItem(PROFILE + writer, JSON.stringify(profile));
  notify('account-profile-changed');
}
export function getAccountName() {
  if (!auth()) return '';
  try { return readProfile().name; } catch { return ''; }
}
export function setAccountName(value) {
  const name = cleanName(value);
  const previous = readProfile();
  if (previous.name === name) return name;
  writer ??= randomId();
  saveProfile({ name, clock: Math.max(Date.now(), previous.clock + 1), writer });
  changed();
  return name;
}

function snapshot() {
  return { v: 1, ledger: captureLedger(), usage: captureAccountUsage(), profile: readProfile() };
}
function validateSnapshot(value) {
  if (!object(value) || value.v !== 1) throw invalid();
  return { v: 1, ledger: validateLedger(value.ledger), usage: validateAccountUsage(value.usage), profile: checkedProfile(value.profile) };
}
function merge(a, b) {
  return { v: 1, ledger: mergeLedgers(a.ledger, b.ledger), usage: mergeAccountUsage(a.usage, b.usage), profile: newer(a.profile, b.profile) };
}
function materialize(current, next) {
  if (!same(current.ledger, next.ledger)) applyLedger(next.ledger);
  if (!same(current.usage, next.usage)) applyAccountUsage(next.usage);
  if (!same(current.profile, next.profile)) saveProfile(next.profile);
}
function encode(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 24576) raw += String.fromCharCode(...bytes.subarray(i, i + 24576));
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function decode(value, maximum) {
  if (typeof value !== 'string' || !value || value.length > maximum || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (encode(bytes) !== value) throw invalid();
  return bytes;
}
async function importKey(code) {
  try {
    const bytes = decode(code?.replace(/^KP1-/, ''), 43);
    if (bytes.length !== 32) throw invalid();
    return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } catch { throw new SyncError('Ключ шифрования аккаунта недоступен. Войдите в аккаунт повторно.'); }
}
function cipherParams(iv, uid, rev) {
  return { name: 'AES-GCM', iv, additionalData: utf8.encode(`kopeyka:account-wallet:v1:${uid}:${rev}`), tagLength: 128 };
}
async function encrypt(job, rev, value) {
  const plaintext = utf8.encode(JSON.stringify(value));
  if (Math.ceil((plaintext.length + 16) * 4 / 3) > MAX_CIPHERTEXT) throw tooLarge();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(cipherParams(iv, job.uid, rev), job.key, plaintext);
  return { v: 1, alg: 'A256GCM', iv: encode(iv), ciphertext: encode(new Uint8Array(bytes)) };
}
async function decrypt(job, row) {
  let plain;
  try {
    const data = row.data;
    if (!object(data) || data.v !== 1 || data.alg !== 'A256GCM') throw invalid();
    const iv = decode(data.iv, 16);
    if (iv.length !== 12) throw invalid();
    const encrypted = decode(data.ciphertext, MAX_CIPHERTEXT);
    plain = await crypto.subtle.decrypt(cipherParams(iv, job.uid, row.rev), job.key, encrypted);
  } catch { throw new SyncError('Не удалось расшифровать облачный кошелёк. Проверьте ключ аккаунта. Локальные данные сохранены.'); }
  try { return validateSnapshot(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain))); } catch { throw invalid(); }
}

async function api(current, path, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    guard(current);
    const session = await ensureAccountSession(attempt === 1);
    guard(current);
    if (session?.uid !== current.uid || !session.accessToken) throw switched();
    const url = baseUrl() + '/rest/v1/' + path;
    const headers = { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.accessToken, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const controller = new AbortController();
    const abort = () => controller.abort();
    current.controller.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 22000);
    try {
      const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal });
      guard(current);
      if (response.status === 401 && attempt === 0) continue;
      if ([401, 403].includes(response.status)) throw new SyncError('Сервер отклонил сессию. Войдите в аккаунт повторно.');
      if ([413, 507].includes(response.status)) throw tooLarge();
      if (response.status === 429) throw new SyncError('Слишком много запросов. Изменения останутся на устройстве до повторной синхронизации.');
      if (!response.ok) throw new SyncError('Сервер не завершил синхронизацию. Изменения сохранены на устройстве.');
      if (Number(response.headers.get('Content-Length')) > MAX_CIPHERTEXT + 8192) throw tooLarge();
      const text = await response.text();
      guard(current);
      if (text.length > MAX_CIPHERTEXT + 8192) throw tooLarge();
      try { return JSON.parse(text); } catch { throw invalid(); }
    } catch (error) {
      guard(current);
      if (error instanceof SyncError) throw error;
      throw offline();
    } finally {
      clearTimeout(timer);
      current.controller.signal.removeEventListener('abort', abort);
    }
  }
}
function lookup(current, table, columns) {
  const params = new URLSearchParams({ select: columns, owner: 'eq.' + current.uid });
  return api(current, table + '?' + params);
}
function readRow(rows, uid) {
  if (!Array.isArray(rows) || rows.length > 1) throw invalid();
  if (!rows.length) return null;
  const row = rows[0];
  if (!object(row) || row.owner !== uid || !safeRev(row.rev)) throw invalid();
  return row;
}
async function synchronize(current, probe) {
  if (navigator.onLine === false) throw offline();
  if (probe && knownRev && !dirty) {
    const head = readRow(await lookup(current, 'account_wallet_heads', 'owner,rev'), current.uid);
    if (head?.rev === knownRev && highestNotice <= knownRev && !dirty) return;
  }
  current.key = await importKey(current.code);
  for (let attempt = 0; attempt < 7; attempt++) {
    const remote = readRow(await lookup(current, 'account_wallets', 'owner,rev,data'), current.uid);
    if ((remote?.rev || 0) < knownRev) throw new SyncError('Сервер вернул более раннюю ревизию кошелька. Локальные данные сохранены.');
    const cloud = remote ? await decrypt(current, remote) : null;
    guard(current);
    const local = snapshot();
    const agreed = cloud ? merge(local, cloud) : local;
    let rev = remote?.rev || 0;
    if (!cloud || !same(cloud, agreed)) {
      const data = await encrypt(current, rev + 1, agreed);
      guard(current);
      const saved = await api(current, 'rpc/write_account_wallet', { p_expected: rev, p_data: data });
      if (saved === 0) continue;
      if (!safeRev(saved) || saved !== rev + 1) throw invalid();
      rev = saved;
    }
    guard(current);
    const latest = snapshot();
    const final = merge(latest, agreed);
    const beforeApply = changeNumber;
    materialize(latest, final);
    if (!same(final, agreed) || beforeApply !== changeNumber || highestNotice > rev) continue;
    knownRev = rev;
    lastSync = new Date().toISOString();
    walletStorage.setItem(LAST_SYNC, JSON.stringify({ rev, at: lastSync }));
    dirty = false;
    return;
  }
  throw new SyncError('Кошелёк менялся на другом устройстве. Повторите синхронизацию.');
}

function execute(probe = false) {
  if (job) return job.promise;
  const account = auth();
  if (!account) return Promise.reject(switched());
  const current = { uid: account.uid, code: account.code, controller: new AbortController() };
  const before = changeNumber;
  job = current;
  clearTimeout(due);
  report('syncing');
  current.promise = (async () => {
    try {
      await synchronize(current, probe);
      guard(current);
      report(dirty ? 'pending' : 'ok');
      return getAccountSyncStatus();
    } catch (error) {
      const safe = error instanceof SyncError ? error : new SyncError('Не удалось завершить синхронизацию. Проверьте сеть и место на устройстве.');
      report(safe.phase, safe.message);
      throw safe;
    } finally {
      job = null;
      if (before !== changeNumber && dirty && auth() && navigator.onLine !== false) schedule(450);
    }
  })();
  return current.promise;
}
export function syncAccountNow() { return execute(false); }
function schedule(delay = 350, probe = false) {
  if (!started || !auth() || navigator.onLine === false) return;
  clearTimeout(due);
  due = setTimeout(() => execute(probe).catch(() => {}), delay);
}
function changed() {
  if (!auth()) return;
  changeNumber++;
  dirty = true;
  if (!job) report(navigator.onLine === false ? 'offline' : 'pending');
  schedule();
}

// Supabase Realtime uses the Phoenix v1 JSON protocol. Only the RLS-protected
// head row is subscribed. Every notification leads back through authenticated REST.
let channel = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let highestNotice = 0;
const visible = () => document.visibilityState !== 'hidden';
function stopChannel() {
  clearTimeout(reconnectTimer);
  const old = channel;
  channel = null;
  if (!old) return;
  clearTimeout(old.joinTimer);
  clearInterval(old.heartbeat);
  old.socket.onopen = old.socket.onmessage = old.socket.onerror = old.socket.onclose = null;
  try { old.socket.close(1000, 'paused'); } catch { /* A not-yet-open connection may already have closed. */ }
}
function retryChannel() {
  stopChannel();
  if (!started || !auth() || !visible() || navigator.onLine === false) return;
  reconnectTimer = setTimeout(openChannel, reconnectDelay + Math.random() * 400);
  reconnectDelay = Math.min(30000, reconnectDelay * 2);
}
function sendFrame(ch, topic, event, payload) {
  const ref = String(++ch.seq);
  ch.socket.send(JSON.stringify({ topic, event, payload, ref, join_ref: topic === ch.topic ? ch.joinRef : null }));
  return ref;
}
function updateToken(ch, session) {
  if (ch.joined && ch.token !== session.accessToken) {
    sendFrame(ch, ch.topic, 'access_token', { access_token: session.accessToken });
    ch.token = session.accessToken;
  }
}
function openChannel() {
  const session = auth();
  if (!SUPABASE_KEY || !SUPABASE_URL || !session || !session.accessToken || !visible() || navigator.onLine === false || !globalThis.WebSocket) return;
  if (channel) {
    if (channel.uid === session.uid && channel.code === session.code) {
      try { updateToken(channel, session); } catch { retryChannel(); }
      return;
    }
    stopChannel();
  }
  let socket;
  try {
    const url = new URL('/realtime/v1/websocket', baseUrl());
    url.protocol = 'wss:';
    url.searchParams.set('apikey', SUPABASE_KEY);
    url.searchParams.set('vsn', '1.0.0');
    socket = new WebSocket(url.href);
  } catch { retryChannel(); return; }
  const ch = { uid: session.uid, code: session.code, topic: 'realtime:wallet-head-' + session.uid,
    socket, seq: 0, joinRef: '1', token: null, ping: null, joined: false };
  channel = ch;
  const valid = () => channel === ch && auth()?.uid === ch.uid && auth()?.code === ch.code;
  ch.joinTimer = setTimeout(() => { if (channel === ch) retryChannel(); }, 14000);
  socket.onopen = () => {
    if (!valid()) { stopChannel(); return; }
    ch.token = auth().accessToken;
    sendFrame(ch, ch.topic, 'phx_join', {
      config: { broadcast: { ack: false, self: false }, presence: { key: '' }, private: false,
        postgres_changes: ['INSERT', 'UPDATE'].map(event => ({ event, schema: 'public', table: 'account_wallet_heads', filter: 'owner=eq.' + ch.uid })) },
      access_token: ch.token
    });
    ch.heartbeat = setInterval(() => {
      if (!valid() || ch.ping) { retryChannel(); return; }
      try { ch.ping = sendFrame(ch, 'phoenix', 'heartbeat', {}); } catch { retryChannel(); }
    }, 25000);
  };
  socket.onmessage = event => {
    if (!valid()) { stopChannel(); return; }
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!object(msg)) return;
    if (msg.topic === 'phoenix' && msg.event === 'phx_reply' && msg.ref === ch.ping) { ch.ping = null; return; }
    if (msg.topic !== ch.topic) return;
    if (msg.event === 'phx_error' || msg.event === 'phx_close') { retryChannel(); return; }
    if (msg.event === 'phx_reply' && msg.ref === ch.joinRef) {
      if (msg.payload?.status !== 'ok') { retryChannel(); return; }
      clearTimeout(ch.joinTimer);
      ch.joined = true;
      reconnectDelay = 1000;
      updateToken(ch, auth());
      schedule(70, true); // Catch changes between the initial GET and subscription.
      return;
    }
    if (msg.event === 'system') {
      if (msg.payload?.status === 'error') retryChannel();
      // Postgres replication can become ready after the Phoenix channel joins.
      if (msg.payload?.status === 'ok' && msg.payload?.extension === 'postgres_changes') schedule(0, true);
      return;
    }
    const data = msg.payload?.data;
    if (ch.joined && msg.event === 'postgres_changes' && data?.schema === 'public' &&
        data.table === 'account_wallet_heads' && ['UPDATE','INSERT'].includes(data.type) &&
        data.record?.owner === ch.uid && safeRev(data.record.rev) && data.record.rev > knownRev) {
      highestNotice = Math.max(highestNotice, data.record.rev);
      schedule(60, true);
    }
  };
  socket.onerror = socket.onclose = () => { if (channel === ch) retryChannel(); };
}
function resume() {
  if (!auth() || !visible() || navigator.onLine === false) return;
  openChannel();
  schedule(100, true);
}
function authChanged() {
  const session = auth();
  if (!session || (job && (job.uid !== session.uid || job.code !== session.code))) job?.controller.abort();
  if (!session) {
    clearTimeout(due);
    stopChannel();
    knownRev = highestNotice = 0;
    lastSync = null;
    dirty = true;
    report('off');
    return;
  }
  resume();
}
export function initAccountSync() {
  if (started) return;
  started = true;
  if (auth()) {
    try {
      const saved = JSON.parse(walletStorage.getItem(LAST_SYNC));
      if (safeRev(saved?.rev) && typeof saved.at === 'string' && Number.isFinite(Date.parse(saved.at))) {
        knownRev = saved.rev; lastSync = saved.at;
      }
    } catch { /* A missing display timestamp does not alter financial data. */ }
    report(navigator.onLine === false ? 'offline' : 'pending');
  }
  window.addEventListener('kopeyka:finance-changed', changed);
  window.addEventListener('kopeyka:account-usage-changed', changed);
  window.addEventListener('kopeyka:account-auth-changed', authChanged);
  window.addEventListener('online', resume);
  window.addEventListener('offline', () => { stopChannel(); if (auth()) report('offline'); });
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('pagehide', stopChannel);
  document.addEventListener('visibilitychange', () => { if (visible()) resume(); else stopChannel(); });
  window.addEventListener('storage', event => {
    if (event.key === accountSelectionKey || event.key === null) { authChanged(); return; }
    if (!auth()) return;
    const key = logicalStorageKey(event.key);
    if (key?.startsWith(PROFILE)) { notify('account-profile-changed'); changed(); }
    else if (key === 'kopeyka.transactions.v1' || key?.startsWith('kopeyka.category.v1.')) changed();
  });
  // Runs even when the publication or WebSocket transport is temporarily unavailable.
  setInterval(() => {
    if (!auth() || !visible() || navigator.onLine === false || job) return;
    schedule(0, true);
  }, 30000);
  resume();
}
