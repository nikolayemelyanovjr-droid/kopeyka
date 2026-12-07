import { applyLedger, canonicalLedger, captureLedger, mergeLedgers, validateLedger } from './sync-ledger.js';
import { activeAccountId, isAccountLocked, isCurrentScope } from './account-scope.js';

function permitsLegacyWallet() {
  return !activeAccountId && !isAccountLocked() && isCurrentScope();
}

const REPOSITORY = 'nikolayemelyanovjr-droid/kopeyka-sync-private';
const FILE = 'wallet-v1.json';
const API = 'https://api.github.com/repos/' + REPOSITORY;
export const REPO_URL = 'https://github.com/' + REPOSITORY;
export const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new?target_name=nikolayemelyanovjr-droid&name=Kopeyka%20Sync&contents=write';
const CONNECTION = 'kopeyka.sync.connection.v1';
const PENDING_KEY = 'kopeyka.sync.create-key.v1';
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_ATTEMPTS = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const aad = encoder.encode('kopeyka:wallet-v1:' + REPOSITORY + '/' + FILE);

class SyncError extends Error {
  constructor(message, phase = 'error') { super(message); this.phase = phase; }
}
const cancelled = () => new SyncError('Синхронизация остановлена.');
const sizeError = () => new SyncError('Файл кошелька превышает лимит синхронизации в 12 МиБ. Данные сохранены на устройстве.');
const missingWallet = () => new SyncError('Файл кошелька не найден. Проверьте репозиторий и права доступа. Восстановите файл из истории GitHub, если он был удалён.');
const existsError = () => new SyncError('Кошелёк уже существует. Выберите подключение и введите его код.');
const storageError = () => new SyncError('Не удалось сохранить настройки на устройстве. Проверьте доступ к локальному хранилищу.');

function readStored(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function store(key, object) {
  try { localStorage.setItem(key, JSON.stringify(object)); } catch { throw storageError(); }
}
function pendingKeys() {
  const keys = [PENDING_KEY];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(PENDING_KEY + '.')) keys.push(key);
    }
  } catch { /* Pending keys are optional until the first upload. */ }
  return keys;
}
function clearPending() {
  for (const key of pendingKeys()) localStorage.removeItem(key);
}

