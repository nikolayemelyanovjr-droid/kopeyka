import { getAccountAuth, ensureAccountSession } from './account-auth.js';
import { SUPABASE_URL, SUPABASE_KEY } from './account-config.js';
import { activeAccountId, isCurrentWalletScope, walletStorage, logicalStorageKey, accountSelectionKey } from './account-scope.js';
import { getAccountName } from './account-sync.js';
import { captureLedger, validateLedger, mergeLedgers } from './sync-ledger.js';
import { customCategoryAppearance, getCategoryById, isFamilyTransfer } from './finance.js';
import { createFamilyRealtime } from './family-realtime.js?v=13';
import { walletFetch } from './wallet-transport.js';
import { uploadEncryptedSlices, unconfirmedSlice } from './wallet-upload.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const revOK = value => Number.isSafeInteger(value) && value >= 0;
const corrupt = () => new Error('Не удалось проверить защищённые данные семьи.');
const switched = () => new Error('Аккаунт изменился. Откройте приложение заново.');
const offline = () => new Error('Устройство не в сети. Семейный бюджет обновится после подключения.');
const unreachable = timedOut => new Error(timedOut
  ? 'Сервис семейного бюджета не ответил вовремя. Приложение повторит проверку.'
  : 'Не удалось получить ответ от сервиса семейного бюджета. Приложение повторит проверку.');
const empty = () => ({ group: null, members: [], transactions: [], transfers: [], archivedTransfers: [] });
const readMethods = new Set(['family_head', 'family_state', 'family_state_part', 'family_state_slice', 'family_transfers', 'family_member_transfers']);
const transferReads = new Set(['family_transfers', 'family_member_transfers']);
const ANDROID = globalThis.location?.origin === 'https://appassets.androidplatform.net';
const PART_SIZE = 8192;
const MAX_STATE_LENGTH = PART_SIZE * 8192;
const disconnected = () => !ANDROID && navigator.onLine === false;
let preferParts = ANDROID;
let downloadSize = ANDROID ? 2048 : PART_SIZE;
const smallerSlice = Symbol('smallerSlice');
const partsUnavailable = new Error('Сервис семьи не поддерживает передачу по частям.');
const retryInParts = new Error('Не удалось получить семейные данные целиком.');
const signal = 'kopeyka.family.cache-generation.v1';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const moneyLimit = 99999999999900;
const validDay = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date.slice(0, 4) !== '0000' && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
const events = () => window.dispatchEvent(new Event('kopeyka:family-changed'));
let view = empty(), personal = [], phase = 'idle', errorText = '', head = null;
let lastVerifiedAt = 0, lastReceiptsAt = 0;
let currentStep = '';
function step(label) {
  currentStep = label;
  if (phase === 'syncing') window.dispatchEvent(new CustomEvent('kopeyka:family-progress', { detail: label }));
}
let ownProjection = null, previewTimer;
let ready = false, bound = null, force = true, dirty = true, timer, due = Infinity, tail = Promise.resolve(), refresh = null;
let refreshAgain = false;

