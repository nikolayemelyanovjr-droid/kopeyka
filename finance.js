import { activeAccountId, walletStorage as localStorage } from "./account-scope.js";

const builtInCategories = [
  { id: "groceries", name: "Продукты", type: "expense", icon: "shopping-basket", color: "#9c85e7" },
  { id: "cafe", name: "Кафе и рестораны", type: "expense", icon: "coffee", color: "#f2b18c" },
  { id: "transport", name: "Транспорт", type: "expense", icon: "bus", color: "#8bbfb1" },
  { id: "shopping", name: "Покупки", type: "expense", icon: "shopping-bag", color: "#a9b5e5" },
  { id: "home", name: "Дом", type: "expense", icon: "house", color: "#bbb0df" },
  { id: "health", name: "Здоровье", type: "expense", icon: "heart-pulse", color: "#a9c4a4" },
  { id: "leisure", name: "Развлечения", type: "expense", icon: "ticket", color: "#d69bbd" },
  { id: "other-expense", name: "Другое", type: "expense", icon: "ellipsis", color: "#b9b9c7" },
  { id: "salary", name: "Зарплата", type: "income", icon: "briefcase-business", color: "#8bbfb1" },
  { id: "freelance", name: "Подработка", type: "income", icon: "laptop", color: "#a9b5e5" },
  { id: "other-income", name: "Другое", type: "income", icon: "coins", color: "#b9b9c7" }
];
const transferCategories = ["expense", "income"].map(type => ({
  id: "family-transfer-" + type, name: type === "income" ? "Перевод от семьи" : "Перевод семье", type,
  icon: "arrow-left-right", color: "#ae9bd8", virtual: true
}));

export function isFamilyTransfer(entry) {
  return entry?.transfer === true || transferCategories.some(category => category.id === entry?.category);
}

export const transactionStorageKey = "kopeyka.transactions.v1";
const storageKey = transactionStorageKey;
let recordSyncedEdit;
let lastReadTransactions;

export function observeFinanceWrites(recorder) {
  recordSyncedEdit = recorder;
}

function financeChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("kopeyka:finance-changed"));
}
export const categoriesStorageKey = "kopeyka.category.v1.";
export const categories = [...builtInCategories, ...transferCategories];
const categoryById = new Map(categories.map(category => [category.id, category]));

function cleanCategoryName(name) {
  return typeof name === "string" ? name.normalize("NFKC").trim().replace(/\s+/gu, " ") : "";
}

// A category’s appearance is independent of spending, chart order and the device.
const customCategoryThemes = [
  [/подар|сувенир|gift/u, "gift", "#bb568d"],
  [/кофе|coffee/u, "coffee", "#ad6940"],
  [/кафе|ресторан|доставк[аи] еды|еда вне/u, "utensils", "#cd7049"],
  [/подписк|интернет|связь|стриминг|subscription/u, "repeat-2", "#4279b5"],
  [/рассрочк|суперсплит|кредит|долг|ипотек/u, "credit-card", "#7655b9"],
  [/здоров|аптек|врач|лечен|стомат|health/u, "heart-pulse", "#55905d"],
  [/квартир|ремонт|жиль[её]|коммун|мебель|^дом$/u, "house", "#7460c0"],
  [/такси|авто|бензин|топлив|парков/u, "car", "#388b91"],
  [/транспорт|проезд|метро|автобус/u, "bus", "#49857c"],
  [/продукт|магазин еды|бакале/u, "shopping-basket", "#779247"],
  [/к[еэ]шб[еэ]к|возврат|компенсац/u, "rotate-ccw", "#348388"],
  [/одежд|обув|покупк/u, "shopping-bag", "#596ebb"],
  [/путешеств|поездк|отпуск|билет|кино|театр/u, "ticket", "#9d579d"],
  [/уч[её]б|образован|курс|книг/u, "notebook-tabs", "#387caa"],
  [/зарплат|оклад|преми|стипенди/u, "briefcase-business", "#40886d"],
  [/вклад|процент|инвест|дивиденд/u, "trending-up", "#5a8b48"],
  [/подработк|фриланс|гонорар/u, "laptop", "#535ead"],
  [/пожертвован|благотвор|помощь/u, "users-round", "#9d5971"],
  [/реб[её]н|дет[ис]|семь[яиею]/u, "users-round", "#ba7443"],
  [/налог|госпошлин|штраф/u, "landmark", "#777392"],
];
const extraSymbols = ["tag", "shapes", "receipt", "wallet", "layers", "circle-dot", "calendar", "shopping-bag"];
const incomeSymbols = ["banknote", "coins", "wallet", "landmark", "briefcase-business", "trending-up", "circle-dollar-sign"];

