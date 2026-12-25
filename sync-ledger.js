import { activeAccountId, walletStorage as localStorage } from "./account-scope.js";
import {
  builtInCategoryType, categoriesStorageKey, checkedSyncCategory, dateKey, isFamilyTransfer,
  materializeSyncCategories, materializeSyncTransactions, observeFinanceWrites, transactionStorageKey
} from "./finance.js";

const prefix = "kopeyka.sync.ledger.v1.";
const shardPrefix = prefix + "writer.";
const projectionKey = prefix + "projection";
let writer;
const dictionary = () => Object.create(null);
const empty = () => ({ v: 1, entries: dictionary(), categories: dictionary() });
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = () => { throw new Error("Данные синхронизации повреждены. Локальные операции сохранены."); };

function writerId() {
  writer ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
  return writer;
}

function row(raw, id) {
  if (!object(raw) || isFamilyTransfer(raw) || raw.id !== id || typeof id !== "string" || !id || id.length > 512) fail();
  const { type, amount, category, date, time, note } = raw;
  if (!["income", "expense"].includes(type) || typeof category !== "string") fail();
  if (typeof amount !== "number" || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100)) ||
      amount !== Math.round(amount * 100) / 100) fail();
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || dateKey(date) !== date) fail();
  if (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) || typeof note !== "string" || note.length > 1024) fail();
  const value = { id, type, amount, category, date, time, note };
  if (typeof raw.shareFamilyNote === "boolean") value.shareFamilyNote = raw.shareFamilyNote;
  return value;
}

function checkReferences(ledger) {
  for (const { value } of Object.values(ledger.entries)) {
    if (value && (builtInCategoryType(value.category) ?? ledger.categories[value.category]?.type) !== value.type) fail();
  }
}

// Input maps can contain opaque legacy IDs such as "constructor". Rebuild every
// map without a prototype and copy financial fields in a fixed order.
function readLedger(data, full) {
  if (!object(data) || data.v !== 1 || !object(data.entries) || !object(data.categories)) fail();
  const result = empty();
  for (const id of Object.keys(data.categories).sort()) {
    result.categories[id] = checkedSyncCategory(id, data.categories[id]);
  }
  for (const id of Object.keys(data.entries).sort()) {
    const item = data.entries[id];
    if (!id || id.length > 512 || id.startsWith("demo-") || !object(item) || !Number.isSafeInteger(item.n) || item.n < 0 ||
        typeof item.writer !== "string" || !item.writer || item.writer.length > 128) fail();
    result.entries[id] = { n: item.n, writer: item.writer, value: item.value === null ? null : row(item.value, id) };
  }
  if (full) checkReferences(result);
  return result;
}

export function validateLedger(data) {
  return readLedger(data, true);
}

export function canonicalLedger(data) {
  return JSON.stringify(validateLedger(data));
}

function order(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareVersion(a, b) {
  const revision = order(a.n, b.n) || order(a.value === null, b.value === null);
  if (revision) return revision;
  // Keep the primary legacy copy stable when only its sharing preference changes.
  if (a.n === 0 && a.value && b.value) {
    const financialOrder = order(JSON.stringify(financialFields(a.value)), JSON.stringify(financialFields(b.value)));
    if (financialOrder) return financialOrder;
  }
  // Concurrent changes to the same entry resolve to the private variant.
  return order(a.value?.shareFamilyNote !== true, b.value?.shareFamilyNote !== true) ||
    order(a.writer, b.writer) || order(JSON.stringify(a.value), JSON.stringify(b.value));
}

function fingerprint(payload) {
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (let i = 0; i < payload.length; i++) {
    hash ^= BigInt(payload.charCodeAt(i));
    hash = BigInt.asUintN(128, hash * 0x1000000000000000000013bn);
  }
  return hash.toString(16).padStart(32, "0");
}

function conflictId(id, version) {
  // Existing application IDs never use this namespace.
  return "conflict-" + fingerprint(JSON.stringify([id, version.n, financialFields(version.value)]));
}

function financialFields(value) {
  const { id, type, amount, category, date, time, note } = value;
  return { id, type, amount, category, date, time, note };
}

function signature(rows) {
  return fingerprint(JSON.stringify(Object.keys(rows).sort().map(id => rows[id])));
}

function combine(a, b) {
  const result = empty();
  for (const source of [a, b]) {
    for (const [id, category] of Object.entries(source.categories)) {
      if (!result.categories[id] || category.name < result.categories[id].name) result.categories[id] = category;
    }
  }
  const copies = [];
  for (const id of new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])) {
    const l = a.entries[id];
    const r = b.entries[id];
    if (!l || !r) {
      result.entries[id] = l || r;
      continue;
    }
    const [winner, loser] = compareVersion(l, r) >= 0 ? [l, r] : [r, l];
    result.entries[id] = winner;
    // Initial snapshots have no edit clock. Preserve both distinct versions.
    if (l.n === 0 && r.n === 0 && winner.value && loser.value && !same(financialFields(winner.value), financialFields(loser.value))) {
      const copyId = conflictId(id, loser);
      copies.push([copyId, { n: 0, writer: "legacy", value: { ...loser.value, id: copyId } }]);
    }
  }
  for (const [id, copy] of copies) {
    const prior = result.entries[id];
    if (!prior || compareVersion(copy, prior) > 0) result.entries[id] = copy;
  }
  return result;
}