function account() {
  if (!activeAccountId || !isCurrentWalletScope()) return null;
  const a = getAccountAuth();
  return a?.uid === activeAccountId && a.code ? a : null;
}
function guard(ctx) {
  const a = account();
  if (!a || a.uid !== ctx.uid || a.code !== ctx.code) throw switched();
  return a;
}
function context() { const ctx = account(); if (!ctx) throw switched(); return ctx; }
function setStatus(phaseNext, errorNext = '') {
  if (phase === phaseNext && errorText === errorNext) return;
  phase = phaseNext; errorText = errorNext; events();
}
function updateView(next, rows) {
  if (same(view, next) && same(rows, personal)) return;
  view = next; personal = rows; events();
}
function b64(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 24576) raw += String.fromCharCode(...bytes.subarray(i, i + 24576));
  return btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function bytes(raw, max) {
  if (typeof raw !== 'string' || raw.length > max || !/^[A-Za-z0-9_-]+$/.test(raw)) throw corrupt();
  const result = Uint8Array.from(atob(raw.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  if (b64(result) !== raw) throw corrupt();
  return result;
}
async function keyFor(raw) {
  const decoded = bytes(raw, 43);
  if (decoded.length !== 32) throw corrupt();
  return crypto.subtle.importKey('raw', decoded, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function ownKey(ctx) { return keyFor(ctx.code.replace(/^KP1-/, '')); }
function aad(label) { return encoder.encode('kopeyka:family:v1:' + label); }
async function seal(key, label, value, limit) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify(value));
  if (limit && (plaintext.length + 16) * 4 / 3 > limit) throw new Error('Семейный бюджет превышает допустимый размер.');
  const result = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(label) }, key, plaintext);
  return { v: 1, alg: 'A256GCM', iv: b64(iv), ciphertext: b64(new Uint8Array(result)) };
}
async function open(key, label, envelope, limit) {
  try {
    if (envelope?.v !== 1 || envelope.alg !== 'A256GCM') throw corrupt();
    const iv = bytes(envelope.iv, 16); if (iv.length !== 12) throw corrupt();
    const result = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(label) }, key, bytes(envelope.ciphertext, limit));
    return JSON.parse(decoder.decode(result));
  } catch { throw corrupt(); }
}
const wrapLabel = (gid, uid) => `key:${gid}:${uid}`;
const projectLabel = (gid, uid, rev) => `projection:${gid}:${uid}:${rev}`;
const nonce = () => b64(crypto.getRandomValues(new Uint8Array(32)));
function alias(value, fallback) {
  const name = typeof value === 'string' ? [...value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, 60).join('') : '';
  return name && !name.includes('@') ? name : fallback;
}
const profileLabel = (gid, rev) => `profile:${gid}:${rev}`;
function profileFields(name, description = '') {
  if (typeof name !== 'string' || typeof description !== 'string') throw new Error('Проверьте название и описание семьи.');
  name = name.normalize('NFC').trim();
  description = description.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  if (!name || [...name].length > 60 || /[\p{Cc}]/u.test(name)) throw new Error('Введите название семьи длиной от 1 до 60 символов.');
  if ([...description].length > 240 || /[\p{Cc}]/u.test(description.replaceAll('\n', ''))) throw new Error('Описание может содержать до 240 символов.');
  return { name, description };
}
function profileRevision(raw) {
  // Before the profile migration family_state returned neither field.
  if (raw.profile_rev === undefined && raw.profile_data === undefined && raw.creator_id === undefined) return 0;
  if (!uuid(raw.creator_id) || !revOK(raw.profile_rev) || (raw.profile_rev === 0 ? raw.profile_data !== null : !raw.profile_data)) throw corrupt();
  return raw.profile_rev;
}
async function readProfile(raw, key) {
  const rev = profileRevision(raw);
  if (!rev) return null;
  const data = await open(key, profileLabel(raw.family_id, rev), raw.profile_data, 16384);
  if (data?.v !== 1 || typeof data.description !== 'string') throw corrupt();
  const fields = profileFields(data.name, data.description);
  if (fields.name !== data.name || fields.description !== data.description) throw corrupt();
  return { ...fields, profileRevision: rev };
}
const profileError = (code, message) => Object.assign(new Error(message), { code });
const conflict = () => profileError('FAMILY_PROFILE_CONFLICT', 'Профиль семьи уже изменён. Сверьте данные и сохраните ещё раз.');
const forbidden = () => profileError('FAMILY_PROFILE_FORBIDDEN', 'Изменять профиль может создатель, пока он состоит в этой семье.');
async function writeProfile(ctx, raw, key, wrapper, fields) {
  if (raw.creator_id !== ctx.uid) throw forbidden();
  const rev = profileRevision(raw);
  const box = await seal(key, profileLabel(raw.family_id, rev + 1), { v: 1, ...fields }, 16384);
  // The original creator's v1.9 devices give the wrapper's label precedence.
  // Rewrap the *same* family key and pseudonym in the same profile CAS.
  const wrapped = await seal(await ownKey(ctx), wrapLabel(raw.family_id, ctx.uid), { ...wrapper, label: fields.name }, 16384);
  const saved = await rpc(ctx, 'family_update_profile', { p_family: raw.family_id, p_expected: rev, p_data: box, p_wrapped_key: wrapped });
  if (saved !== 0 && saved !== rev + 1) throw corrupt();
  return saved;
}
const fallbackName = id => 'Участник ' + id.slice(0, 4);
async function wrapping(ctx, gid, key, label) {
  return seal(await ownKey(ctx), wrapLabel(gid, ctx.uid), { v: 1, key, label, alias: alias(getAccountName(), fallbackName(ctx.uid)) }, 16384);
}
async function inviteToken(key, family, seed) {
  const mac = await crypto.subtle.importKey('raw', bytes(key, 43), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', mac, aad(`invitation:${family}:${seed}`))));
}
function parseCode(input) {
  let code = String(input || '').trim();
  if (code.includes('#')) {
    const [, fragment] = code.split('#');
    if (!fragment?.startsWith('family?')) throw new Error('Проверьте ссылку приглашения.');
    code = new URLSearchParams(fragment.slice(7)).get('invite') || '';
  }
  const [v, gid, seed, key, ...extra] = code.split('.');
  if (v !== 'KF1' || extra.length || !uuid(gid) || !/^[A-Za-z0-9_-]{43}$/.test(seed) || !/^[A-Za-z0-9_-]{43}$/.test(key) || bytes(seed,43).length !== 32 || bytes(key,43).length !== 32) throw new Error('Проверьте код приглашения.');
  return { gid, seed, key };
}
async function rpc(ctx, name, args = {}, splitOnFailure = false) {
  const service = new URL(SUPABASE_URL);
  if (service.protocol !== 'https:' || service.username || service.password || service.origin + '/' !== service.href || !SUPABASE_KEY) throw new Error('Сервис аккаунтов ещё не настроен.');
  const slice = name === 'family_state_slice';
  const writeSlice = name === 'family_publish_slice';
  const part = slice || writeSlice || name === 'family_state_part' || name === 'family_publish_part';
  const read = readMethods.has(name);
  // Keep the entire Android sync on the same HTTPS stack. A WebView timeout
  // fetching even one small receipt page used to block the rest of the exchange.
  const native = part || name === 'family_head' || transferReads.has(name) ||
    (name === 'family_publish' && args.p_data.ciphertext.length <= PART_SIZE);
  let renewed = false, refreshAuth = false, networkRetry = false;
  for (;;) {
    guard(ctx);
    const session = await ensureAccountSession(refreshAuth); refreshAuth = false; guard(ctx);
    if (session?.uid !== ctx.uid || !session.accessToken) throw switched();
    const deadline = transferReads.has(name) || name === 'family_head' ? 5000 : splitOnFailure || slice ? 10000 : 20000;
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), deadline);
    try {
      const url = service.origin + '/rest/v1/rpc/' + name;
      const options = { method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal,
        headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + session.accessToken, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(args) };
      const response = native ? await walletFetch(url, options, read && networkRetry) : await fetch(url, options);
      guard(ctx);
      if (response.status === 401 && !renewed) { renewed = true; refreshAuth = guard(ctx).accessToken === session.accessToken; continue; }
      if (!response.ok) {
        if (writeSlice && response.status === 404) throw new Error('Сервер не поддерживает отправку малыми частями.');
        if (writeSlice && [408,500,502,503,504].includes(response.status)) return unconfirmedSlice;
        if (part && response.status === 404) throw partsUnavailable;
        if ([408,413,500,502,503,504].includes(response.status)) {
          if (splitOnFailure) throw retryInParts;
          if (name === 'family_publish' && args.p_data?.ciphertext?.length > PART_SIZE) preferParts = true;
          if (read) throw new TypeError('Family read interrupted');
          throw unreachable(true);
        }
        if (response.status === 401) throw new Error('Сессия истекла. Войдите в аккаунт ещё раз.');
        if (name === 'family_update_profile' && response.status === 403) throw forbidden();
        if (name === 'family_join') throw new Error('Приглашение недействительно, уже использовано или срок истёк.');
        if (name === 'family_transfer') throw new Error('Перевод не подтверждён. Проверьте участников, сумму и историю.');
        throw new Error('Действие недоступно. Обновите семейный бюджет и проверьте свои права.');
      }
      const text = await response.text();
      guard(ctx);
      if (native && text.length > 12288) throw corrupt();
      return JSON.parse(text);
    } catch (e) {
      guard(ctx);
      if (e instanceof TypeError || e instanceof SyntaxError || e.name === 'AbortError' || controller.signal.aborted) {
        if (writeSlice) return unconfirmedSlice;
        if (splitOnFailure) throw retryInParts;
        if (slice && args.p_size > 1024) return smallerSlice;
        if (name === 'family_publish' && args.p_data?.ciphertext?.length > PART_SIZE) preferParts = true;
        if (read && !networkRetry && !disconnected()) {
          networkRetry = true;
          await new Promise(resolve => setTimeout(resolve, 350));
          continue;
        }
        if (transferReads.has(name)) throw Object.assign(unreachable(controller.signal.aborted), { code: 'RECEIPTS_UNAVAILABLE' });
        if (navigator.onLine === false) throw offline();
        if (part) throw new Error((read ? 'Загрузка' : 'Отправка') + ' семейных данных прервалась на части ' +
          (args.p_index + 1) + '. Приложение повторит проверку.');
        throw unreachable(e.name === 'AbortError');
      }
      throw e;
    } finally { clearTimeout(timeout); }
  }
}