function categoryHash(value) {
  let hash = 2166136261;
  for (const ch of value) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  return hash >>> 0;
}

function categoryShade(base, hash) {
  // A small fixed variation separates names in the same thematic family.
  const shift = (hash % 47) - 23;
  return "#" + (base.slice(1).match(/../g)).map((pair, i) => {
    const value = parseInt(pair, 16) + shift + ((hash >>> (i * 5 + 6)) % 9) - 4;
    return Math.max(0, Math.min(255, value)).toString(16).padStart(2, "0");
  }).join("");
}

export function customCategoryAppearance(type, name) {
  const canonical = cleanCategoryName(name).toLocaleLowerCase("ru-RU");
  const hash = categoryHash(type + ":" + canonical);
  const theme = customCategoryThemes.find(([pattern]) => pattern.test(canonical));
  if (theme) return { icon: theme[1], color: categoryShade(theme[2], hash) };
  const symbols = type === "income" ? incomeSymbols : extraSymbols;
  const hue = hash % 360, saturation = 43 + ((hash >>> 12) % 17), lightness = 43 + ((hash >>> 18) % 15);
  const a = saturation * Math.min(lightness, 100 - lightness) / 100;
  const channel = n => {
    const k = (n + hue / 30) % 12;
    const value = lightness - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * value / 100).toString(16).padStart(2, "0");
  };
  return { icon: symbols[(hash >>> 24) % symbols.length], color: "#" + [0, 8, 4].map(channel).join("") };
}

function buildCategory(type, name) {
  if (type !== "income" && type !== "expense") throw new Error("Выберите доход или расход.");
  const displayName = cleanCategoryName(name);
  if (!displayName) throw new Error("Введите название категории.");
  if ([...displayName].length > 48) throw new Error("Название категории может содержать до 48 символов.");
  const canonicalName = displayName.toLocaleLowerCase("ru-RU");
  if (builtInCategories.some(item => item.type === type && item.name.toLocaleLowerCase("ru-RU") === canonicalName)) {
    throw new Error("Категория с таким названием уже есть.");
  }
  // A reversible encoding gives simultaneous creates the same key, even in different tabs.
  const codePoints = Array.from(canonicalName, ch => ch.codePointAt(0));
  const id = "user-" + type + "-" + codePoints.map(code => code.toString(36)).join("-");
  return { id, name: displayName, type, ...customCategoryAppearance(type, canonicalName) };
}

export function checkedSyncCategory(id, data) {
  const category = buildCategory(data?.type, data?.name);
  if (category.id !== id) throw new Error("Идентификатор категории не соответствует её названию.");
  return { type: category.type, name: category.name };
}

export function builtInCategoryType(id) {
  return builtInCategories.find(item => item.id === id)?.type;
}

export function materializeSyncCategories(records) {
  let changed = false;
  for (const [id, raw] of Object.entries(records)) {
    const category = checkedSyncCategory(id, raw);
    const value = JSON.stringify(category);
    if (localStorage.getItem(categoriesStorageKey + id) !== value) {
      localStorage.setItem(categoriesStorageKey + id, value);
      changed = true;
    }
  }
  refreshCategories();
  return changed;
}

export function isCategoryStorageKey(key) {
  return typeof key === "string" && key.startsWith(categoriesStorageKey);
}

function storedCategory(id) {
  const serialized = localStorage.getItem(categoriesStorageKey + id);
  if (!serialized) return null;
  try {
    const { type, name } = JSON.parse(serialized);
    const category = buildCategory(type, name);
    return category.id === id ? category : null;
  } catch {
    return null;
  }
}

export function refreshCategories() {
  const custom = [];
  try {
    for (const key of localStorage.keys()) {
      if (!isCategoryStorageKey(key)) continue;
      const category = storedCategory(key.slice(categoriesStorageKey.length));
      if (category) custom.push(category);
    }
  } catch {
    return categories;
  }
  custom.sort((a, b) => a.name.localeCompare(b.name, "ru") || a.id.localeCompare(b.id));
  categories.splice(0, categories.length, ...builtInCategories, ...custom, ...transferCategories);
  categoryById.clear();
  for (const category of categories) categoryById.set(category.id, category);
  return categories;
}

