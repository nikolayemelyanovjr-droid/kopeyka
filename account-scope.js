export const accountSelectionKey = "kopeyka.account.selection.v1";
const claimKey = "kopeyka.account.legacy-claim.v1";
const scopeRoot = "kopeyka.account.v1.";
const transactionKey = "kopeyka.transactions.v1";
const categoryPrefix = "kopeyka.category.v1.";
const ledgerPrefix = "kopeyka.sync.ledger.v1.";
const usagePrefix = "kopeyka.usage.v1.";
const connectionKey = "kopeyka.sync.connection.v1";
const validUid = uid => typeof uid === "string" && /^[A-Za-z0-9_:@.-]{1,256}$/.test(uid);
const scopeError = () => new Error("Сессия кошелька изменилась. Откройте приложение заново.");
const sourceError = () => new Error("Не удалось прочитать прежний кошелёк. Исходные данные сохранены.");
const claimed = () => new Error("Прежний кошелёк уже закреплён за другим аккаунтом на этом устройстве.");

function readSelection() {
  try {
    const raw = globalThis.localStorage.getItem(accountSelectionKey);
    if (raw === null) return { uid: null, epoch: "", mode: "guest" };
    const state = JSON.parse(raw);
    if (typeof state?.epoch === "string" && state.epoch && (state.uid === null || validUid(state.uid))) {
      return { uid: state.uid, epoch: state.epoch, mode: state.uid === null ? "locked" : "account" };
    }
  } catch { /* An unreadable selection must never open the legacy wallet. */ }
  return { uid: null, epoch: "", mode: "locked" };
}

const initial = readSelection();
export const activeAccountId = initial.uid;
const physicalPrefix = activeAccountId ? scopeRoot + encodeURIComponent(activeAccountId) + "/" : "";

export function isCurrentScope() {
  const current = readSelection();
  return current.mode === initial.mode && current.uid === initial.uid && current.epoch === initial.epoch;
}

export const isCurrentWalletScope = isCurrentScope;

export function isAccountLocked() {
  return initial.mode === "locked" || !isCurrentScope();
}

function assertScope() {
  if (isAccountLocked()) throw scopeError();
}

function nonce() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, "0")).join("");
}

export function activateAccount(uid) {
  if (!isCurrentScope()) throw scopeError();
  if (!validUid(uid)) throw new Error("Некорректный идентификатор аккаунта.");
  const current = readSelection();
  if (current.mode === "account" && current.uid === uid) return;
  globalThis.localStorage.setItem(accountSelectionKey, JSON.stringify({ uid, epoch: nonce() }));
}

export function lockAccount() {
  if (!isCurrentScope()) throw scopeError();
  globalThis.localStorage.setItem(accountSelectionKey, JSON.stringify({ uid: null, epoch: nonce() }));
}

function legacyFinancialKey(key) {
  return key === transactionKey || key.startsWith(categoryPrefix) || key.startsWith(ledgerPrefix) || key.startsWith(usagePrefix);
}

function legacyWalletKey(key) {
  return legacyFinancialKey(key) || key === connectionKey || key === "kopeyka.sync.create-key.v1" ||
    key.startsWith("kopeyka.sync.create-key.v1.");
}

export function logicalStorageKey(key) {
  if (key === null) return null;
  if (typeof key !== "string" || initial.mode === "locked") return undefined;
  if (activeAccountId) return key.startsWith(physicalPrefix) ? key.slice(physicalPrefix.length) : undefined;
  return legacyWalletKey(key) ? key : undefined;
}

function storageKeys() {
  assertScope();
  const storage = globalThis.localStorage;
  const keys = [];
  for (let i = 0; i < storage.length; i++) {
    const key = logicalStorageKey(storage.key(i));
    if (typeof key === "string") keys.push(key);
  }
  return keys;
}

function physicalKey(key) {
  assertScope();
  if (typeof key !== "string" || !key || (!activeAccountId && !legacyWalletKey(key))) throw scopeError();
  return physicalPrefix + key;
}

export const walletStorage = Object.freeze({
  keys: storageKeys,
  get length() { return storageKeys().length; },
  key(index) { return storageKeys()[index] ?? null; },
  getItem(key) { return globalThis.localStorage.getItem(physicalKey(key)); },
  setItem(key, value) { globalThis.localStorage.setItem(physicalKey(key), value); },
  removeItem(key) { globalThis.localStorage.removeItem(physicalKey(key)); }
});

function migrationState() {
  const raw = globalThis.localStorage.getItem(claimKey);
  if (raw === null) return null;
  const marker = JSON.parse(raw);
  if (!validUid(marker?.uid) || !["pending", "done"].includes(marker.phase)) throw sourceError();
  return marker;
}