// Never combine pages belonging to different families or revisions. The server
// checks current membership on every call; only a complete state is decrypted.
async function readFamilyState(ctx) {
  step('Загружаем семейный бюджет');
  if (!preferParts) {
    try { return await rpc(ctx, 'family_state', {}, true); }
    catch (error) { if (error !== retryInParts) throw error; }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    let first;
    const pieces = [];
    for (let offset = 0; offset < MAX_STATE_LENGTH;) {
      const size = downloadSize, index = offset / size;
      const slice = size < PART_SIZE;
      if (first) step('Загружаем бюджет · ' + (index + 1) + ' из ' + Math.ceil(first.total / size));
      else if (size === 1024) step('Повторяем загрузку бюджета меньшими частями');
      let page;
      try {
        const args = { p_family: first?.family_id ?? null, p_expected: first?.rev ?? 0, p_index: index };
        page = slice ? await rpc(ctx, 'family_state_slice', { ...args, p_size: size })
          : await rpc(ctx, 'family_state_part', args);
      } catch (error) {
        if (error !== partsUnavailable) throw error;
        if (slice) {
          downloadSize = PART_SIZE;
          if (first) break;
          continue;
        }
        preferParts = false;
        return rpc(ctx, 'family_state');
      }
      guard(ctx);
      if (page === smallerSlice) {
        downloadSize = 1024;
        continue;
      }
      if (page === null) return null;
      if (!uuid(page?.family_id) || !revOK(page.rev) || !page.rev) throw corrupt();
      if (first && (page.family_id !== first.family_id || page.rev !== first.rev)) break;
      first ??= page;
      if (!Number.isSafeInteger(page.total) || page.total < 1 || page.total > MAX_STATE_LENGTH ||
          first.total !== page.total || typeof page.part !== 'string' ||
          page.part.length !== Math.min(size, first.total - offset)) throw corrupt();
      pieces.push(page.part);
      offset += page.part.length;
      if (offset === first.total) {
        let raw;
        try { raw = JSON.parse(pieces.join('')); } catch { throw corrupt(); }
        if (raw?.family_id !== first.family_id || raw.rev !== first.rev) throw corrupt();
        preferParts = true;
        return raw;
      }
    }
  }
  throw new Error('Семейный бюджет менялся во время загрузки. Повторите обновление.');
}

// Only the already encrypted, filtered projection is split. In particular a
// transfer command never enters this path. An ambiguous write waits for a new read.
async function publishProjection(ctx, gid, expected, box) {
  if (ANDROID) {
    return uploadEncryptedSlices(box, expected, {
      send: args => rpc(ctx, 'family_publish_slice', { p_family: gid, ...args }),
      readBack: async () => {
        const raw = await readFamilyState(ctx);
        guard(ctx);
        if (raw?.family_id !== gid) throw switched();
        checkFamily(raw, ctx.uid);
        return raw.members.find(m => m.uid === ctx.uid);
      },
      progress: label => { guard(ctx); step(label); },
      failure: message => new Error(message)
    });
  }
  const { iv, ciphertext } = box;
  step('Отправляем операции семьи');
  if (!preferParts || ciphertext.length <= PART_SIZE) {
    return rpc(ctx, 'family_publish', { p_family: gid, p_expected: expected, p_data: box });
  }
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(ciphertext));
  const digest = Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
  for (let start = 0; start < ciphertext.length; start += PART_SIZE) {
    step('Отправляем операции · ' + (start / PART_SIZE + 1) + ' из ' + Math.ceil(ciphertext.length / PART_SIZE));
    const saved = await rpc(ctx, 'family_publish_part', {
      p_family: gid, p_expected: expected, p_iv: iv, p_digest: digest, p_index: start / PART_SIZE,
      p_total: ciphertext.length, p_chunk: ciphertext.slice(start, start + PART_SIZE)
    });
    guard(ctx);
    if (saved === 0 || start + PART_SIZE >= ciphertext.length) return saved;
    if (saved !== -1) throw corrupt();
  }
  throw corrupt();
}

