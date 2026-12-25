import { SUPABASE_KEY, SUPABASE_URL } from './account-config.js';
import { accountSelectionKey, activateAccount, activeAccountId, isAccountLocked, lockAccount } from './account-scope.js';
import { walletFetch } from './wallet-transport.js';

const STATE = 'kopeyka.account.auth.v1';
const NOTICE = 'kopeyka.account.confirmation.v1';
const METADATA = 'kopeyka_wallet_v1';
const PROFILE_SEED = 'kopeyka_profile_seed_v1';
const REDIRECT = 'https://nikolayemelyanovjr-droid.github.io/kopeyka/';
const MUTEX = 'kopeyka.account.auth-mutation.v1';
const REFRESH = 'token?grant_type=refresh_token';
const enc = new TextEncoder();
const safe = (text, code) => new AuthError(text, code);
class AuthError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
// Only this module creates AuthError, using local strings. Never show a
// transport exception, a server message or part of a token in the sync panel.
export function sessionErrorMessage(error) {
  return error instanceof AuthError ? error.message : 'Не удалось обновить вход в аккаунт.';
}
let refreshPromise;

function config() {
  let url;
  try { url = new URL(SUPABASE_URL); } catch { /* No published backend yet. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || !SUPABASE_KEY || typeof SUPABASE_KEY !== 'string') {
    throw safe('Сервис аккаунтов ещё не настроен. Локальный кошелёк доступен на устройстве.');
  }
  return url.origin;
}
function base64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function bytes(encoded, length) {
  if (typeof encoded !== 'string' || encoded.length !== Math.ceil(length * 4 / 3) || !/^[\w-]+$/.test(encoded)) throw new Error();
  const raw = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
  const out = Uint8Array.from(raw, c => c.charCodeAt(0));
  if (out.length !== length || base64(out) !== encoded) throw new Error();
  return out;
}
function random(length) { return crypto.getRandomValues(new Uint8Array(length)); }
function emailInput(value) {
  const email = String(value ?? '').trim().normalize('NFC').toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) throw safe('Введите адрес электронной почты.');
  return email;
}
function checkPassword(password, fresh) {
  if (typeof password !== 'string' || !password || enc.encode(password).length > 4096) throw safe('Введите пароль длиной до 4096 байт.');
  if (fresh && Array.from(password).length < 10) throw safe('Используйте не менее 10 символов в пароле.');
}
async function derive(email, password) {
  if (!globalThis.crypto?.subtle) throw safe('Для защищённого входа откройте приложение через HTTPS или в Android-версии.');
  const domain = 'kopeyka/account/v1|' + config() + '|' + email;
  const input = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const root = new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt: enc.encode(domain)
  }, input, 256));
  const hkdf = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits', 'deriveKey']);
  root.fill(0);
  function params(purpose, salt) {
    return { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('kopeyka/account/v1/' + purpose) };
  }
  const salt = enc.encode(domain);
  const authBytes = await crypto.subtle.deriveBits(params('auth-password', salt), hkdf, 256);
  const slot = await crypto.subtle.deriveBits(params('pending-slot-id', salt), hkdf, 128);
  return {
    authPassword: 'Kp1!' + base64(authBytes),
    pending: 'kopeyka_pending_' + base64(slot),
    aad: enc.encode(domain + '|wrapped-wallet-key'),
    wrapKey: ivSalt => crypto.subtle.deriveKey(params('wallet-key-wrap', ivSalt), hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  };
}
async function wrapKey(keys, dek) {
  const salt = random(16), iv = random(12);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: keys.aad }, await keys.wrapKey(salt), dek);
  return { v: 1, salt: base64(salt), iv: base64(iv), ciphertext: base64(ciphertext) };
}
function checkedName(value) {
  const name = String(value ?? '').normalize('NFC').trim();
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) throw safe('Проверьте имя профиля.');
  if ([...name].length > 60) throw safe('Имя может содержать до 60 символов.');
  return name;
}
async function profileCipher(dek, email, iv) {
  const key = await crypto.subtle.importKey('raw', dek, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const parameters = { name: 'AES-GCM', iv, additionalData: enc.encode('kopeyka/account/v1|' + config() + '|' + email + '|initial-display-name') };
  return { key, parameters };
}
async function sealName(dek, email, name) {
  const iv = random(12), { key, parameters } = await profileCipher(dek, email, iv);
  const encrypted = await crypto.subtle.encrypt(parameters, key, enc.encode(name));
  return { v: 1, iv: base64(iv), ciphertext: base64(encrypted) };
}
async function readName(metadata, email, code) {
  const box = metadata?.[PROFILE_SEED];
  if (box?.v !== 1 || typeof box.ciphertext !== 'string' || box.ciphertext.length > 342) return '';
  try {
    const { key, parameters } = await profileCipher(bytes(code.slice(4), 32), email, bytes(box.iv, 12));
    const ciphertext = bytes(box.ciphertext, Math.floor(box.ciphertext.length * .75));
    const plain = await crypto.subtle.decrypt(parameters, key, ciphertext);
    return checkedName(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch { return ''; } // Optional profile metadata must not lock financial records.
}
async function unwrap(user, keys) {
  const metadata = user?.user_metadata;
  for (const field of [METADATA, keys.pending]) {
    const box = metadata?.[field];
    if (box?.v !== 1) continue;
    try {
      const key = await keys.wrapKey(bytes(box.salt, 16));
      const dek = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: bytes(box.iv, 12), additionalData: keys.aad
      }, key, bytes(box.ciphertext, 48));
      if (dek.byteLength === 32) return { code: 'KP1-' + base64(dek), field };
    } catch { /* A staged envelope can remain after an interrupted password change. */ }
  }
  throw safe('Не удалось открыть ключ этого кошелька. Проверьте пароль и подключитесь снова.');
}
function read() {
  let s;
  try { s = JSON.parse(localStorage.getItem(STATE)); } catch { return null; }
  if (!s || s.v !== 1 || typeof s.uid !== 'string' || !s.uid || typeof s.email !== 'string' ||
      typeof s.sessionId !== 'string' || typeof s.accessToken !== 'string' || !s.accessToken ||
      typeof s.refreshToken !== 'string' || !s.refreshToken || !Number.isFinite(s.expiresAt) ||
      !/^KP1-[\w-]{43}$/.test(s.code)) return null;
  return s;
}
function publicState(s) {
  return s ? { uid: s.uid, email: s.email, name: s.name || '', accessToken: s.accessToken, code: s.code } : null;
}
export function getAccountAuth() {
  if (!activeAccountId || isAccountLocked()) return null;
  const state = read();
  return state?.uid === activeAccountId ? publicState(state) : null;
}
function selection() {
  try { return localStorage.getItem(accountSelectionKey); } catch { throw safe('Не удалось прочитать настройки аккаунта на устройстве.'); }
}
function stamp() {
  return { selection: selection(), session: read()?.sessionId ?? null };
}
function check(st) {
  if (selection() !== st.selection || (read()?.sessionId ?? null) !== st.session) throw safe('Аккаунт на устройстве изменился. Откройте раздел аккаунта ещё раз.');
}
function persist(s) {
  const prior = read();
  s.rotation = prior?.sessionId === s.sessionId ? (prior.rotation || 0) + 1 : 0;
  try { localStorage.setItem(STATE, JSON.stringify(s)); }
  catch (error) {
    if (error?.name === 'QuotaExceededError') throw safe('Не удалось сохранить вход. Проверьте свободное место, не очищая данные «Копейки».');
    throw safe('Не удалось записать данные входа в хранилище приложения.');
  }
}
function changed() { window.dispatchEvent(new Event('kopeyka:account-auth-changed')); }
function cleanReload() {
  // Hide the previous wallet before another tab or the back-forward cache can paint it.
  document.documentElement.style.visibility = 'hidden';
  document.body?.setAttribute('inert', '');
  location.reload();
}
function install(st, state) {
  check(st);
  const previous = read();
  persist(state);
  try { activateAccount(state.uid); }
  catch {
    if (previous) persist(previous);
    else localStorage.removeItem(STATE);
    throw safe('Не удалось открыть локальное хранилище аккаунта.');
  }
  cleanReload();
}
function authError(status, data) {
  switch (data?.error_code || data?.code || data?.error) {
    case 'email_address_not_authorized': return safe('Сервис пока отправляет письма только участникам проекта. Для регистрации с другим адресом владелец приложения должен подключить почтовый сервис.');
    case 'email_not_confirmed': return safe('Подтвердите адрес по ссылке из письма и выполните вход.', 'email_not_confirmed');
    case 'invalid_credentials': case 'invalid_grant': return safe('Проверьте адрес и пароль.');
    case 'user_already_exists': case 'email_exists': return safe('Этот адрес уже зарегистрирован. Выполните вход.');
    case 'weak_password': return safe('Сервис отклонил пароль. Укажите другой пароль.');
    case 'over_email_send_rate_limit': case 'over_request_rate_limit': return safe('Слишком много попыток. Попробуйте позже.');
    case 'signup_disabled': return safe('Регистрация сейчас отключена на сервере.');
    case 'session_not_found': case 'refresh_token_not_found': case 'refresh_token_already_used': case 'bad_jwt':
      return safe('Срок входа истёк. Войдите в аккаунт снова.');
    case 'reauthentication_needed': case 'reauthentication_not_valid': return safe('Сервер запрашивает повторное подтверждение входа перед сменой пароля.');
    case 'same_password': return safe('Новый пароль должен отличаться от текущего.');
  }
  if (status === 429) return safe('Слишком много запросов. Попробуйте позже.');
  if (status === 401 || status === 403) return safe('Не удалось подтвердить вход. Проверьте доступ к сервису аккаунтов.');
  return safe('Сервис аккаунтов не завершил запрос. Повторите попытку.');
}
async function request(path, { method = 'POST', body, token, keepalive = false } = {}) {
  const origin = config();
  const refreshing = path === REFRESH;
  const headers = { apikey: SUPABASE_KEY, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    // The Android wallet transport can renew an existing session, but never
    // receives a password or any other account management request.
    const send = refreshing ? walletFetch : fetch;
    const response = await send(origin + '/auth/v1/' + path, {
      method, headers, body: body && JSON.stringify(body), keepalive, credentials: 'omit',
      cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal
    });
    if (refreshing && !response.ok) {
      if (response.status === 429) throw safe('Слишком много попыток обновить вход. Повторите позже.');
      if ([400, 401, 403].includes(response.status)) throw safe('Сервер отклонил обновление входа. Проверьте сессию аккаунта.');
      throw safe('Сервис аккаунтов временно не может обновить вход. Повторите позже.');
    }
    let result = null;
    if (response.status !== 204) {
      try { result = await response.json(); }
      catch (error) {
        if (refreshing) {
          if (controller.signal.aborted || error?.name === 'AbortError') throw error;
          if (error?.name === 'SyntaxError') throw safe('Получен неполный или некорректный ответ при обновлении входа.');
          throw safe('Загрузка ответа при обновлении входа прервалась. Нажмите «Обновить».');
        }
      }
    }
    if (!response.ok) {
      // Resend uses the same acknowledgement for unknown and already verified addresses.
      const errorCode = result?.error_code || result?.code;
      if (path.startsWith('resend?') && ['user_not_found', 'email_not_found', 'email_exists', 'email_already_confirmed', 'user_already_confirmed'].includes(errorCode)) return null;
      throw authError(response.status, result);
    }
    return result;
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (refreshing && (controller.signal.aborted || error?.timeout || error?.name === 'AbortError')) {
      throw safe('Время ожидания ответа при обновлении входа истекло. Проверьте соединение и нажмите «Обновить».');
    }
    if (refreshing && error?.readingBody) throw safe('Загрузка ответа при обновлении входа прервалась. Нажмите «Обновить».');
    throw safe('Не удалось связаться с сервисом аккаунтов. Проверьте соединение.');
  } finally { clearTimeout(timer); }
}
async function signin(email, keys) {
  return request('token?grant_type=password', { body: { email, password: keys.authPassword } });
}
function session(reply, email, code, name, id) {
  const user = reply?.user;
  if (typeof user?.id !== 'string' || !user.id || user.id.length > 256 || typeof user.email !== 'string' ||
      typeof reply.access_token !== 'string' || !reply.access_token || typeof reply.refresh_token !== 'string' || !reply.refresh_token) {
    throw safe('Сервис вернул неполный ответ с данными входа.');
  }
  if (emailInput(user.email) !== email) throw safe('Ответ сервиса относится к другому аккаунту.');
  const expiresAt = reply.expires_at ? Number(reply.expires_at) * 1000 : Date.now() + Number(reply.expires_in) * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw safe('Срок входа недействителен. Проверьте дату и время на устройстве.');
  return {
    v: 1, uid: user.id, email, name,
    accessToken: reply.access_token, refreshToken: reply.refresh_token, expiresAt, code, sessionId: id || base64(random(16))
  };
}
async function guarded(work) {
  try { return await work(); }
  catch (error) {
    if (error instanceof AuthError) throw error;
    throw safe('Операция с аккаунтом не завершена. Проверьте настройки приложения и повторите попытку.');
  }
}

