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
    const session = readSession();
    if (!session) return null;
    const counts = emptyCounts();
    const days = new Set([session.start]);
    const counterPrefix = prefix + session.id + ".counts.";
    for (let i = 0; i < localStorage.length; i++) {
      const storageKey = localStorage.key(i);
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
    localStorage.removeItem(configKey);
    const telemetryKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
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
    ...keys.map(key => labels[key] + " — " + summary.counts[key])
  ].join("\n");
}