// Only the shareable projection is ever encrypted with a group key. A member can
// decrypt this document, so private notes and unused personal categories are stripped first.
function projectionLedger(ledger) {
  const entries = Object.create(null), categories = Object.create(null);
  for (const [id, version] of Object.entries(ledger.entries)) {
    if (id.startsWith('demo-') || isFamilyTransfer(version.value)) continue;
    const source = version.value;
    let value = null;
    if (source) {
      const { type, amount, category, date, time } = source;
      value = { id, type, amount, category, date, time, note: source.shareFamilyNote === true ? source.note : '' };
      if (source.shareFamilyNote === true) value.shareFamilyNote = true;
      if (ledger.categories[category]) categories[category] = ledger.categories[category];
    }
    entries[id] = { n: version.n, writer: version.writer, value };
  }
  return validateLedger({ v: 1, entries, categories });
}
function checkMoves(rows, uid, gid) {
  if (!Array.isArray(rows)) throw corrupt();
  const ids = new Set();
  for (const r of rows) {
    if (!r || ![r.id,r.family_id,r.sender_id,r.recipient_id].every(uuid) || r.sender_id === r.recipient_id ||
      (gid ? r.family_id !== gid : r.sender_id !== uid && r.recipient_id !== uid) || !validDay(r.date) ||
      !Number.isSafeInteger(r.amount_minor) || r.amount_minor < 1 || r.amount_minor > moneyLimit || ids.has(r.id)) throw corrupt();
    ids.add(r.id);
  }
  return rows;
}
async function readMoves(ctx, gid = '') {
  const all = [], pageSize = 24;
  let cursor;
  for (;;) {
    const args = { p_limit: pageSize };
    if (gid) args.p_family = gid;
    if (cursor) { args.p_before_date = cursor.date; args.p_before_id = cursor.id; }
    const page = checkMoves(await rpc(ctx, gid ? 'family_member_transfers' : 'family_transfers', args), ctx.uid, gid);
    if (page.length > pageSize || (cursor && page[0] && (page[0].date > cursor.date || page[0].date === cursor.date && page[0].id >= cursor.id))) throw corrupt();
    all.push(...page);
    if (page.length < pageSize) return checkMoves(all, ctx.uid, gid);
    cursor = page.at(-1);
  }
}
function dayTotals(moves, gid, uid) {
  const amounts = new Map();
  for (const move of moves) {
    if (move.family_id === gid) continue;
    const type = move.sender_id === uid ? 'expense' : 'income';
    const key = move.date + ':' + type;
    const sum = (amounts.get(key) || 0) + move.amount_minor;
    if (!Number.isSafeInteger(sum)) throw corrupt();
    amounts.set(key, sum);
  }
  return [...amounts.keys()].sort().map(key => { const [date, type] = key.split(':'); return { date, type, minor: amounts.get(key) }; });
}
async function availableMoves(ctx, gid) {
  step(gid ? 'Проверяем переводы семьи' : 'Проверяем личные переводы');
  try { return await readMoves(ctx, gid); }
  catch (error) {
    guard(ctx);
    // Permission, account and validation errors must never be treated as an empty page.
    if (error.code !== 'RECEIPTS_UNAVAILABLE') throw error;
    return null;
  }
}
function readProjection(raw) {
  if (raw?.v !== 1 || typeof raw.alias !== 'string' || typeof raw.label !== 'string' || !Array.isArray(raw.archive)) throw corrupt();
  const archive = raw.archive.map(item => {
    if (!item || !validDay(item.date) || !['expense', 'income'].includes(item.type) || !Number.isSafeInteger(item.minor) || item.minor <= 0) throw corrupt();
    return { date: item.date, type: item.type, minor: item.minor };
  });
  return { v: 1, alias: alias(raw.alias, ''), label: alias(raw.label, ''), ledger: projectionLedger(validateLedger(raw.ledger)), archive };
}
function format(group, members, moves) {
  const next = empty(); next.group = group;
  const owner = group.ownerId;
  for (const { uid, doc } of members) {
    next.members.push({ id: uid, name: doc?.alias || fallbackName(uid), role: uid === owner ? 'owner' : 'member' });
    if (!doc) continue;
    for (const { value } of Object.values(doc.ledger.entries)) {
      if (!value) continue;
      const custom = doc.ledger.categories[value.category];
      const cat = custom ? customCategoryAppearance(value.type, custom.name) : getCategoryById(value.category);
      next.transactions.push({ id: value.id, ownerId: uid, type: value.type, amount: value.amount, date: value.date, time: value.time,
        category: value.category, categoryName: custom?.name || cat?.name || 'Другое', categoryColor: cat?.color || '#aaa0cc',
        categoryIcon: cat?.icon || (value.type === 'expense' ? 'tag' : 'banknote'), note: value.shareFamilyNote === true ? value.note : '', hidden: value.shareFamilyNote !== true });
    }
    for (const entry of doc.archive) next.archivedTransfers.push({ ownerId: uid, date: entry.date, type: entry.type, amount: entry.minor / 100 });
  }
  next.transfers = moves.map(r => ({ id: r.id, fromId: r.sender_id, toId: r.recipient_id, amount: r.amount_minor / 100, date: r.date, time: '00:00' }));
  return next;
}
function clone(x) { return JSON.parse(JSON.stringify(x)); }
export function getFamilyState() {
  const ctx = account();
  const accessible = ctx && bound === ctx.code;
  return { uid: ctx?.uid || null, phase: accessible ? phase : 'idle', error: accessible ? errorText : '',
    progress: accessible && phase === 'syncing' ? currentStep : '',
    lastVerifiedAt: accessible ? lastVerifiedAt : 0, ...clone(accessible ? view : empty()) };
}
export function getPersonalTransferFreshness() {
  const ctx = account(); return ctx && bound === ctx.code ? { verifiedAt: lastReceiptsAt } : null;
}
export function getPersonalTransferRows() {
  const ctx = account(); if (!ctx || bound !== ctx.code) return [];
  const names = new Map(view.members.map(m => [m.id, m.name]));
  return personal.map(r => {
    const sent = r.sender_id === ctx.uid, type = sent ? 'expense' : 'income';
    const from = names.get(r.sender_id) || 'участника семьи', to = names.get(r.recipient_id) || 'участника семьи';
    return { id: 'transfer-' + r.id, transfer: true, type, category: 'family-transfer-' + type, amount: r.amount_minor / 100,
      date: r.date, time: '00:00', note: sent ? 'Перевод для ' + to : 'Перевод от ' + from, fromName: from, toName: to };
  });
}