export function accountSignup(emailRaw, password, nameRaw) {
  return guarded(async () => {
    const st = stamp();
    const email = emailInput(emailRaw);
    checkPassword(password, true);
    const name = checkedName(nameRaw);
    const keys = await derive(email, password);
    const dek = random(32), box = await wrapKey(keys, dek), seed = await sealName(dek, email, name);
    dek.fill(0);
    check(st);
    const reply = await request('signup?redirect_to=' + encodeURIComponent(REDIRECT), {
      body: { email, password: keys.authPassword, data: { [PROFILE_SEED]: seed, [METADATA]: box } }
    });
    check(st);
    if (!reply?.access_token) {
      if (!reply?.id && !reply?.user?.id) throw safe('Сервис не подтвердил регистрацию.');
      return { confirmationRequired: true };
    }
    const { code } = await unwrap(reply.user, keys);
    install(st, session(reply, email, code, await readName(reply.user.user_metadata, email, code)));
    return { confirmationRequired: false };
  });
}
export function resendAccountConfirmation(emailRaw) {
  return guarded(async () => {
    const email = emailInput(emailRaw);
    await request('resend?redirect_to=' + encodeURIComponent(REDIRECT), { body: { type: 'signup', email } });
  });
}

export function accountLogin(emailRaw, password) {
  return guarded(async () => {
    const st = stamp(), email = emailInput(emailRaw);
    checkPassword(password, false);
    const keys = await derive(email, password);
    check(st);
    const reply = await signin(email, keys);
    const { code } = await unwrap(reply?.user, keys);
    install(st, session(reply, email, code, await readName(reply.user.user_metadata, email, code)));
  });
}