export function mergeLedgers(local, remote) {
  return validateLedger(combine(validateLedger(local), validateLedger(remote)));
}

function readJSON(raw) {
  try { return JSON.parse(raw); } catch { fail(); }
}

function readLocalRows(storage = localStorage) {
  const raw = storage.getItem(transactionStorageKey);
  if (raw === null) return { present: false, rows: dictionary(), demos: [] };
  const parsed = readJSON(raw);
  if (!Array.isArray(parsed)) fail();
  const rows = dictionary();
  const demos = [];
  for (const item of parsed) {
    const value = row(item, item?.id);
    if (value.id.startsWith("demo-")) demos.push(value);
    else {
      if (rows[value.id]) fail();
      rows[value.id] = value;
    }
  }
  return { present: true, rows, demos };
}

function readStorage(receipts, storage = localStorage) {
  const shards = [];
  const categories = dictionary();
  for (const key of storage.keys()) {
    if (key?.startsWith(shardPrefix)) {
      const raw = storage.getItem(key);
      if (raw !== null) {
        const data = readJSON(raw);
        shards.push(readLedger(data, false));
        if (typeof data.receipt === "string") receipts?.add(data.receipt);
      }
    } else if (key?.startsWith(categoriesStorageKey)) {
      const raw = storage.getItem(key);
      if (raw === null) continue;
      const id = key.slice(categoriesStorageKey.length);
      categories[id] = checkedSyncCategory(id, readJSON(raw));
    }
  }
  return shards.reduce(combine, { v: 1, entries: dictionary(), categories });
}

function storeDelta(previous, next, receipt) {
  const delta = empty();
  for (const [id, value] of Object.entries(next.entries)) {
    if (!same(previous.entries[id], value)) delta.entries[id] = value;
  }
  for (const [id, category] of Object.entries(next.categories)) {
    if (!same(previous.categories[id], category)) delta.categories[id] = category;
  }
  if (!receipt && !Object.keys(delta.entries).length && !Object.keys(delta.categories).length) return;
  // A page writes only its own shard. Other tabs' writes survive interleaved
  // read/modify/write cycles and never depend on a shared last-writer-wins blob.
  const key = shardPrefix + writerId();
  const raw = localStorage.getItem(key);
  const data = raw === null ? empty() : readJSON(raw);
  const saved = combine(readLedger(data, false), delta);
  const lastReceipt = receipt || data.receipt;
  if (lastReceipt) saved.receipt = lastReceipt;
  const text = JSON.stringify(saved);
  if (text !== raw) localStorage.setItem(key, text);
}

function readProjection(storage = localStorage) {
  const raw = storage.getItem(projectionKey);
  if (raw === null) return null;
  const parsed = readJSON(raw);
  if (!object(parsed) || parsed.v !== 1 || !object(parsed.rows)) fail();
  const rows = dictionary();
  for (const [id, data] of Object.entries(parsed.rows)) {
    if (id.startsWith("demo-")) fail();
    rows[id] = row(data, id);
  }
  return rows;
}

function project(rows) {
  const sorted = dictionary();
  for (const id of Object.keys(rows).sort()) sorted[id] = rows[id];
  const text = JSON.stringify({ v: 1, rows: sorted });
  if (localStorage.getItem(projectionKey) !== text) localStorage.setItem(projectionKey, text);
}