function validToken(value) {
  return typeof value === 'string' && value.length <= 512 && /^github_pat_[A-Za-z0-9_]+$/.test(value);
}
function tokenInput(value) {
  const token = String(value ?? '').trim();
  if (!validToken(token)) throw new SyncError('Введите fine-grained токен GitHub, начинающийся с github_pat_.');
  return token;
}
function isPairingCode(code) {
  return typeof code === 'string' && /^KP1-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(code);
}
function codeInput(value) {
  const code = String(value ?? '').trim();
  if (!isPairingCode(code)) throw new SyncError('Проверьте код кошелька. Он начинается с KP1- и содержит 43 символа после префикса.');
  return code;
}
function readConnection() {
  if (!permitsLegacyWallet()) return null;
  const c = readStored(CONNECTION);
  return c && validToken(c.token) && isPairingCode(c.code) && typeof c.id === 'string'
    && Number.isSafeInteger(c.repoId) && c.repoId > 0 ? c : null;
}
function sameConnection(a, b) {
  return a === b || Boolean(a && b && a.id === b.id && a.token === b.token && a.code === b.code && a.repoId === b.repoId);
}
function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 24576) binary += String.fromCharCode(...bytes.subarray(i, i + 24576));
  return btoa(binary);
}
function fromBase64(value) {
  const binary = atob(value);
  const result = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i);
  return result;
}
function base64url(bytes) {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function decodeUrl(value) {
  if (typeof value !== 'string' || !value.length || value.length > MAX_FILE_BYTES || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error();
  const bytes = fromBase64(value.replaceAll('-', '+').replaceAll('_', '/'));
  if (base64url(bytes) !== value) throw new Error();
  return bytes;
}
function randomCode() {
  return 'KP1-' + base64url(crypto.getRandomValues(new Uint8Array(32)));
}
async function importKey(code) {
  if (!globalThis.crypto?.subtle) throw new SyncError('Шифрование недоступно. Откройте приложение через HTTPS или установите Android-версию.');
  return crypto.subtle.importKey('raw', decodeUrl(code.slice(4)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function encryptedFile(text, key) {
  const plaintext = encoder.encode(text);
  if (plaintext.length >= MAX_FILE_BYTES * .75) throw sizeError();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, plaintext);
  const bytes = encoder.encode(JSON.stringify({ v: 1, alg: 'A256GCM', iv: base64url(iv), ciphertext: base64url(new Uint8Array(encrypted)) }));
  if (bytes.length > MAX_FILE_BYTES) throw sizeError();
  return toBase64(bytes);
}
async function getFileBytes(job, file) {
  if (file?.size > MAX_FILE_BYTES) throw sizeError();
  if (file?.type !== 'file' || file.path !== FILE || !Number.isSafeInteger(file.size) || file.size < 1 ||
      !/^[0-9a-f]{40}$/i.test(file.sha)) throw new SyncError('GitHub вернул некорректные сведения о файле кошелька.');
  if (file.encoding === 'none') {
    await privateRepo(job);
    const response = await github(job, true, null, true);
    if (response.missing || response.bytes.length !== file.size) return null;
    // Metadata and raw bytes are separate reads. Bind them to the same Git blob before merging.
    const prefix = encoder.encode('blob ' + file.size + '\u0000');
    const blob = new Uint8Array(prefix.length + file.size);
    blob.set(prefix);
    blob.set(response.bytes, prefix.length);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', blob));
    const sha = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    return sha === file.sha.toLowerCase() ? response.bytes : null;
  }
  try {
    if (file.encoding !== 'base64' || typeof file.content !== 'string' || file.content.length > MAX_METADATA_BYTES) throw new Error();
    const bytes = fromBase64(file.content.replace(/\s/g, ''));
    if (bytes.length !== file.size) throw new Error();
    return bytes;
  } catch { throw new SyncError('GitHub вернул неполное содержимое файла кошелька.'); }
}
async function decryptedLedger(bytes, key) {
  let envelope, iv, encrypted;
  try {
    envelope = JSON.parse(decoder.decode(bytes));
    if (envelope?.v !== 1 || envelope.alg !== 'A256GCM') throw new Error();
    iv = decodeUrl(envelope.iv);
    encrypted = decodeUrl(envelope.ciphertext);
    if (iv.length !== 12 || encrypted.length < 17) throw new Error();
  } catch { throw new SyncError('Формат удалённого файла кошелька не распознан. Проверьте файл в репозитории.'); }
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, encrypted);
  } catch { throw new SyncError('Не удалось расшифровать кошелёк. Проверьте код или восстановите неповреждённый файл.'); }
  try { return validateLedger(JSON.parse(decoder.decode(plain))); }
  catch { throw new SyncError('В удалённом кошельке обнаружены некорректные записи. Синхронизация остановлена.'); }
}

let connection = readConnection();
let phase = connection ? 'pending' : 'off';
let message = '';
let active = null;
let timer = null;
let localChanged = false;
let generation = 0;

export function getSyncStatus() {
  return { connected: Boolean(connection), phase, lastSync: connection?.lastSync || null, error: message };
}
export function getPairingCode() {
  if (connection) return connection.code;
  const pending = readStored(PENDING_KEY);
  return isPairingCode(pending?.code) ? pending.code : '';
}
function status(next, error = '') {
  phase = next;
  message = error;
  window.dispatchEvent(new Event('kopeyka:sync-status'));
}
function ensureCurrent(job) {
  if (!permitsLegacyWallet() || job !== active || job.controller.signal.aborted || !sameConnection(readConnection(), job.expected)) throw cancelled();
}

// Only these two fixed URLs receive the bearer token. Redirects and browser cookies are disabled.
async function readBytes(response, cap) {
  if (Number(response.headers.get('Content-Length')) > cap) throw sizeError();
  const reader = response.body?.getReader();
  if (!reader) throw new SyncError('Ответ GitHub не содержит данных.');
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > cap) { await reader.cancel(); throw sizeError(); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
async function github(job, content, write, raw = false) {
  ensureCurrent(job);
  const url = content ? API + '/contents/' + FILE : API;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  job.controller.signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, 25000);
  try {
    const headers = {
      Accept: raw ? 'application/vnd.github.raw+json' : content && !write ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
      Authorization: 'Bearer ' + job.token,
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (write) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method: write ? 'PUT' : 'GET', headers, body: write ? JSON.stringify(write) : undefined,
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: abort.signal
    });
    ensureCurrent(job);
    if (write && [409, 422].includes(response.status)) return { conflict: true };
    if (content && !write && response.status === 404) return { missing: true };
    if (response.status === 401) throw new SyncError('Токен GitHub недействителен или истёк. Обновите токен этого устройства.');
    if (response.status === 429 || (response.status === 403 && response.headers.get('X-RateLimit-Remaining') === '0')) {
      throw new SyncError('Достигнут лимит запросов GitHub. Повторите синхронизацию позже.');
    }
    if ([403, 404].includes(response.status)) throw new SyncError('Проверьте доступ токена к закрытому репозиторию kopeyka-sync-private и разрешение Contents на чтение и запись.');
    if (!response.ok) throw new SyncError('GitHub не завершил запрос. Повторите синхронизацию позже.');
    if (write) return { written: true };
    const bytes = await readBytes(response, raw ? MAX_FILE_BYTES : MAX_METADATA_BYTES);
    if (raw) return { bytes };
    try { return { data: JSON.parse(decoder.decode(bytes)) }; }
    catch { throw new SyncError('Получен неполный ответ GitHub. Повторите синхронизацию.'); }
  } catch (error) {
    ensureCurrent(job);
    if (error instanceof SyncError) throw error;
    throw new SyncError('Не удалось связаться с GitHub. Проверьте интернет и повторите попытку.', 'offline');
  } finally {
    clearTimeout(timeout);
    job.controller.signal.removeEventListener('abort', cancel);
  }
}
async function privateRepo(job) {
  const { data } = await github(job, false);
  if (data?.private !== true || (data.visibility && data.visibility !== 'private') ||
      data.full_name !== REPOSITORY || !Number.isSafeInteger(data.id) || data.id <= 0 ||
      data.archived === true || (job.repoId && job.repoId !== data.id)) {
    throw new SyncError('Не удалось подтвердить закрытый репозиторий этого кошелька. Обмен данными остановлен.');
  }
  if (data.permissions?.push === false) throw new SyncError('Токену нужен доступ Contents на чтение и запись в kopeyka-sync-private.');
  job.repoId = data.id;
}
async function exchange(job, mode) {
  let key = await importKey(job.code);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    await privateRepo(job);
    const file = await github(job, true);
    ensureCurrent(job);
    if (mode === 'create' && !file.missing && !job.recovery?.some(item => item.repoId === job.repoId)) throw existsError();
    if (mode !== 'create' && file.missing) throw missingWallet();
    const bytes = file.missing ? null : await getFileBytes(job, file.data);
    if (!file.missing && !bytes) continue;
    let remote = null;
    if (!file.missing && mode === 'create') {
      // Only resume a file whose first upload was explicitly started on this device.
      for (const item of job.recovery.filter(candidate => candidate.repoId === job.repoId)) {
        const candidateKey = await importKey(item.code);
        try { remote = await decryptedLedger(bytes, candidateKey); } catch { continue; }
        key = candidateKey;
        job.code = item.code;
        mode = 'join';
        break;
      }
      if (!remote) throw existsError();
    } else if (!file.missing) remote = await decryptedLedger(bytes, key);
    ensureCurrent(job);
    const local = captureLedger();
    const merged = remote ? mergeLedgers(local, remote) : validateLedger(local);
    const agreed = canonicalLedger(merged);
    if (!remote || canonicalLedger(remote) !== agreed) {
      const content = await encryptedFile(agreed, key);
      await privateRepo(job);
      ensureCurrent(job);
      if (!remote) {
        // The first PUT may succeed even when its reply is lost. Keep the recovery code before sending it.
        const pending = { code: job.code, repoId: job.repoId };
        // Without origin-wide locks, each competing creator retains its own recoverable key.
        if (!navigator.locks?.request) store(PENDING_KEY + '.' + job.id, pending);
        store(PENDING_KEY, pending);
      }
      const body = { message: 'Sync encrypted wallet', content };
      if (remote) body.sha = file.data.sha;
      const result = await github(job, true, body);
      if (result.conflict) continue;
    }
    return merged;
  }
  throw new SyncError('Кошелёк менялся на другом устройстве. Повторите синхронизацию, чтобы получить последние изменения.');
}