// Web Locks coordinates token rotation across tabs. IndexedDB read/write transactions
// supply the same exclusive lease on browsers without Web Locks.
function openMutexDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('kopeyka.account.mutex.v1', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('leases');
    r.onerror = () => reject(safe('Не удалось подготовить безопасное обновление входа.'));
    r.onsuccess = () => resolve(r.result);
  });
}
async function leaseLock(work) {
  const db = await openMutexDB();
  const owner = base64(random(16));
  function lease(remove = false) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('leases', 'readwrite'), store = tx.objectStore('leases');
      const r = store.get(MUTEX);
      let granted = false;
      r.onsuccess = () => {
        const value = r.result;
        if (remove) {
          if (value?.owner === owner) store.delete(MUTEX);
        } else if (!value || value.owner === owner || value.until < Date.now()) {
          store.put({ owner, until: Date.now() + 45000 }, MUTEX);
          granted = true;
        }
      };
      tx.oncomplete = () => resolve(granted);
      tx.onabort = tx.onerror = () => reject(safe('Не удалось согласовать вход между вкладками.'));
    });
  }
  let renew;
  try {
    const deadline = Date.now() + 50000;
    while (!await lease()) {
      if (Date.now() > deadline) throw safe('Другая вкладка обновляет аккаунт. Повторите попытку позже.');
      await new Promise(resolve => setTimeout(resolve, 220));
    }
    renew = setInterval(() => { lease().catch(() => {}); }, 10000);
    return await work();
  } finally {
    clearInterval(renew);
    try { await lease(true); } finally { db.close(); }
  }
}
function exclusive(work) {
  return navigator.locks?.request ? navigator.locks.request(MUTEX, work) : leaseLock(work);
}
// A renderer can acquire a Web Lock before its localStorage mirror sees the
// previous holder's write. Store only a non-secret rotation number in IndexedDB
// and wait for the real credential to catch up before redeeming another token.
async function rotationBarrier(updated) {
  const db = await openMutexDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('leases', updated ? 'readwrite' : 'readonly');
      const store = tx.objectStore('leases');
      const r = updated
        ? store.put({ id: updated.sessionId, rotation: updated.rotation }, 'rotation')
        : store.get('rotation');
      tx.oncomplete = () => resolve(r.result);
      tx.onabort = tx.onerror = () => reject(safe('Не удалось согласовать обновление входа между вкладками.'));
    });
  } finally { db.close(); }
}
async function persistRotation(state) {
  persist(state);
  await rotationBarrier(state);
  changed();
}
async function currentRotation(st) {
  const latest = await rotationBarrier();
  const until = Date.now() + 2000;
  for (;;) {
    check(st);
    const current = read();
    if (latest?.id !== current.sessionId || latest.rotation <= (current.rotation || 0)) return current;
    if (Date.now() >= until) throw safe('Вход обновлён в другой вкладке. Повторите запрос.');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}
export function ensureAccountSession(force = false) {
  return guarded(async () => {
    const auth = getAccountAuth();
    if (!auth) throw safe('Войдите в аккаунт.');
    const start = read(), st = stamp();
    if (!force && start.expiresAt > Date.now() + 60000) return auth;
    if (!refreshPromise) {
      refreshPromise = exclusive(async () => {
        check(st);
        const s = await currentRotation(st);
        // Another tab may already have redeemed this one-use refresh token.
        if (s.accessToken !== start.accessToken && s.expiresAt > Date.now() + 5000) return publicState(s);
        if (!force && s.expiresAt > Date.now() + 60000) return publicState(s);
        const reply = await request(REFRESH, { body: { refresh_token: s.refreshToken } });
        check(st);
        const updated = session(reply, s.email, s.code, s.name || '', s.sessionId);
        if (updated.uid !== s.uid) throw safe('Ответ сервиса относится к другому аккаунту.');
        if (read()?.refreshToken !== s.refreshToken) throw safe('Вход изменился в другой вкладке. Повторите запрос.');
        await persistRotation(updated);
        check(st);
        return publicState(updated);
      }).finally(() => { refreshPromise = null; });
    }
    return refreshPromise;
  });
}
export function accountChangePassword(currentPassword, newPassword) {
  return guarded(async () => {
    const initial = getAccountAuth(), st = stamp();
    if (!initial) throw safe('Войдите в аккаунт.');
    checkPassword(currentPassword, false);
    checkPassword(newPassword, true);
    if (currentPassword === newPassword) throw safe('Новый пароль должен отличаться от текущего.');
    return exclusive(async () => {
      check(st);
      const oldKeys = await derive(initial.email, currentPassword);
      const oldLogin = await signin(initial.email, oldKeys);
      const opened = await unwrap(oldLogin?.user, oldKeys);
      if (oldLogin.user.id !== initial.uid || opened.code !== initial.code) throw safe('Не удалось подтвердить ключ текущего кошелька.');
      check(st);
      await currentRotation(st);
      await persistRotation(session(oldLogin, initial.email, opened.code, initial.name, st.session));
      const nextKeys = await derive(initial.email, newPassword);
      const raw = bytes(opened.code.slice(4), 32);
      const nextBox = await wrapKey(nextKeys, raw);
      raw.fill(0);
      check(st);
      // A durable, password-specific slot also survives a lost response or another
      // device changing its password. The current wrap stays valid until the update.
      const staged = await request('user', {
        method: 'PUT', token: oldLogin.access_token, body: { data: {
          [oldKeys.pending]: oldLogin.user.user_metadata[opened.field], [nextKeys.pending]: nextBox
        } }
      });
      if ((await unwrap(staged, nextKeys)).code !== initial.code) throw safe('Не удалось проверить новый ключ. Пароль остаётся прежним.');
      check(st);
      let updateError;
      try {
        await request('user', { method: 'PUT', token: oldLogin.access_token,
          body: { password: nextKeys.authPassword, data: { [METADATA]: nextBox } } });
      } catch (error) { updateError = error; }
      check(st);
      // Verify a fresh login even if the change response was lost. Never create a
      // replacement wallet and never erase a pending wrap until verification succeeds.
      let verified;
      try { verified = await signin(initial.email, nextKeys); }
      catch {
        if (updateError) throw safe('Смена пароля не подтверждена. Попробуйте войти с новым паролем, а затем с прежним.');
        throw safe('Не удалось проверить новый вход. Войдите с новым паролем при восстановлении соединения.');
      }
      const unlocked = await unwrap(verified?.user, nextKeys);
      if (verified.user.id !== initial.uid || unlocked.code !== initial.code) throw safe('Не удалось подтвердить доступ к прежнему кошельку.');
      check(st);
      const updated = session(verified, initial.email, unlocked.code, initial.name, st.session);
      await persistRotation(updated);
      check(st);
      if (unlocked.field === METADATA) {
        try {
          await request('user', { method: 'PUT', token: updated.accessToken,
            body: { data: { [nextKeys.pending]: null, [oldKeys.pending]: null } } });
        } catch { /* The same encrypted key remains recoverable using either matching slot. */ }
      }
      return publicState(updated);
    });
  });
}
export function accountLogout() {
  return guarded(async () => {
    const s = read();
    lockAccount();
    try { localStorage.removeItem(STATE); }
    finally {
      if (s?.accessToken) request('logout?scope=local', { token: s.accessToken, keepalive: true }).catch(() => {});
      cleanReload();
    }
  });
}

function clearCallback() {
  const url = new URL(location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const names = ['access_token','refresh_token','provider_token','provider_refresh_token','token_hash','token','code','error','error_code','error_description'];
  const has = key => fragment.has(key) || url.searchParams.has(key);
  if (!names.some(has)) return;
  const failed = has('error') || has('error_code') || has('error_description');
  for (const key of [...names, 'type', 'expires_in', 'expires_at', 'token_type']) url.searchParams.delete(key);
  url.hash = 'account';
  history.replaceState(null, '', url.pathname + url.search + url.hash);
  try { sessionStorage.setItem(NOTICE, failed ? 'error' : 'confirmed'); } catch { /* Manual password login remains available. */ }
}
export function takeAccountNotice() {
  try {
    const result = sessionStorage.getItem(NOTICE);
    sessionStorage.removeItem(NOTICE);
    return result === 'error' ? 'Не удалось подтвердить адрес по этой ссылке. Проверьте последнее письмо.'
      : result === 'confirmed' ? 'Ссылка открыта. Войдите в аккаунт со своим паролем.' : '';
  } catch { return ''; }
}
clearCallback();
let pageSelection = null;
try { pageSelection = selection(); } catch { /* The guest screen can still render a storage error. */ }
function outdated() {
  try { return selection() !== pageSelection || Boolean(activeAccountId && !getAccountAuth()); }
  catch { return Boolean(activeAccountId); }
}
if (activeAccountId && !getAccountAuth()) {
  lockAccount();
  cleanReload();
}
window.addEventListener('storage', e => {
  if (e.key !== STATE && e.key !== accountSelectionKey && e.key !== null) return;
  if (outdated()) cleanReload();
  else if (e.key === STATE || e.key === null) changed();
});
window.addEventListener('pagehide', e => {
  if (e.persisted && activeAccountId) document.documentElement.style.visibility = 'hidden';
});
window.addEventListener('pageshow', e => {
  if (!e.persisted) return;
  if (outdated()) cleanReload();
  else document.documentElement.style.visibility = '';
});
