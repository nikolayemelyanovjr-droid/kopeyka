import { walletStorage as localStorage, activeAccountId } from "./account-scope.js";

// Only these event names and calendar-day activity are stored. Each loaded page
// updates its own aggregate, so tabs never overwrite one another's counters.
const labels = {
  page_overview: "Открытия обзора",
  page_operations: "Открытия истории операций",
  page_reports: "Открытия отчётов",
  form_open: "Открытия формы операции",
  save_expense: "Добавленные расходы",
  save_income: "Добавленные доходы",
  edit_save: "Сохранённые изменения операций",
  category_create: "Созданные категории",
  period_day: "Выбор периода «День»",
  period_week: "Выбор периода «Неделя»",
  period_month: "Выбор периода «Месяц»",
  period_year: "Выбор периода «Год»",
  custom_compare: "Сравнения произвольных периодов"
};

const prefix = "kopeyka.usage.v1.";
const configKey = prefix + "session";
const keys = Object.keys(labels);
const pad = value => String(value).padStart(2, "0");
const dayKey = date => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
const emptyCounts = () => Object.fromEntries(keys.map(key => [key, 0]));
let writerId;

function nextMonth(day) {
  const [year, month, date] = day.split("-").map(Number);
  const lastDay = new Date(year, month + 1, 0).getDate();
  return dayKey(new Date(year, month, Math.min(date, lastDay)));
}

function randomId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, "0")).join("");
}

function readSession() {
  const raw = localStorage.getItem(configKey);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!data || !/^[a-f0-9]{32}$/.test(data.id) || !/^\d{4}-\d{2}-\d{2}$/.test(data.start)) return null;
    const [year, month, date] = data.start.split("-").map(Number);
    if (dayKey(new Date(year, month - 1, date)) !== data.start || nextMonth(data.start) !== data.end) return null;
    return data;
  } catch {
    return null;
  }
}

function hasFinished(session, today) {
  const finishedKey = prefix + session.id + ".finished";
  if (localStorage.getItem(finishedKey) === "1") return true;
  if (today < session.end) return false;
  // Once observed, completion also survives a later change of system date.
  try {
    localStorage.setItem(finishedKey, "1");
  } catch { /* The date still enforces the cut-off in read-only storage. */ }
  return true;
}

function readCounts(storageKey, session) {
  const counts = emptyCounts();
  const days = new Set();
  const raw = localStorage.getItem(storageKey);
  if (raw) {
    try {
      const data = JSON.parse(raw);
      for (const key of keys) {
        const value = data?.counts?.[key];
        if (Number.isSafeInteger(value) && value > 0) counts[key] = value;
      }
      if (Array.isArray(data?.days)) {
        for (const day of data.days) {
          if (typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= session.start && day < session.end) days.add(day);
        }
      }
    } catch { /* Ignore a damaged aggregate; other tabs' counters remain usable. */ }
  }
  return { counts, days };
}

export function startUsage() {
  try {
    if (activeAccountId) return startAccountObservation();
    if (readSession()) return true;
    const start = dayKey(new Date());
    const session = { id: randomId(), start, end: nextMonth(start) };
    localStorage.setItem(configKey, JSON.stringify(session));
    return Boolean(readSession());
  } catch {
    return false;
  }
}