// Capture the original source without writing into it. Credentials, pairing
// codes and other account namespaces are never read into this map.
function legacySnapshot() {
  const data = new Map();
  const storage = globalThis.localStorage;
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    if (key === connectionKey) data.set(key, "enabled");
    if (legacyFinancialKey(key)) {
      const value = storage.getItem(key);
      if (value !== null) data.set(key, value);
    }
  }
  const keys = [...data.keys()].sort();
  return {
    keys: () => keys, length: keys.length, key: index => keys[index] ?? null,
    getItem: key => data.get(key) ?? null
  };
}

function unchanged(a, b) {
  return a.length === b.length && a.keys().every(key => a.getItem(key) === b.getItem(key));
}

export function legacyImportInfo() {
  const info = { available: false, transactions: 0, categories: 0, hasUsage: false, claimedByCurrent: false, completed: false };
  if (!activeAccountId || isAccountLocked()) return info;
  const state = migrationState();
  if (state && state.uid !== activeAccountId) return info;
  info.claimedByCurrent = Boolean(state);
  info.completed = state?.phase === "done";
  if (info.completed) return info;
  const source = legacySnapshot();
  try {
    const rows = JSON.parse(source.getItem(transactionKey) ?? "[]");
    if (!Array.isArray(rows)) throw sourceError();
    info.transactions = rows.filter(row => typeof row?.id === "string" && !row.id.startsWith("demo-")).length;
    info.categories = source.keys().filter(key => key.startsWith(categoryPrefix)).length;
    info.hasUsage = source.getItem(usagePrefix + "session") !== null;
    const pending = source.keys().filter(key => key.startsWith(ledgerPrefix + "writer.")).some(key => {
      const shard = JSON.parse(source.getItem(key));
      return Object.keys(shard.entries).length > 0 || Object.keys(shard.categories).length > 0;
    });
    info.available = Boolean(info.transactions || info.categories || info.hasUsage || pending || info.claimedByCurrent);
    return info;
  } catch { throw sourceError(); }
}

// IndexedDB's unique, transactional claim works across tabs that sign in to
// different accounts simultaneously, including WebViews without Web Locks.
function reserveOwner(uid) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("На устройстве недоступно хранилище для безопасного переноса."));
      return;
    }
    const opening = indexedDB.open("kopeyka-account-migrations", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("claims");
    opening.onerror = () => reject(new Error("Не удалось зарезервировать перенос на этом устройстве."));
    opening.onblocked = () => reject(new Error("Закройте другие вкладки приложения и повторите перенос."));
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction("claims", "readwrite");
      const store = tx.objectStore("claims");
      const request = store.get("wallet-v1.6");
      let failure;
      request.onsuccess = () => {
        try {
          assertScope();
          const state = migrationState();
          if ((request.result && request.result !== uid) || (state && state.uid !== uid)) throw claimed();
          // Publish the read-side ownership marker before committing the unique
          // IDB claim. A quota error here cannot leave another account seeing the source counts.
          if (!state) globalThis.localStorage.setItem(claimKey, JSON.stringify({ uid, phase: "pending" }));
          if (!request.result) store.add(uid, "wallet-v1.6");
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(failure || new Error("Не удалось закрепить прежний кошелёк за аккаунтом.")); };
    };
  });
}

async function migrate() {
  assertScope();
  if (!activeAccountId) throw scopeError();
  let state = migrationState();
  if (state?.uid && state.uid !== activeAccountId) throw claimed();
  if (state?.phase === "done") return legacyImportInfo();
  if (!legacyImportInfo().available) return legacyImportInfo();
  const [{ captureLegacyLedger, applyLedger }, { importLegacyUsage, readLegacyUsage }] = await Promise.all([
    import("./sync-ledger.js"), import("./usage.js")
  ]);
  assertScope();
  const source = legacySnapshot();
  const ledger = captureLegacyLedger(source);
  const usage = readLegacyUsage(source);
  // A localStorage marker lets subsequent screens hide already claimed data.
  // The IndexedDB claim provides atomic ownership even without Web Locks.
  await reserveOwner(activeAccountId);
  assertScope();
  state = migrationState();
  if (state && state.uid !== activeAccountId) throw claimed();
  if (state?.phase === "done") return legacyImportInfo();
  applyLedger(ledger);
  importLegacyUsage(usage);
  assertScope();
  if (!unchanged(source, legacySnapshot())) throw new Error("Прежний кошелёк изменился во время переноса. Повторите перенос в этом аккаунте.");
  globalThis.localStorage.setItem(claimKey, JSON.stringify({ uid: activeAccountId, phase: "done" }));
  if (typeof window !== "undefined") window.dispatchEvent(new Event("kopeyka:finance-changed"));
  return legacyImportInfo();
}

export async function importLegacyWallet() {
  if (globalThis.navigator?.locks?.request) return navigator.locks.request(claimKey, migrate);
  return migrate();
}