function clearTimer() {
  clearTimeout(timer);
  timer = null;
}
function schedule(delay = 850) {
  clearTimer();
  if (!connection || active) return;
  timer = setTimeout(() => { syncNow().catch(() => {}); }, delay);
}
async function run(mode, token, code, recovery = []) {
  if (!permitsLegacyWallet()) throw cancelled();
  if (active) throw new SyncError('Дождитесь окончания текущей синхронизации.');
  const previous = connection;
  const id = previous?.id || base64url(crypto.getRandomValues(new Uint8Array(16)));
  const job = { id, controller: new AbortController(), expected: previous, token, code, recovery, repoId: previous?.repoId };
  active = job;
  clearTimer();
  localChanged = false;
  job.promise = (async () => {
    try {
      const agreed = await exchange(job, mode);
      ensureCurrent(job);
      // Capture again after every network await has completed. Apply even matching durable
      // data, so that a previously interrupted local materialization can finish.
      const final = mergeLedgers(agreed, captureLedger());
      const updated = {
        id, code: job.code, token, repoId: job.repoId, lastSync: new Date().toISOString()
      };
      store(CONNECTION, updated);
      job.expected = updated;
      try {
        const applied = applyLedger(final);
        ensureCurrent(job);
        localChanged ||= canonicalLedger(applied) !== canonicalLedger(agreed);
      } catch (error) {
        if (sameConnection(readConnection(), updated)) {
          if (previous) store(CONNECTION, previous);
          else localStorage.removeItem(CONNECTION);
        }
        throw error;
      }
      connection = updated;
      try { clearPending(); } catch { /* The connection already contains the recovery code. */ }
      status(localChanged ? 'pending' : 'ok');
    } catch (error) {
      const safe = error instanceof SyncError ? error : new SyncError('Синхронизация не завершена. Проверьте хранилище и повторите попытку.');
      if (active === job) status(safe.phase, safe.message);
      throw safe;
    } finally {
      if (active === job) {
        active = null;
        if (connection && localChanged && phase === 'pending') schedule();
      }
    }
  })();
  status('syncing');
  await job.promise;
  return getSyncStatus();
}