export function recordUsage(key) {
  try {
    if (typeof key !== "string" || !Object.hasOwn(labels, key)) return false;
    if (activeAccountId) return recordAccountEvent(key);
    const session = readSession();
    if (!session) return false;
    const today = dayKey(new Date());
    if (today < session.start || hasFinished(session, today)) return false;
    writerId ??= randomId();
    const storageKey = prefix + session.id + ".counts." + writerId;
    const { counts, days } = readCounts(storageKey, session);
    counts[key] = Math.min(Number.MAX_SAFE_INTEGER, counts[key] + 1);
    days.add(today);
    localStorage.setItem(storageKey, JSON.stringify({ counts, days: [...days] }));
    if (readSession()?.id !== session.id) {
      localStorage.removeItem(storageKey);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function getUsageSummary() {
  try {
    if (activeAccountId) return accountSummary();
    const session = readSession();
    if (!session) return null;
    const counts = emptyCounts();
    const days = new Set([session.start]);
    const counterPrefix = prefix + session.id + ".counts.";
    for (const storageKey of localStorage.keys()) {
      if (!storageKey?.startsWith(counterPrefix)) continue;
      const aggregate = readCounts(storageKey, session);
      for (const key of keys) counts[key] = Math.min(Number.MAX_SAFE_INTEGER, counts[key] + aggregate.counts[key]);
      for (const day of aggregate.days) days.add(day);
    }
    return { start: session.start, end: session.end, complete: hasFinished(session, dayKey(new Date())), activeDays: days.size, counts };
  } catch {
    return null;
  }
}

export function clearUsage() {
  try {
    if (activeAccountId) return clearAccountObservation();
    localStorage.removeItem(configKey);
    const telemetryKeys = [];
    for (const key of localStorage.keys()) {
      if (key?.startsWith(prefix) && key !== configKey) telemetryKeys.push(key);
    }
    for (const key of telemetryKeys) localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function usageText() {
  const summary = getUsageSummary();
  if (!summary) return "";
  const format = isoDate => isoDate.split("-").reverse().join(".");
  return [
    "Копейка · Статистика использования",
    "Начало наблюдений — " + format(summary.start),
    "Дата завершения — " + format(summary.end),
    "Активных дней — " + summary.activeDays,
    ...(summary.otherPeriods ? ["Сводка охватывает последний период. В аккаунте также сохранены наблюдения за другие периоды."] : []),
    ...keys.map(key => labels[key] + " — " + summary.counts[key])
  ].join("\n");
}

// Every loaded page owns one shard for each reset generation. No page rewrites
// another's counters, including when a remote response arrives during an edit.
const accountPrefix = "kopeyka.usage.account.v1.";
const idPattern = /^[a-f0-9]{32}$/;
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const emptyUsage = (epoch = 0) => ({ v: 1, epoch, sessions: {} });

function invalidUsage() {
  throw new Error("Повреждены данные наблюдения.");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFields(value, fields) {
  return isObject(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

function validDay(day) {
  if (typeof day !== "string" || !dayPattern.test(day)) return false;
  const [year, month, date] = day.split("-").map(Number);
  return dayKey(new Date(year, month - 1, date)) === day;
}

function checkedWriter(raw, start, end) {
  if (!hasFields(raw, ["counts", "days"]) || !isObject(raw.counts) || !Array.isArray(raw.days) || raw.days.length > 31) invalidUsage();
  if (Object.keys(raw.counts).some(key => !Object.hasOwn(labels, key))) invalidUsage();
  const counts = emptyCounts();
  for (const key of keys) {
    if (!Object.hasOwn(raw.counts, key)) continue;
    const value = raw.counts[key];
    if (!Number.isSafeInteger(value) || value < 0) invalidUsage();
    counts[key] = value;
  }
  for (const day of raw.days) {
    if (!validDay(day) || day < start || day >= end) invalidUsage();
  }
  return { counts, days: [...new Set(raw.days)].sort() };
}

export function validateAccountUsage(raw) {
  if (!hasFields(raw, ["v", "epoch", "sessions"]) || raw.v !== 1 ||
      !Number.isSafeInteger(raw.epoch) || raw.epoch < 0 || !isObject(raw.sessions)) invalidUsage();
  const out = emptyUsage(raw.epoch);
  for (const id of Object.keys(raw.sessions).sort()) {
    const session = raw.sessions[id];
    if (!idPattern.test(id) || !hasFields(session, ["start", "end", "finished", "writers"]) ||
        !validDay(session.start) || session.end !== nextMonth(session.start) ||
        typeof session.finished !== "boolean" || !isObject(session.writers)) invalidUsage();
    const writers = {};
    for (const writer of Object.keys(session.writers).sort()) {
      if (!idPattern.test(writer)) invalidUsage();
      writers[writer] = checkedWriter(session.writers[writer], session.start, session.end);
    }
    out.sessions[id] = { start: session.start, end: session.end, finished: session.finished, writers };
  }
  return out;
}

function mergeUsage(a, b) {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? a : b;
  const out = emptyUsage(a.epoch);
  for (const id of [...new Set([...Object.keys(a.sessions), ...Object.keys(b.sessions)])].sort()) {
    const left = a.sessions[id];
    const right = b.sessions[id];
    if (!left || !right) { out.sessions[id] = left || right; continue; }
    if (left.start !== right.start || left.end !== right.end) invalidUsage();
    const writers = {};
    for (const writer of [...new Set([...Object.keys(left.writers), ...Object.keys(right.writers)])].sort()) {
      const l = left.writers[writer];
      const r = right.writers[writer];
      if (!l || !r) { writers[writer] = l || r; continue; }
      const counts = emptyCounts();
      for (const key of keys) counts[key] = Math.max(l.counts[key], r.counts[key]);
      writers[writer] = { counts, days: [...new Set([...l.days, ...r.days])].sort() };
    }
    out.sessions[id] = { start: left.start, end: left.end, finished: left.finished || right.finished, writers };
  }
  return out;
}

export function mergeAccountUsage(a, b) {
  return mergeUsage(validateAccountUsage(a), validateAccountUsage(b));
}

function accountShards() {
  const shards = [];
  for (const key of localStorage.keys()) {
    if (!key?.startsWith(accountPrefix)) continue;
    const match = /^(0|[1-9]\d*)\.([a-f0-9]{32})$/.exec(key.slice(accountPrefix.length));
    if (!match || !Number.isSafeInteger(Number(match[1]))) invalidUsage();
    shards.push({ key, epoch: Number(match[1]) });
  }
  return shards;
}

export function captureAccountUsage() {
  if (!activeAccountId) return emptyUsage();
  const shards = accountShards();
  const epoch = shards.reduce((n, shard) => Math.max(n, shard.epoch), 0);
  let result = emptyUsage(epoch);
  for (const shard of shards) {
    if (shard.epoch !== epoch) continue;
    const raw = localStorage.getItem(shard.key);
    if (raw === null) continue;
    const part = validateAccountUsage(JSON.parse(raw));
    if (part.epoch !== epoch) invalidUsage();
    result = mergeUsage(result, part);
  }
  return result;
}

function pruneEarlierEpochs(epoch) {
  for (const shard of accountShards()) {
    if (shard.epoch < epoch) localStorage.removeItem(shard.key);
  }
}

function sameUsage(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

function usageEvent(name) {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(name));
}

function commitAccountUsage(before, update, eventName) {
  if (!activeAccountId) throw new Error("Войдите в аккаунт для синхронизации наблюдений.");
  const merged = mergeUsage(before, update);
  if (sameUsage(before, merged)) {
    if (merged.epoch) pruneEarlierEpochs(merged.epoch);
    return before;
  }
  const delta = emptyUsage(merged.epoch);
  for (const [id, session] of Object.entries(merged.sessions)) {
    const previous = before.epoch === merged.epoch ? before.sessions[id] : undefined;
    if (sameUsage(previous, session)) continue;
    const writers = {};
    for (const [writer, stats] of Object.entries(session.writers)) {
      if (!sameUsage(stats, previous?.writers[writer])) writers[writer] = stats;
    }
    delta.sessions[id] = { ...session, writers };
  }
  writerId ??= randomId();
  const key = accountPrefix + merged.epoch + "." + writerId;
  const raw = localStorage.getItem(key);
  const own = raw === null ? emptyUsage(merged.epoch) : validateAccountUsage(JSON.parse(raw));
  if (own.epoch !== merged.epoch) invalidUsage();
  localStorage.setItem(key, JSON.stringify(mergeUsage(own, delta)));
  if (merged.epoch) pruneEarlierEpochs(merged.epoch);
  const after = captureAccountUsage();
  if (after.epoch > merged.epoch) {
    // An overlapping clear already superseded this write in another tab.
    pruneEarlierEpochs(after.epoch);
    return after;
  }
  if (eventName && !sameUsage(before, after)) usageEvent(eventName);
  return after;
}

export function applyAccountUsage(incoming) {
  const update = validateAccountUsage(incoming);
  return commitAccountUsage(captureAccountUsage(), update, "kopeyka:account-usage-applied");
}

function periodFor(snapshot) {
  const entries = Object.entries(snapshot.sessions);
  if (!entries.length) return null;
  const start = entries.reduce((max, [, s]) => s.start > max ? s.start : max, "");
  const current = entries.filter(([, s]) => s.start === start);
  const end = current[0][1].end;
  return { current, start, end, otherPeriods: new Set(entries.map(([, s]) => s.start)).size - 1 };
}

function finishPeriod(state, period) {
  const finished = period.current.some(([, s]) => s.finished);
  if (finished || dayKey(new Date()) < period.end) return finished;
  const patch = emptyUsage(state.epoch);
  for (const [id, session] of period.current) patch.sessions[id] = { ...session, finished: true, writers: {} };
  try { commitAccountUsage(state, patch, "kopeyka:account-usage-changed"); } catch { /* Dates still freeze a read-only observation. */ }
  return true;
}

function startAccountObservation() {
  const state = captureAccountUsage();
  if (Object.keys(state.sessions).length) return true;
  const start = dayKey(new Date());
  const patch = emptyUsage(state.epoch);
  const id = randomId();
  patch.sessions[id] = { start, end: nextMonth(start), finished: false, writers: {} };
  return Boolean(commitAccountUsage(state, patch, "kopeyka:account-usage-changed").sessions[id]);
}

function recordAccountEvent(key) {
  const state = captureAccountUsage();
  const period = periodFor(state);
  if (!period || finishPeriod(state, period)) return false;
  const today = dayKey(new Date());
  if (today < period.start) return false;
  const [id, session] = period.current[0];
  writerId ??= randomId();
  const previous = session.writers[writerId] || { counts: emptyCounts(), days: [] };
  const counts = { ...previous.counts, [key]: Math.min(Number.MAX_SAFE_INTEGER, previous.counts[key] + 1) };
  const days = [...new Set([...previous.days, today])].sort();
  const patch = emptyUsage(state.epoch);
  patch.sessions[id] = { ...session, writers: { [writerId]: { counts, days } } };
  return Boolean(commitAccountUsage(state, patch, "kopeyka:account-usage-changed").sessions[id]);
}

function accountSummary() {
  const state = captureAccountUsage();
  const period = periodFor(state);
  if (!period) return null;
  const counts = emptyCounts();
  const days = new Set([period.start]);
  for (const [, session] of period.current) {
    for (const aggregate of Object.values(session.writers)) {
      for (const key of keys) counts[key] = Math.min(Number.MAX_SAFE_INTEGER, counts[key] + aggregate.counts[key]);
      for (const day of aggregate.days) days.add(day);
    }
  }
  return {
    start: period.start, end: period.end, complete: finishPeriod(state, period), activeDays: days.size, counts,
    ...(period.otherPeriods ? { otherPeriods: period.otherPeriods } : {})
  };
}

function clearAccountObservation() {
  const before = captureAccountUsage();
  if (!Object.keys(before.sessions).length) {
    if (before.epoch) pruneEarlierEpochs(before.epoch);
    return true;
  }
  if (before.epoch >= Number.MAX_SAFE_INTEGER) invalidUsage();
  commitAccountUsage(before, emptyUsage(before.epoch + 1), "kopeyka:account-usage-changed");
  return true;
}

// The migration caller supplies the original, unscoped guest storage after
// explicit confirmation. No account sync path scans or transmits guest keys.
export function readLegacyUsage(storage) {
  const raw = storage.getItem(configKey);
  const snapshot = emptyUsage();
  if (raw === null) return snapshot;
  const config = JSON.parse(raw);
  if (!hasFields(config, ["id", "start", "end"]) || typeof config.id !== "string" || !idPattern.test(config.id) ||
      !validDay(config.start) || nextMonth(config.start) !== config.end) invalidUsage();
  const writerPrefix = prefix + config.id + ".counts.";
  const writers = {};
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(writerPrefix)) continue;
    const writer = key.slice(writerPrefix.length);
    if (!idPattern.test(writer)) invalidUsage();
    const stored = storage.getItem(key);
    if (stored !== null) writers[writer] = checkedWriter(JSON.parse(stored), config.start, config.end);
  }
  snapshot.sessions[config.id] = {
    start: config.start, end: config.end, finished: storage.getItem(prefix + config.id + ".finished") === "1", writers
  };
  return validateAccountUsage(snapshot);
}

export function importLegacyUsage(source) {
  const before = captureAccountUsage();
  if (source == null) return before;
  const incoming = typeof source.getItem === "function" ? readLegacyUsage(source) : validateAccountUsage(source);
  const ids = Object.keys(incoming.sessions);
  if (!ids.length) return before;
  if (!activeAccountId || incoming.epoch !== 0 || ids.length !== 1) invalidUsage();
  // Bind an explicitly imported observation to its first target generation.
  // A retry after a clear must never reactivate counters the user removed.
  const key = "kopeyka.usage.legacy-import.v1." + ids[0];
  const saved = localStorage.getItem(key);
  const epoch = saved === null ? before.epoch : Number(saved);
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > before.epoch || (saved !== null && String(epoch) !== saved)) invalidUsage();
  if (saved === null) localStorage.setItem(key, String(epoch));
  return commitAccountUsage(before, { ...incoming, epoch }, "kopeyka:account-usage-changed");
}