export function getCategoryById(id) {
  let category = categoryById.get(id);
  // A transaction can arrive before its category's storage event is handled.
  if (!category && typeof id === "string" && id.startsWith("user-")) {
    try {
      category = storedCategory(id);
      if (category) {
        categories.push(category);
        categoryById.set(id, category);
      }
    } catch { /* Storage may be unavailable in this context. */ }
  }
  return category;
}

export function createCategory(type, name) {
  const category = buildCategory(type, name);
  let exists;
  try {
    exists = storedCategory(category.id);
    if (!exists) localStorage.setItem(categoriesStorageKey + category.id, JSON.stringify({ type, name: category.name }));
  } catch {
    throw new Error("Не удалось сохранить категорию на устройстве. Проверьте доступ к хранилищу.");
  }
  if (exists) throw new Error("Категория с таким названием уже есть.");
  refreshCategories();
  if (typeof window !== "undefined") window.dispatchEvent(new Event("kopeyka:categories-changed"));
  financeChanged();
  return category;
}

refreshCategories();
const rubleFormat = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
const kopeckFormat = new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pad = number => String(number).padStart(2, "0");

function localDate(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day);
  }
  return new Date(value);
}

export function dateKey(value) {
  const date = localDate(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function rangeFor(period, anchor = new Date()) {
  const start = localDate(anchor);
  start.setHours(0, 0, 0, 0);
  if (period === "week") start.setDate(start.getDate() - (start.getDay() + 6) % 7);
  if (period === "month") start.setDate(1);
  if (period === "year") start.setMonth(0, 1);

  const end = new Date(start);
  switch (period) {
    case "week": end.setDate(end.getDate() + 6); break;
    case "month": end.setMonth(end.getMonth() + 1, 0); break;
    case "year": end.setMonth(11, 31); break;
  }
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

export function shiftPeriod(period, anchor, steps = 1) {
  const date = localDate(anchor);
  if (period === "month" || period === "year") {
    const day = date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + steps * (period === "year" ? 12 : 1));
    const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    date.setDate(Math.min(day, lastDay));
  } else {
    date.setDate(date.getDate() + steps * (period === "week" ? 7 : 1));
  }
  return date;
}

const dayMonthFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
const monthFormat = new Intl.DateTimeFormat("ru-RU", { month: "long" });
const withYear = date => `${dayMonthFormat.format(date)} ${date.getFullYear()}`;

export function periodTitle(period, anchor = new Date()) {
  const { start, end } = rangeFor(period, anchor);
  if (period === "year") return String(start.getFullYear());
  if (period === "month") {
    const month = monthFormat.format(start);
    return `${month[0].toUpperCase()}${month.slice(1)} ${start.getFullYear()}`;
  }
  if (period === "week") {
    if (start.getFullYear() !== end.getFullYear()) return `${withYear(start)} — ${withYear(end)}`;
    if (start.getMonth() !== end.getMonth()) return `${dayMonthFormat.format(start)} — ${withYear(end)}`;
    return `${start.getDate()}–${withYear(end)}`;
  }
  return withYear(start);
}

export function money(value) {
  const format = Math.round(value * 100) % 100 === 0 ? rubleFormat : kopeckFormat;
  return `${format.format(value)}\u00a0₽`;
}

export function totals(list) {
  let income = 0;
  let expense = 0;
  for (const entry of list) {
    const kopecks = Math.round(Number(entry.amount) * 100);
    if (entry.type === "income") income += kopecks;
    if (entry.type === "expense") expense += kopecks;
  }
  return { income: income / 100, expense: expense / 100, net: (income - expense) / 100 };
}

export function inRange(list, range) {
  const first = dateKey(range.start);
  const last = dateKey(range.end);
  return list.filter(entry => entry.date >= first && entry.date <= last);
}

function byNewest(a, b) {
  return b.date.localeCompare(a.date) || b.time.localeCompare(a.time) || b.id.localeCompare(a.id);
}

export function seedTransactions(today = new Date()) {
  const data = [];
  const current = localDate(today);
  const y = current.getFullYear();
  const m = current.getMonth();
  // Two calendar years support both adjacent periods and the previous year's report.
  for (let month = -12; month <= m; month++) {
    const first = new Date(y, month, 1);
    const year = first.getFullYear();
    const index = first.getMonth();
    const lastDay = month === m ? current.getDate() : new Date(y, month + 1, 0).getDate();
    const factor = 0.9 + ((index * 17 + year) % 23) / 100;
    for (let day = 1; day <= lastDay; day++) {
      const date = dateKey(new Date(year, index, day));
      const variation = (day * 47 + index * 29 + year) % 10;
      const add = (category, amount, time, note) => {
        data.push({
          id: `demo-${date}-${category}-${time}`, type: categoryById.get(category).type,
          amount: Math.round(amount * factor / 10) * 10, category, date, time, note
        });
      };
      if (day === 1 || day === 17) add("salary", day === 1 ? 49000 : 36500, "09:15", day === 1 ? "Зарплата" : "Аванс");
      if (day === 4) add("freelance", 20500 + variation * 150, "15:20", "Дизайн проекта");
      if (day === 13 || day === 24) add("freelance", 6500 + variation * 250, "15:20", "Дизайн презентации");
      if (day === 6 || day === 21) add("other-income", 1150 + variation * 100, "11:23", "Кэшбэк за покупки");
      if (day % 2 === 1) add("groceries", 1800 + variation * 140, "18:12", day % 3 === 1 ? "Продукты на неделю" : "Продукты к ужину");
      if (day % 3 !== 0) add("cafe", day % 3 === 1 ? 270 + variation * 10 : 820 + variation * 60, "12:35", day % 3 === 1 ? "Кофе с собой" : "Обед в кафе");
      if (day % 3 === 0) add("transport", 550 + variation * 100, "08:45", "Поездка на такси");
      if (day % 11 === 2) add("shopping", 2100 + variation * 150, "16:28", day === 2 ? "Новые кроссовки" : "Одежда");
      if (day % 12 === 3) add("leisure", 680 + variation * 70, "19:40", "Билеты в кино");
      if (day % 14 === 5) add("home", 690 + variation * 50, "17:10", "Товары для дома");
      if (day === 9 || day === 25) add("health", 560 + variation * 90, "14:22", "Аптека");
    }
  }
  return data.sort(byNewest);
}

function normalize(entry) {
  if (!entry || isFamilyTransfer(entry) || !["income", "expense"].includes(entry.type)) return null;
  if (typeof entry.id !== "string" || !entry.id || typeof entry.date !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date) || dateKey(entry.date) !== entry.date) return null;
  const amount = Number(entry.amount);
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100)) || Math.round(amount * 100) < 1) return null;
  return {
    id: entry.id, type: entry.type, amount: Math.round(amount * 100) / 100,
    category: getCategoryById(entry.category)?.type === entry.type ? entry.category : `other-${entry.type}`,
    date: entry.date, time: typeof entry.time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(entry.time) ? entry.time : "00:00",
    note: typeof entry.note === "string" ? entry.note : "",
    ...(typeof entry.shareFamilyNote === "boolean" ? { shareFamilyNote: entry.shareFamilyNote } : {})
  };
}