function editVersion(prior, value, author = writerId()) {
  const n = (prior?.n || 0) + 1;
  if (!Number.isSafeInteger(n)) fail();
  return { n, writer: author, value };
}

function capture(storage = localStorage, readOnly = false, deferQuota = false) {
  // The projection tracks what was actually visible, separately from remote
  // changes staged for application. An interrupted materialization is retryable.
  const receipts = new Set();
  const prior = readStorage(receipts, storage);
  const local = readLocalRows(storage);
  const projection = readProjection(storage);
  // A different tab may project its full array while this tab saves a stale
  // array with one intentional edit. Its per-tab receipt certifies that the
  // journal already contains every intended edit for that exact array.
  const journaled = local.present && receipts.size > 0 &&
    ((!readOnly && activeAccountId) || storage.getItem("kopeyka.sync.connection.v1") !== null) && receipts.has(signature(local.rows));
  const changes = empty();
  for (const id of new Set([...Object.keys(local.rows), ...Object.keys(projection || {})])) {
    const current = local.rows[id] ?? null;
    const before = projection?.[id] ?? null;
    const known = prior.entries[id];
    if (!projection || (!known && current)) {
      if (current) changes.entries[id] = { n: 0, writer: "legacy", value: current };
    } else if (!journaled && !same(current, before) && !same(current, known?.value)) {
      // Missing storage is not an intentional deletion. The UI writes [] when
      // the user deletes the last entry.
      if (!local.present || (!current && known && !same(known.value, before))) continue;
      changes.entries[id] = editVersion(known, current, readOnly ? "legacy-import" : writerId());
    }
  }
  const ledger = combine(prior, changes);
  checkReferences(ledger);
  if (!readOnly) {
    try {
      storeDelta(prior, ledger);
      if (local.present || !projection) project(local.rows);
    } catch (error) {
      // The persisted rows are still available. Let sync publish their validated
      // union before retrying with mandatory local writes in applyLedger.
      if (!deferQuota || error?.name !== "QuotaExceededError") throw error;
    }
  }
  return { ledger, local };
}

export function captureLegacyLedger(source) {
  return validateLedger(capture(source, true).ledger);
}

export function captureLedger({ deferQuota = false } = {}) {
  return validateLedger(capture(localStorage, false, deferQuota).ledger);
}

export function applyLedger(data) {
  const incoming = validateLedger(data);
  const { ledger, local } = capture();
  const merged = mergeLedgers(ledger, incoming);
  storeDelta(ledger, merged);
  // Never normalize incoming transactions before their categories exist locally.
  const changedCategories = materializeSyncCategories(merged.categories);
  const rows = dictionary();
  for (const [id, item] of Object.entries(merged.entries)) {
    if (item.value) rows[id] = item.value;
  }
  const changedRows = !local.present || Object.keys(rows).length !== Object.keys(local.rows).length ||
    Object.keys(rows).some(id => !same(local.rows[id], rows[id]));
  if (changedRows) materializeSyncTransactions([...Object.values(rows), ...local.demos]);
  project(rows);
  if ((changedRows || changedCategories) && typeof window !== "undefined") {
    if (changedCategories) window.dispatchEvent(new Event("kopeyka:categories-changed"));
    window.dispatchEvent(new Event("kopeyka:sync-applied"));
  }
  return merged;
}

observeFinanceWrites((before, after) => {
  const prior = readStorage();
  const changes = empty();
  const rows = list => Object.fromEntries(list.filter(item => !item.id.startsWith("demo-")).map(item => [item.id, row(item, item.id)]));
  const oldRows = rows(before);
  const newRows = rows(after);
  for (const id of new Set([...Object.keys(oldRows), ...Object.keys(newRows)])) {
    const was = Object.hasOwn(oldRows, id) ? oldRows[id] : null;
    const now = Object.hasOwn(newRows, id) ? newRows[id] : null;
    if (!same(was, now) && !same(now, prior.entries[id]?.value)) changes.entries[id] = editVersion(prior.entries[id], now);
  }
  const ledger = combine(prior, changes);
  checkReferences(ledger);
  storeDelta(prior, ledger, signature(newRows));
  // A different tab can commit its own projection while this page is saving.
  // Acknowledge only the exact set still present in the legacy financial store.
  const live = readLocalRows().rows;
  if (Object.keys(live).length === Object.keys(newRows).length &&
      Object.keys(live).every(id => Object.hasOwn(newRows, id) && same(live[id], newRows[id]))) project(newRows);
});