// IndexedDB keeps large offline snapshots out of the web storage quota. The only
// cache payloads on disk are AES-GCM ciphertext under this signed-in account's key.
let dbPromise;
function db() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('kopeyka-private-families', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('cache');
    req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbPromise = null; }; resolve(db); };
    req.onerror = req.onblocked = () => { dbPromise = null; reject(new Error('Хранилище семейного бюджета недоступно.')); };
  });
  return dbPromise;
}
async function cache(ctx, value, generation, slot = ctx.uid) {
  const store = await db(); guard(ctx);
  return new Promise((resolve, reject) => {
    const tx = store.transaction('cache', value === undefined ? 'readonly' : 'readwrite');
    const records = tx.objectStore('cache'); let result;
    const get = records.get(slot);
    get.onsuccess = () => {
      try {
        guard(ctx); result = get.result;
        if (value === undefined || walletStorage.getItem(signal) !== generation) return;
        if (value === null) records.delete(slot);
        else if (!(result?.generation === generation && result?.gid === value.gid && result.rev > value.rev)) records.put(value, slot);
      } catch { tx.abort(); }
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(new Error('Не удалось сохранить семейный бюджет на устройстве.'));
  });
}
const generation = () => walletStorage.getItem(signal);
async function invalidate(ctx) {
  guard(ctx);
  head = null; ownProjection = null; lastCached = ''; lastVerifiedAt = 0; updateView(empty(), personal);
  try { walletStorage.setItem(signal, crypto.randomUUID()); } catch { /* IndexedDB is independent of the web storage quota. */ }
  const gen = generation();
  // Even if connectivity disappears immediately after a confirmed leave, keep
  // the account's own transfer receipts available on its next offline launch.
  try { await save(ctx, empty(), personal, null, gen); }
  catch { await cache(ctx, null, gen).catch(() => {}); }
  guard(ctx);
}
async function hydrate(ctx) {
  const gen = generation(), row = await cache(ctx); guard(ctx);
  if (!row || row.generation !== gen) return;
  const data = await open(await ownKey(ctx), 'cache:' + ctx.uid, row.box, Number.MAX_SAFE_INTEGER); guard(ctx);
  if (generation() !== gen) return;
  if (data?.v !== 1 || !data.view || !Array.isArray(data.view.members) || !Array.isArray(data.view.transactions) || !Array.isArray(data.view.transfers) || !Array.isArray(data.view.archivedTransfers)) throw corrupt();
  const group = data.view.group;
  if (group) {
    group.creatorId ??= null;
    group.description ??= '';
    group.profileRevision ??= 0;
    // A v1.9 tab may have replaced the shared offline view with its older schema.
    // Recover the independent verified profile only for this active membership.
    const cached = await cache(ctx, undefined, gen, ctx.uid + '/profile'); guard(ctx);
    if (cached?.generation === gen && cached.gid === group.id && cached.rev >= group.profileRevision) {
      const restored = await open(await ownKey(ctx), 'cached-profile:' + ctx.uid + ':' + group.id + ':' + cached.rev, cached.box, 16384);
      if (!uuid(restored.creatorId)) throw corrupt();
      Object.assign(group, profileFields(restored.name, restored.description), { creatorId: restored.creatorId, profileRevision: cached.rev });
    }
  }
  guard(ctx); if (generation() !== gen) return;
  ownProjection = data.ownProjection ? projectionLedger(validateLedger(data.ownProjection)) : null;
  const verifiedAt = value => Number.isSafeInteger(value) && value > 0 && value <= Date.now() ? value : 0;
  lastVerifiedAt = verifiedAt(data.verifiedAt);
  lastReceiptsAt = verifiedAt(data.receiptsAt);
  updateView(data.view, checkMoves(data.personal, ctx.uid));
  previewLocal();
  // Always verify membership and your own ledger again once the network is back.
}
let lastCached = '';
async function save(ctx, next, ownMoves, h, gen, ownLedger = null, verified = false) {
  guard(ctx);
  if (generation() !== gen) { force = true; throw new Error('Состав семьи изменился. Обновите бюджет.'); }
  ownProjection = ownLedger;
  const data = { v: 1, view: next, personal: ownMoves, ownProjection };
  updateView(next, ownMoves);
  const group = next.group;
  if (group?.profileRevision) {
    const { id, profileRevision: rev, creatorId, name, description } = group;
    const slot = ctx.uid + '/profile';
    const prior = await cache(ctx, undefined, gen, slot); guard(ctx);
    if (!prior || prior.gid !== id || prior.generation !== gen || prior.rev < rev) {
      const box = await seal(await ownKey(ctx), 'cached-profile:' + ctx.uid + ':' + id + ':' + rev, { creatorId, name, description }, 16384);
      await cache(ctx, { gid: id, rev, generation: gen, box }, gen, slot); guard(ctx);
    }
  } else if (!group) await cache(ctx, null, gen, ctx.uid + '/profile');
  // Persist the transition from a partial refresh to a verified one even when
  // the transfer list turns out to be identical.
  const serialized = JSON.stringify([verified, data]);
  if (serialized !== lastCached) {
    const box = await seal(await ownKey(ctx), 'cache:' + ctx.uid, { ...data, verifiedAt: verified ? Date.now() : lastVerifiedAt, receiptsAt: lastReceiptsAt }); guard(ctx);
    await cache(ctx, { gid: h?.family_id || null, rev: h?.rev || 0, generation: gen, box }, gen);
    guard(ctx); lastCached = serialized;
  }
  head = h;
}

function checkHead(value) {
  if (value !== null && (!uuid(value?.family_id) || !revOK(value.rev))) throw corrupt();
  return value === null ? null : { family_id: value.family_id, rev: value.rev };
}
function checkFamily(raw, uid) {
  if (!raw || !uuid(raw.family_id) || !uuid(raw.owner_id) || !revOK(raw.rev) || !Array.isArray(raw.members)) throw corrupt();
  const ids = new Set();
  for (const m of raw.members) {
    if (!uuid(m?.uid) || ids.has(m.uid) || !revOK(m.rev) || (m.rev === 0 ? m.data !== null : !m.data)) throw corrupt();
    ids.add(m.uid);
  }
  if (!ids.has(uid) || !ids.has(raw.owner_id)) throw corrupt();
  return ids;
}
async function exchange(ctx, full) {
  let h, headError;
  step('Проверяем версию семейного бюджета');
  if (full || dirty) setStatus('syncing');
  try { h = checkHead(await rpc(ctx, 'family_head')); }
  catch (error) { guard(ctx); headError = error; }
  guard(ctx);
  if (!headError && h && !full && !dirty && same(head, h)) return;

  // A transfer is already committed by the sender. The recipient's own
  // receipts must not depend on fetching or publishing a family projection.
  const receiptGeneration = generation();
  const receipts = await availableMoves(ctx); guard(ctx);
  const ownMoves = receipts ?? personal;
  if (generation() !== receiptGeneration) throw new Error('Состав семьи изменился. Обновите бюджет.');
  if (receipts) lastReceiptsAt = Date.now();
  if (!same(ownMoves, personal)) {
    try { await save(ctx, view, ownMoves, head, receiptGeneration, ownProjection); }
    catch (error) {
      guard(ctx);
      if (generation() !== receiptGeneration) throw error;
      // The confirmed receipts remain visible even if offline caching fails.
    }
  }
  if (headError) {
    step('Проверяем версию семейного бюджета');
    throw headError;
  }
  if (view.group && view.group.id !== h?.family_id) await invalidate(ctx);
  let gen = generation();
  if (!h) {
    await save(ctx, empty(), ownMoves, null, gen, null, !!receipts);
    return receipts ? '' : 'Не удалось проверить личные переводы. Повторим автоматически.';
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    setStatus('syncing');
    const raw = await readFamilyState(ctx);
    if (!raw) {
      if (view.group) await invalidate(ctx);
      gen = generation();
      await save(ctx, empty(), ownMoves, null, gen, null, !!receipts);
      return receipts ? '' : 'Не удалось проверить личные переводы. Повторим автоматически.';
    }
    const ids = checkFamily(raw, ctx.uid), gid = raw.family_id;
    if (view.group && (view.group.id !== gid || view.members.some(m => !ids.has(m.id)))) { await invalidate(ctx); gen = generation(); }
    step('Проверяем ключ семьи');
    const wrapped = await open(await ownKey(ctx), wrapLabel(gid, ctx.uid), raw.wrapped_key, 16384);
    if (wrapped?.v !== 1 || typeof wrapped.alias !== 'string' || typeof wrapped.label !== 'string') throw corrupt();
    const groupKey = await keyFor(wrapped.key), members = [];
    step('Проверяем операции участников');
    for (const m of raw.members) {
      const doc = m.rev ? readProjection(await open(groupKey, projectLabel(gid, m.uid, m.rev), m.data, 4194304)) : null;
      members.push({ uid: m.uid, rev: m.rev, doc });
    }
    guard(ctx);
    step('Проверяем профиль семьи');
    const mine = members.find(m => m.uid === ctx.uid);
    const label = alias(wrapped.label, '') || members.find(m => m.uid === raw.owner_id)?.doc?.label || members.find(m => m.doc?.label)?.doc.label || 'Семья';
    let profile = await readProfile(raw, groupKey);
    if (view.group?.id === gid && (view.group.profileRevision || 0) > (profile?.profileRevision || 0)) throw corrupt();
    const verifiedHead = checkHead(raw);
    const receiptsMayHaveChanged = !same(h, verifiedHead);
    if (!profile) {
      profile = { name: label, description: '', profileRevision: 0 };
      if (raw.creator_id === ctx.uid) {
        const saved = await writeProfile(ctx, raw, groupKey, wrapped, { name: label, description: '' });
        if (!saved) continue;
        profile.profileRevision = saved;
        verifiedHead.rev++;
      }
    }
    step('Объединяем операции');
    const local = projectionLedger(captureLedger({ deferQuota: true }));
    const ledger = mine.doc ? projectionLedger(mergeLedgers(local, mine.doc.ledger)) : local;
    // Historical transfer totals must not be erased by an interrupted receipt fetch.
    const archive = receipts ? dayTotals(receipts, gid, ctx.uid) : mine.doc?.archive ?? [];
    const next = { v: 1, alias: alias(wrapped.alias, fallbackName(ctx.uid)), label: alias(profile.name, label), ledger, archive };
    if (!same(next, mine.doc)) {
      const box = await seal(groupKey, projectLabel(gid, ctx.uid, mine.rev + 1), next, 4194304);
      const rev = await publishProjection(ctx, gid, mine.rev, box);
      if (rev === 0) continue;
      if (rev !== mine.rev + 1) throw corrupt();
      mine.doc = next;
      // This write moved the group head at least once. A subsequent probe also
      // detects any other members' writes that raced with this snapshot.
      verifiedHead.rev++; schedule(350);
    }
    const group = { id: gid, ownerId: raw.owner_id, creatorId: raw.creator_id || null, ...profile };
    // Transfers affect the display, never the projection we send to other members.
    // Keep confirmed rows from this group while its history is temporarily unavailable.
    const groupMoves = await availableMoves(ctx, gid); guard(ctx);
    const display = format(group, members, groupMoves ?? ownMoves.filter(row => row.family_id === gid));
    if (!groupMoves && view.group?.id === gid) {
      const known = new Map(view.transfers.map(row => [row.id, row]));
      for (const row of display.transfers) known.set(row.id, row);
      display.transfers = [...known.values()].sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    }
    const complete = !!(receipts && groupMoves);
    step('Сохраняем семейный бюджет на устройстве');
    await save(ctx, display, ownMoves, verifiedHead, gen, ledger, complete);
    if (!complete) head = null;
    // A transfer can commit after we read receipts but before family_state.
    // Never use that later revision to skip our next personal probe.
    if (receiptsMayHaveChanged) { head = null; schedule(350); }
    if (!complete) {
      if (!receipts && groupMoves) return 'Операции обновлены. Не удалось проверить личные переводы. Повторим автоматически.';
      return 'Операции обновлены. Историю переводов пока не удалось проверить. Повторим автоматически.';
    }
    return;
  }
  throw new Error('Семейный бюджет менялся на другом устройстве. Повторите обновление.');
}
function previewLocal() {
  const ctx = account();
  if (!ctx || bound !== ctx.code || !view.group || !ownProjection) return;
  const shareable = projectionLedger(mergeLedgers(ownProjection, projectionLedger(captureLedger({ deferQuota: true }))));
  if (same(ownProjection, shareable)) return;
  ownProjection = shareable;
  const doc = { ledger: shareable, archive: [] };
  const rows = format(view.group, [{ uid: ctx.uid, doc }], []).transactions;
  const transactions = view.members.flatMap(m => m.id === ctx.uid ? rows : view.transactions.filter(row => row.ownerId === m.id));
  updateView({ ...view, transactions }, personal);
}
function queue(job) { const result = tail.then(job); tail = result.catch(() => {}); return result; }
let localEpoch = 0;
function session() {
  const current = account();
  if (bound !== (current?.code || null)) {
    bound = current?.code || null; ownProjection = null; dirty = force = true; head = null; lastCached = ''; lastVerifiedAt = lastReceiptsAt = 0; localEpoch++;
    updateView(empty(), []); setStatus('idle');
    if (current) queue(() => hydrate(current)).catch(() => {});
  }
}
async function synchronize(ctx, full) {
  try {
    // The personal wallet can finish merging while a family download is in flight.
    // Do not mark the family up to date until that change has been included.
    for (let pass = 0; ; pass++) {
      const epoch = localEpoch;
      const warning = await exchange(ctx, full || pass > 0);
      guard(ctx);
      if (epoch === localEpoch) {
        if (warning) {
          dirty = false; force = true;
          setStatus('partial', warning);
          return getFamilyState();
        }
        break;
      }
      if (pass >= 2) {
        schedule(120);
        throw new Error('В кошельке появились новые изменения. Повторяем обновление семьи.');
      }
    }
    dirty = false; force = false;
    lastVerifiedAt = Date.now();
    // Same head still confirms the last receipts when the group cache is current.
    lastReceiptsAt = lastVerifiedAt;
    if (phase === 'ok' && !errorText) events();
    else setStatus('ok');
    return getFamilyState();
  } catch (e) {
    guard(ctx); force = true;
    const message = e?.name === 'QuotaExceededError' ? 'Не хватает места на устройстве. Не очищайте данные «Копейки».'
      : e.message || 'Не удалось завершить синхронизацию семьи.';
    const reason = currentStep ? currentStep + '. ' + message : message;
    setStatus(navigator.onLine === false ? 'offline' : 'error', reason);
    throw new Error(reason);
  }
}
export function syncFamilyNow() {
  session(); let ctx;
  try { ctx = context(); } catch (e) { return Promise.reject(e); }
  force = true;
  if (!view.group && !lastVerifiedAt && !disconnected()) setStatus('syncing');
  // An in-flight probe may have read the family before the user tapped Refresh.
  return refresh ? queue(() => synchronize(ctx, true)) : requestRefresh(ctx);
}
function requestRefresh(ctx) {
  if (refresh) { refreshAgain = true; return refresh; }
  refresh = queue(() => synchronize(ctx, force)).finally(() => {
    refresh = null;
    if (refreshAgain) { refreshAgain = false; schedule(50); }
  });
  return refresh;
}
function canRefresh() { return ready && !document.hidden && !disconnected(); }
function schedule(delay = 200) {
  if (!canRefresh() || !account()) return;
  const when = Date.now() + delay;
  if (due <= when) return;
  clearTimeout(timer); due = when;
  timer = setTimeout(() => {
    due = Infinity; const ctx = account();
    if (ctx && canRefresh()) requestRefresh(ctx).catch(() => {});
  }, delay);
}
const realtime = createFamilyRealtime({
  serviceUrl: SUPABASE_URL, apiKey: SUPABASE_KEY, session: account,
  enabled: canRefresh, onChange: () => schedule(30)
});
export function wakeFamilySync() {
  if (!ready) return;
  session(); realtime.start(); schedule(20);
}
function action(fn) {
  session(); let ctx;
  try { ctx = context(); } catch (e) { return Promise.reject(e); }
  return queue(async () => {
    guard(ctx);
    try { return await fn(ctx); }
    catch (e) { guard(ctx); force = true; schedule(350); throw e; }
  });
}
async function refreshAfter(ctx) {
  dirty = force = true; localEpoch++;
  try { await synchronize(ctx, true); }
  catch { schedule(800); } // The server already confirmed the action. Never send it twice to refresh a view.
}
function currentGroup() {
  if (!view.group) throw new Error('Откройте семейный бюджет и обновите список участников.');
  return view.group.id;
}
export function createFamily(name = 'Семья') {
  return action(async ctx => {
    const label = alias(name, '');
    if (!label) throw new Error('Введите название семьи.');
    const gid = crypto.randomUUID(), key = nonce();
    const wrapped = await wrapping(ctx, gid, key, label);
    const saved = await rpc(ctx, 'family_create', { p_family: gid, p_wrapped_key: wrapped });
    if (saved !== gid) throw corrupt();
    await invalidate(ctx); await refreshAfter(ctx); return gid;
  });
}
export function updateFamilyProfile({ familyId, name, description = '', expectedRevision }) {
  return action(async ctx => {
    const fields = profileFields(name, description);
    if (!uuid(familyId) || !revOK(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER) throw new Error('Обновите профиль семьи.');
    if (view.group?.id !== familyId || view.group.creatorId !== ctx.uid) throw forbidden();
    const gen = generation();
    const raw = await readFamilyState(ctx);
    if (!raw || raw.family_id !== familyId || raw.creator_id !== ctx.uid) { await refreshAfter(ctx); throw forbidden(); }
    checkFamily(raw, ctx.uid);
    const wrapper = await open(await ownKey(ctx), wrapLabel(familyId, ctx.uid), raw.wrapped_key, 16384);
    if (wrapper?.v !== 1 || typeof wrapper.alias !== 'string' || typeof wrapper.label !== 'string') throw corrupt();
    const key = await keyFor(wrapper.key);
    const current = await readProfile(raw, key);
    if ((current?.profileRevision || 0) !== expectedRevision) { await refreshAfter(ctx); throw conflict(); }
    if (current && current.name === fields.name && current.description === fields.description) {
      await refreshAfter(ctx); return getFamilyState().group;
    }
    const saved = await writeProfile(ctx, raw, key, wrapper, fields);
    if (!saved) { await refreshAfter(ctx); throw conflict(); }
    const group = { id: familyId, ownerId: raw.owner_id, creatorId: raw.creator_id, ...fields, profileRevision: saved };
    if (gen === generation() && view.group?.id === familyId) {
      try { await save(ctx, { ...view, group }, personal, head, gen, ownProjection); }
      catch { guard(ctx); } // The server already confirmed the edit; the next read repairs the offline cache.
    }
    await refreshAfter(ctx);
    return getFamilyState().group;
  });
}
export function createFamilyInvite() {
  return action(async ctx => {
    const gid = currentGroup(), raw = await readFamilyState(ctx);
    checkFamily(raw, ctx.uid); if (raw.family_id !== gid) throw new Error('Семья изменилась. Обновите список.');
    const wrap = await open(await ownKey(ctx), wrapLabel(gid, ctx.uid), raw.wrapped_key, 16384);
    const seed = nonce(), token = await inviteToken(wrap.key, gid, seed);
    const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
    const hash = [...sha].map(x => x.toString(16).padStart(2, '0')).join('');
    const expiresAt = await rpc(ctx, 'family_invite', { p_family: gid, p_token_hash: hash });
    if (!Number.isFinite(Date.parse(expiresAt))) throw corrupt();
    return { code: `KF1.${gid}.${seed}.${wrap.key}`, expiresAt };
  });
}
export function joinFamily(input) {
  return action(async ctx => {
    const { gid, seed, key } = parseCode(input);
    const token = await inviteToken(key, gid, seed);
    const wrap = await wrapping(ctx, gid, key, '');
    const saved = await rpc(ctx, 'family_join', { p_family: gid, p_token: token, p_wrapped_key: wrap, p_confirm: true });
    if (saved !== gid) throw corrupt();
    await invalidate(ctx); await refreshAfter(ctx); return gid;
  });
}
export function leaveFamily() {
  return action(async ctx => {
    const gid = currentGroup();
    if (await rpc(ctx, 'family_leave', { p_family: gid }) !== true) throw new Error('Не удалось подтвердить выход.');
    await invalidate(ctx); await refreshAfter(ctx); return true;
  });
}
export function removeFamilyMember(uid) {
  return action(async ctx => {
    const gid = currentGroup();
    if (!uuid(uid) || uid === ctx.uid || view.group.ownerId !== ctx.uid) throw new Error('Исключить участника может владелец семьи.');
    if (await rpc(ctx, 'family_remove', { p_family: gid, p_member: uid }) !== true) throw new Error('Не удалось подтвердить исключение.');
    await invalidate(ctx); await refreshAfter(ctx); return true;
  });
}
export function sendFamilyTransfer({ id, familyId, memberId, amount, date }) {
  return action(async ctx => {
    const minor = Math.round(amount * 100);
    if (!uuid(id) || !uuid(familyId) || !uuid(memberId) || memberId === ctx.uid || !Number.isSafeInteger(minor) || minor <= 0 || minor > moneyLimit || minor / 100 !== amount || !validDay(date)) throw new Error('Проверьте получателя, дату и сумму перевода.');
    const saved = await rpc(ctx, 'family_transfer', { p_family: familyId, p_id: id, p_to: memberId, p_amount_minor: minor, p_date: date });
    if (saved !== id) throw corrupt();
    if (!personal.some(row => row.id === id)) {
      const receipt = { id, family_id: familyId, sender_id: ctx.uid, recipient_id: memberId, amount_minor: minor, date };
      const rows = [receipt, ...personal].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
      try { await save(ctx, view, rows, head, generation(), ownProjection); }
      catch { guard(ctx); } // The immutable receipt can also be fetched on the next connection.
    }
    await refreshAfter(ctx); return id;
  });
}
export const sendTransfer = sendFamilyTransfer;
export function initFamilySync() {
  if (ready) return;
  ready = true; session();
  const change = () => {
    dirty = true; localEpoch++; schedule();
    if (view.group && phase === 'ok') setStatus('pending');
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { try { previewLocal(); } catch { /* The next verified exchange reports validation errors. */ } }, 80);
  };
  for (const name of ['finance-changed','sync-applied','categories-changed']) window.addEventListener('kopeyka:' + name, change);
  window.addEventListener('kopeyka:account-auth-changed', wakeFamilySync);
  window.addEventListener('storage', e => {
    if (e.key === accountSelectionKey || e.key === null) { wakeFamilySync(); return; }
    const key = logicalStorageKey(e.key);
    if (key === signal) { force = true; head = null; ownProjection = null; lastCached = ''; lastVerifiedAt = 0; updateView(empty(), personal); schedule(80); }
    else if (key?.startsWith('kopeyka.sync.ledger.') || key === 'kopeyka.transactions.v1') change();
  });
  window.addEventListener('offline', () => { realtime.stop(); if (account()) setStatus('offline', 'Нет подключения к сети.'); });
  for (const event of ['online','focus','pageshow','kopeyka:android-resume']) window.addEventListener(event, wakeFamilySync);
  window.addEventListener('pagehide', realtime.stop);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wakeFamilySync(); else realtime.stop(); });
  // A slow download should not queue another full refresh behind itself.
  setInterval(() => { realtime.start(); if (!refresh) schedule(40); }, 20000);
  if (account() && disconnected()) setStatus('offline', 'Нет подключения к сети.');
  wakeFamilySync();
}