function writeTransactions(list, notify) {
  if (!Array.isArray(list)) throw new TypeError("Некорректный список операций");
  const entries = list.map(normalize);
  if (entries.some(entry => !entry) || new Set(entries.map(entry => entry.id)).size !== entries.length) {
    throw new TypeError("Проверьте сумму и дату операции");
  }
  const journal = notify && recordSyncedEdit && (activeAccountId || localStorage.getItem("kopeyka.sync.connection.v1") !== null);
  const previous = journal ? lastReadTransactions || getStoredTransactionsForJournal() : null;
  localStorage.setItem(storageKey, JSON.stringify(entries));
  lastReadTransactions = entries;
  if (journal) {
    // The previous projection also lets the next capture recover an interrupted journal write.
    try { recordSyncedEdit(previous, entries); } catch { /* The financial write already succeeded. */ }
  }
  if (notify) financeChanged();
}

function getStoredTransactionsForJournal() {
  const stored = localStorage.getItem(storageKey);
  return stored === null ? [] : JSON.parse(stored);
}

export function saveTransactions(list) {
  writeTransactions(list, true);
}

export function materializeSyncTransactions(list) {
  writeTransactions(list, false);
}

export function getTransactions() {
  let stored;
  try {
    stored = localStorage.getItem(storageKey);
  } catch {
    return [];
  }
  if (stored === null) {
    const entries = activeAccountId ? [] : seedTransactions();
    try { writeTransactions(entries, false); } catch { /* Reading the demo still works when storage is full. */ }
    return entries;
  }
  try {
    const entries = JSON.parse(stored);
    if (!Array.isArray(entries)) return [];
    const unique = new Map();
    for (const raw of entries) {
      const entry = normalize(raw);
      if (entry) unique.set(entry.id, entry);
    }
    const result = [...unique.values()].sort(byNewest);
    // Keep a detached baseline. Form callers are free to edit their returned records.
    lastReadTransactions = result.map(entry => ({ ...entry }));
    return result;
  } catch {
    return [];
  }
}