export async function createSync(token) {
  const checkedToken = tokenInput(token);
  const started = generation;
  function start() {
    if (generation !== started) throw cancelled();
    if (connection || readConnection()) throw new SyncError('Устройство уже подключено к кошельку.');
    const recovery = pendingKeys().map(readStored).filter(item => isPairingCode(item?.code));
    return run('create', checkedToken, recovery[0]?.code || randomCode(), recovery);
  }
  if (!navigator.locks?.request) return start();
  return navigator.locks.request('kopeyka.sync.create.' + REPOSITORY, { ifAvailable: true }, lock => {
    if (!lock) throw new SyncError('Кошелёк уже создаётся в другой вкладке.');
    return start();
  });
}
export async function joinSync(token, code) {
  if (connection) throw new SyncError('Устройство уже подключено к кошельку.');
  return run('join', tokenInput(token), codeInput(code));
}
export async function syncNow() {
  if (!connection) throw new SyncError('Сначала подключите синхронизацию.');
  if (active) { await active.promise; return getSyncStatus(); }
  return run('sync', connection.token, connection.code);
}
export async function updateSyncToken(token) {
  const checkedToken = tokenInput(token);
  if (!connection) throw new SyncError('Сначала подключите синхронизацию.');
  if (active) {
    active.controller.abort();
    active = null;
  }
  return run('sync', checkedToken, connection.code);
}
export function disconnectSync() {
  generation++;
  clearTimer();
  if (active) { active.controller.abort(); active = null; }
  try { localStorage.removeItem(CONNECTION); clearPending(); }
  catch { throw storageError(); }
  connection = null;
  localChanged = false;
  status('off');
}

window.addEventListener('kopeyka:finance-changed', () => {
  if (!connection && !active) return;
  localChanged = true;
  if (!active && connection) { status('pending'); schedule(); }
});
window.addEventListener('storage', event => {
  if (event.key !== CONNECTION && event.key !== null) return;
  const next = readConnection();
  if (sameConnection(connection, next)) {
    if (next && next.lastSync !== connection.lastSync) {
      connection = next;
      if (!active && !localChanged) status('ok');
    }
    return;
  }
  if (active) { active.controller.abort(); active = null; }
  clearTimer();
  connection = next;
  localChanged = false;
  status(next ? 'pending' : 'off');
  if (next && !document.hidden) schedule();
});
window.addEventListener('online', () => { if (connection) schedule(150); });
window.addEventListener('focus', () => { if (connection && !document.hidden) schedule(400); });
document.addEventListener('visibilitychange', () => { if (connection && !document.hidden) schedule(400); });
setInterval(() => { if (connection && !document.hidden && phase !== 'error') schedule(150); }, 120000);
if (connection && !document.hidden) schedule(800);
