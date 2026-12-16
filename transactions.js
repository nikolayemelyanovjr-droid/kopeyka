import { categories, createCategory, dateKey, getCategoryById, isFamilyTransfer, money } from './finance.js';
import { amountsHidden, setAmount, createEyeButton } from './amount-privacy.js';
import { icon } from './icons.js?v=1.14.3';
import { recordUsage } from './usage.js';

const formatShort = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' });
const formatFormDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
const formatLong = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const types = { expense: 'Расход', income: 'Доход' };
let openDialog;

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function glyph(name, size) {
  const wrap = el('span', 'tx-glyph');
  wrap.setAttribute('aria-hidden', 'true');
  wrap.innerHTML = icon(name, size);
  return wrap;
}

function button(className, text = '') {
  const node = el('button', className, text);
  node.type = 'button';
  return node;
}

function option(value, label) {
  return new Option(label, value);
}

function categoryFor(item) {
  return getCategoryById(item.category) || {
    name: 'Другое', color: '#dddcdc', icon: 'receipt-text'
  };
}

function parseDay(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day, 12);
}

function relativeDay(day, long = false) {
  const now = new Date();
  if (day === dateKey(now)) return 'Сегодня';
  now.setDate(now.getDate() - 1);
  if (day === dateKey(now)) return 'Вчера';
  return (long ? formatLong : formatShort).format(parseDay(day)).replace(/\.$/, '');
}

function sorted(items) {
  return [...items].sort((a, b) => b.date.localeCompare(a.date) || b.time.localeCompare(a.time));
}

function rowFor(item, onEdit, grouped = false, { family = false, categoryLookup = categoryFor } = {}) {
  const category = categoryLookup(item);
  const transfer = isFamilyTransfer(item);
  const privateFamilyRow = family && item.hidden !== false;
  const node = button('tx-row');
  const badge = el('span', 'tx-row-icon');
  badge.style.setProperty('--tx-color', category.color);
  badge.append(glyph(category.icon, 20));

  const main = el('span', 'tx-row-main');
  const title = el('span', 'tx-row-title', privateFamilyRow ? category.name : item.note || category.name);
  const when = grouped ? (transfer ? '' : item.time) : relativeDay(item.date);
  const mobileMeta = el('span', 'tx-row-sub', privateFamilyRow ? '' : [category.name, family && item.ownerName, when].filter(Boolean).join(' · '));
  main.append(title, mobileMeta);
  if (family && !privateFamilyRow && item.ownerName) main.append(el('span', 'tx-row-owner', item.ownerName));

  const tag = el('span', 'tx-chip', privateFamilyRow ? '' : category.name);
  if (privateFamilyRow) tag.style.visibility = 'hidden';
  tag.style.setProperty('--tx-color', category.color);
  const date = el('span', 'tx-row-date', privateFamilyRow ? '' : when);
  const sign = item.type === 'income' ? '+' : '−';
  const amount = el('span', 'tx-row-amount tx-' + item.type);
  setAmount(amount, sign + money(item.amount));
  node.append(badge, main, tag, date, amount, glyph('chevron-right', 16));
  node.addEventListener('click', () => transfer && !family ? openTransferDetails(item) : onEdit(item));
  return node;
}

export function renderRows(list, onEdit, options = {}) {
  const wrap = el('div', 'tx-rows');
  const latest = sorted(list).slice(0, options.limit ?? 5);
  for (const item of latest) {
    const node = rowFor(item, onEdit, false, options);
    if (options.rowKey) node.dataset.rowKey = options.rowKey(item);
    wrap.append(node);
  }
  if (!latest.length) wrap.append(el('p', 'tx-compact-empty', 'За выбранный период операций нет.'));
  return wrap;
}

function updateHistoryCategoryOptions(select) {
  const previous = select.value;
  const available = categories.filter(c => (select.dataset.type === 'all' || c.type === select.dataset.type)
    && (!c.virtual || select.transferCategories?.has(c.id)));
  const label = c => c.virtual && select.dataset.type === 'all' ? c.name + (c.type === 'income' ? ' · получено' : ' · отправлено') : c.name;
  select.replaceChildren(option('', 'Все категории'), ...available.map(c => option(c.id, label(c))));
  if (available.some(c => c.id === previous)) select.value = previous;
}

window.addEventListener('kopeyka:categories-changed', () => {
  document.querySelectorAll('.tx-history-select select').forEach(updateHistoryCategoryOptions);
});

// Keep the active filters and page size. Swipe previews may also contain a history.
const updateSearch = new WeakMap();
window.addEventListener('kopeyka:amount-visibility', () => {
  document.querySelectorAll('.tx-search input').forEach(search => updateSearch.get(search)?.());
});

export function renderHistory(container, transactions, onEdit, initialCategory = '', initialType = 'all') {
  const items = sorted(transactions);
  const shell = el('section', 'tx-history');
  const toolbar = el('div', 'tx-history-toolbar');
  const searchWrap = el('label', 'tx-search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = 'Найти операцию';
  searchWrap.append(glyph('search', 18), search);

  const typeWrap = el('div', 'tx-filters');
  typeWrap.setAttribute('role', 'group');
  typeWrap.setAttribute('aria-label', 'Тип операции');
  let activeType = ['expense', 'income'].includes(initialType) ? initialType : 'all';
  const typeOptions = [['all', 'Все'], ['expense', 'Расходы'], ['income', 'Доходы']];
  const typeButtons = typeOptions.map(([value, label]) => {
    const btn = button('tx-filter', label);
    btn.setAttribute('aria-pressed', String(value === activeType));
    btn.addEventListener('click', () => {
      activeType = value;
      for (const [i, btn] of typeButtons.entries()) {
        btn.setAttribute('aria-pressed', String(typeOptions[i][0] === activeType));
      }
      updateCategories();
      refresh();
    });
    typeWrap.append(btn);
    return btn;
  });

  const categoryWrap = el('label', 'tx-history-select');
  const category = el('select');
  category.transferCategories = new Set(items.filter(isFamilyTransfer).map(item => item.category));
  category.setAttribute('aria-label', 'Фильтр по категории');
  categoryWrap.append(glyph('list-filter', 16), category, glyph('chevron-down', 15));
  function updateCategories() {
    category.dataset.type = activeType;
    updateHistoryCategoryOptions(category);
  }
  updateCategories();
  if (getCategoryById(initialCategory)) category.value = initialCategory;
  toolbar.append(searchWrap, typeWrap, categoryWrap);
  const results = el('div', 'tx-history-results');
  shell.append(toolbar, results);
  container.replaceChildren(shell);
  let limit = 40;

  function refresh(reset = true) {
    if (reset) limit = 40;
    const query = search.value.trim().toLocaleLowerCase('ru');
    const showAmounts = !amountsHidden();
    search.setAttribute('aria-label', showAmounts ? 'Поиск по описанию, категории или сумме' : 'Поиск по описанию или категории');
    const filtered = items.filter(item => {
      if (activeType !== 'all' && item.type !== activeType) return false;
      if (category.value && item.category !== category.value) return false;
      if (!query) return true;
      const searchable = [item.note, categoryFor(item).name];
      if (showAmounts) searchable.push(String(item.amount), money(item.amount));
      return searchable.some(s => String(s || '').toLocaleLowerCase('ru').includes(query));
    });
    results.replaceChildren();
    if (!filtered.length) {
      const empty = el('div', 'tx-empty');
      empty.append(glyph('receipt-text', 27), el('h3', '', items.length ? 'Операции не найдены' : 'Пока нет операций'));
      if (items.length) {
        const clear = button('tx-clear', 'Сбросить фильтры');
        clear.addEventListener('click', () => {
          category.value = '';
          search.value = '';
          typeButtons[0].click();
        });
        empty.append(clear);
      }
      results.append(empty);
      return;
    }
    let lastDay = '';
    let group;
    for (const item of filtered.slice(0, limit)) {
      if (item.date !== lastDay) {
        lastDay = item.date;
        results.append(el('h3', 'tx-day-header', relativeDay(item.date, true)));
        group = el('div', 'tx-group');
        results.append(group);
      }
      group.append(rowFor(item, onEdit, true));
    }
    if (limit < filtered.length) {
      const more = button('tx-load', 'Показать ещё');
      more.addEventListener('click', () => { limit += 40; refresh(false); });
      results.append(more);
    }
  }

  search.addEventListener('input', () => refresh());
  category.addEventListener('change', () => refresh());
  updateSearch.set(search, () => refresh(false));
  refresh();
}

function field(name, input) {
  const wrap = el('div', 'tx-field');
  const label = el('label', 'tx-label', name);
  const control = input.matches('input, select') ? input : input.querySelector('input, select');
  control.id = 'tx-field-' + name.replaceAll(' ', '-');
  label.htmlFor = control.id;
  wrap.append(label, input);
  return wrap;
}

function getAmount(raw) {
  const value = raw.trim().replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
  if (!/^\d+(?:\.\d{0,2})?$/.test(value)) return 0;
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 && amount <= 999999999999 ? amount : 0;
}

// Keep the decimal keyboard without making a transaction look like a login
// to password managers. While masked, only bullets reach selection and copy.
function protectAmountInput(input, eye, dialog) {
  let draft = input.value;
  let masked = false;
  function paint() {
    const { selectionStart, selectionEnd } = input;
    const text = masked ? '•'.repeat(draft.length) : draft;
    if (text !== input.value) {
      input.value = text;
      input.setSelectionRange(selectionStart, selectionEnd);
    }
    input.style.setProperty('--tx-digits', Math.max(1, text.length));
  }
  function display(hide) {
    if (!masked) draft = input.value;
    masked = hide;
    eye.hidden = !amountsHidden();
    eye.showState(masked, 'сумму операции');
    paint();
  }
  const reset = () => display(amountsHidden());
  reset();
  eye.addEventListener('click', () => display(!masked));
  window.addEventListener('kopeyka:amount-visibility', reset);
  dialog.addEventListener('close', () => window.removeEventListener('kopeyka:amount-visibility', reset), { once: true });
  input.addEventListener('beforeinput', event => {
    if (masked && (event.data?.includes('•') || event.inputType.startsWith('history'))) event.preventDefault();
  });
  input.addEventListener('input', () => {
    const { value, selectionStart } = input;
    // A native edit leaves the untouched bullets on either side of the
    // insertion point. Align the suffix to the end of the previous draft.
    const offset = draft.length - value.length;
    draft = masked ? value.replace(/•/g, (_, i) => draft[i < selectionStart ? i : i + offset] ?? '•') : value;
    paint();
  });
  return () => masked ? draft : input.value;
}

function presentDialog(dialog, focus) {
  const opener = document.activeElement;
  const priorOverflow = document.body.style.overflow;
  openDialog = dialog;
  document.body.append(dialog);
  document.body.style.overflow = 'hidden';
  dialog.addEventListener('close', () => {
    document.body.style.overflow = priorOverflow;
    dialog.remove();
    openDialog = null;
    if (opener?.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
  }, { once: true });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog || dialog.getAttribute('aria-busy') === 'true') return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
  });
  dialog.showModal();
  focus.focus({ preventScroll: true });
}

function openTransferDetails(item) {
  if (openDialog) return;
  const dialog = el('dialog', 'tx-dialog');
  const content = el('section', 'tx-transfer-details');
  const header = el('header', 'tx-editor-header');
  const heading = el('h2', '', 'Семейный перевод');
  heading.id = 'tx-transfer-title';
  dialog.setAttribute('aria-labelledby', heading.id);
  const close = button('tx-close');
  close.setAttribute('aria-label', 'Закрыть');
  close.append(glyph('x', 20));
  close.onclick = () => dialog.close();
  header.append(heading, close);
  const incoming = item.type === 'income';
  const value = el('p', 'tx-transfer-value tx-' + item.type);
  setAmount(value, (incoming ? '+' : '−') + money(item.amount));
  const details = el('dl', 'tx-transfer-info');
  const peer = incoming ? item.fromName : item.toName;
  const rows = [
    ['Категория', categoryFor(item).name],
    peer ? [incoming ? 'Отправитель' : 'Получатель', peer] : ['Описание', item.note || 'Семейный перевод'],
    ['Дата', formatFormDate.format(parseDay(item.date)).replace(/\s*г\.$/, '')],
  ];
  for (const [label, text] of rows) details.append(el('dt', '', label), el('dd', '', text));
  content.append(header, value, details);
  dialog.append(content);
  presentDialog(dialog, close);
}

export function openTransaction({ transaction = null, onSave, onDelete, getFamilyContext, onTransfer }) {
  if (openDialog) return;
  if (isFamilyTransfer(transaction)) return openTransferDetails(transaction);
  const family = getFamilyContext?.() || null;
  const familyId = family?.id || null;
  const transferEnabled = Boolean(!transaction && familyId && typeof onTransfer === 'function');
  const dialog = el('dialog', 'tx-dialog');
  dialog.setAttribute('aria-labelledby', 'tx-dialog-title');
  const form = el('form', 'tx-form');
  const header = el('header', 'tx-editor-header');
  const title = el('h2', '', transaction ? 'Редактировать операцию' : 'Новая операция');
  title.id = 'tx-dialog-title';
  const close = button('tx-close');
  close.setAttribute('aria-label', 'Закрыть');
  close.append(glyph('x', 20));
  close.addEventListener('click', () => dialog.close());
  header.append(title, close);

  let type = transaction?.type || 'expense';
  const typeWrap = el('div', 'tx-mode');
  if (transferEnabled) typeWrap.classList.add('tx-has-transfer');
  typeWrap.setAttribute('role', 'group');
  typeWrap.setAttribute('aria-label', 'Тип операции');
  const modeButtons = [];
  const lastCategory = { expense: null, income: null };
  if (transaction) lastCategory[type] = transaction.category;
  const category = el('select', 'tx-control');
  const categoryWrap = el('div', 'tx-category-input');
  const categoryIcon = el('span', 'tx-category-icon');
  categoryWrap.append(categoryIcon, category, glyph('chevron-down', 16));
  const note = el('input', 'tx-control');
  const create = button('tx-create-category');
  create.append(glyph('plus', 13), document.createTextNode('Создать'));
  create.setAttribute('aria-label', 'Создать категорию');
  create.setAttribute('aria-expanded', 'false');
  let categoryEditor;
  function closeCategoryEditor(focusTarget) {
    if (!categoryEditor) return;
    categoryEditor.remove();
    categoryEditor = null;
    form.classList.remove('tx-creating-category');
    create.setAttribute('aria-expanded', 'false');
    create.removeAttribute('aria-controls');
    focusTarget?.focus();
  }
  function showCategoryIcon() {
    const selected = getCategoryById(category.value);
    categoryIcon.replaceChildren(glyph(selected?.icon || 'receipt-text', 17));
  }
  function setType(next) {
    if (next !== type) closeCategoryEditor();
    type = next;
    for (const btn of modeButtons) btn.setAttribute('aria-pressed', String(btn.dataset.mode === type));
    const visible = categories.filter(c => c.type === type && !c.virtual);
    category.replaceChildren(...visible.map(c => option(c.id, c.name)));
    if (visible.some(c => c.id === lastCategory[type])) category.value = lastCategory[type];
    note.placeholder = type === 'income' ? 'Например, оплата проекта' : 'Например, обед с друзьями';
    const transferring = type === 'transfer';
    categoryField.hidden = transferring;
    recipientField.hidden = !transferring;
    recipient.disabled = !transferring;
    noteField.hidden = transferring;
    privacyLabel.hidden = !familyId || transferring;
    submitLabel.textContent = transferring ? 'Отправить перевод' : transaction ? 'Сохранить изменения' : 'Добавить операцию';
    error.textContent = '';
    showCategoryIcon();
  }
  for (const [value, text] of Object.entries(transferEnabled ? { ...types, transfer: 'Перевод' } : types)) {
    const btn = button('tx-mode-btn');
    btn.dataset.mode = value;
    btn.append(glyph(value === 'transfer' ? 'arrow-left-right' : value === 'income' ? 'arrow-down-left' : 'arrow-up-right', 17), document.createTextNode(text));
    btn.addEventListener('click', () => setType(value));
    modeButtons.push(btn);
    typeWrap.append(btn);
  }
  category.addEventListener('change', () => {
    closeCategoryEditor();
    lastCategory[type] = category.value;
    showCategoryIcon();
  });
  function refreshCategorySelect() {
    lastCategory[type] = category.value;
    setType(type);
  }
  window.addEventListener('kopeyka:categories-changed', refreshCategorySelect);

  const amountWrap = el('div', 'tx-amount-box');
  const amount = el('input', 'tx-amount-input');
  amount.type = 'text';
  amount.inputMode = 'decimal';
  amount.placeholder = '0';
  amount.autocomplete = 'off';
  amount.required = true;
  amount.setAttribute('aria-label', 'Сумма в рублях');
  amount.value = transaction ? String(transaction.amount).replace('.', ',') : '';
  const eye = createEyeButton();
  const readAmount = protectAmountInput(amount, eye, dialog);
  amountWrap.addEventListener('click', event => {
    if (!event.composedPath().includes(eye)) amount.focus();
  });
  amountWrap.append(amount, el('span', 'tx-ruble', '₽'), eye);
  const amountField = field('Сумма', amountWrap);

  note.maxLength = 240;
  note.value = transaction?.note || '';
  const noteField = field('Описание', note);
  const privacyLabel = el('label', 'tx-family-privacy');
  const privateNote = el('input');
  privateNote.type = 'checkbox';
  privateNote.checked = Boolean(transaction && transaction.shareFamilyNote !== true);
  privacyLabel.append(privateNote, el('span', '', 'Скрыть описание от семьи'));
  const recipient = el('select', 'tx-control');
  recipient.required = true;
  const recipientField = field('Получатель', recipient);
  function populateRecipients(members) {
    const previous = recipient.value;
    recipient.replaceChildren(option('', members.length ? 'Выберите участника' : 'Нет других участников'));
    for (const person of members) recipient.append(option(person.id, person.name || 'Участник семьи'));
    if (members.some(person => person.id === previous)) recipient.value = previous;
    else if (members.length === 1) recipient.value = members[0].id;
  }
  populateRecipients(family?.members || []);
  const date = el('input', 'tx-control');
  date.type = 'date';
  date.required = true;
  date.min = '0001-01-01';
  date.max = '9999-12-31';
  date.value = transaction?.date || dateKey(new Date());
  const dateWrap = el('div', 'tx-date-input');
  const dateDisplay = el('span', 'tx-date-display');
  dateDisplay.setAttribute('aria-hidden', 'true');
  function showDate() {
    dateDisplay.textContent = date.value
      ? formatFormDate.format(parseDay(date.value)).replace(/\s*г\.$/, '')
      : 'Выбрать дату';
  }
  showDate();
  date.addEventListener('input', showDate);
  date.addEventListener('change', showDate);
  dateWrap.append(dateDisplay, glyph('calendar-days', 16), date);
  const grid = el('div', 'tx-form-grid');
  const categoryField = field('Категория', categoryWrap);
  const categoryHeading = el('div', 'tx-category-heading');
  categoryHeading.append(categoryField.querySelector('label'), create);
  categoryField.prepend(categoryHeading);
  grid.append(categoryField, recipientField, field('Дата', dateWrap));
  create.addEventListener('click', () => {
    if (categoryEditor) { closeCategoryEditor(create); return; }
    const editor = el('section', 'tx-category-editor');
    categoryEditor = editor;
    editor.id = 'tx-category-editor';
    const name = el('input', 'tx-control tx-category-name');
    name.maxLength = 48;
    name.autocomplete = 'off';
    name.enterKeyHint = 'done';
    name.placeholder = type === 'income' ? 'Например, аренда квартиры' : 'Например, спорт';
    const categoryError = el('p', 'tx-error');
    categoryError.id = 'tx-category-error';
    categoryError.setAttribute('role', 'alert');
    name.setAttribute('aria-describedby', categoryError.id);
    const nameField = field('Новая категория ' + (type === 'income' ? 'доходов' : 'расходов'), name);
    const footer = el('div', 'tx-category-actions');
    const save = button('tx-category-save', 'Сохранить');
    save.setAttribute('aria-label', 'Сохранить категорию');
    const cancel = button('tx-category-cancel', 'Отмена');
    cancel.addEventListener('click', () => closeCategoryEditor(create));
    function saveCategory() {
      try {
        const added = createCategory(type, name.value);
        recordUsage('category_create');
        lastCategory[type] = added.id;
        setType(type);
        closeCategoryEditor(category);
      } catch (error) {
        categoryError.textContent = error.message || 'Не удалось сохранить категорию.';
        name.setAttribute('aria-invalid', 'true');
        name.focus();
      }
    }
    save.addEventListener('click', saveCategory);
    name.addEventListener('input', () => {
      name.removeAttribute('aria-invalid');
      categoryError.textContent = '';
    });
    name.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        saveCategory();
      }
    });
    footer.append(cancel, save);
    editor.append(nameField, categoryError, footer);
    grid.after(editor);
    form.classList.add('tx-creating-category');
    create.setAttribute('aria-expanded', 'true');
    create.setAttribute('aria-controls', editor.id);
    name.focus();
  });
  dialog.addEventListener('cancel', event => {
    if (dialog.getAttribute('aria-busy') === 'true') { event.preventDefault(); return; }
    if (categoryEditor) {
      event.preventDefault();
      closeCategoryEditor(create);
    }
  });
  const error = el('p', 'tx-error');
  error.setAttribute('role', 'alert');
  const actions = el('div', 'tx-actions');
  const submit = button('tx-submit');
  const submitLabel = el('span');
  submit.type = 'submit';
  submit.append(glyph(transaction ? 'check' : 'plus', 18), submitLabel);
  actions.append(submit);
  form.append(header, typeWrap, amountField, grid, noteField);
  if (familyId) form.append(privacyLabel);
  form.append(error, actions);
  setType(type);
  const grip = button('tx-grip');
  grip.setAttribute('aria-label', 'Свернуть форму');
  grip.tabIndex = -1;
  let gripStart = null;
  grip.addEventListener('pointerdown', event => {
    gripStart = event.clientY;
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener('pointermove', event => {
    if (gripStart !== null) dialog.style.setProperty('--tx-drag', Math.max(0, event.clientY - gripStart) + 'px');
  });
  grip.addEventListener('pointerup', event => {
    if (!grip.disabled && gripStart !== null && event.clientY - gripStart > 48) dialog.close();
    dialog.style.removeProperty('--tx-drag');
    gripStart = null;
  });
  grip.addEventListener('pointercancel', () => {
    dialog.style.removeProperty('--tx-drag');
    gripStart = null;
  });
  grip.addEventListener('click', () => dialog.close());
  dialog.append(grip, form);
  dialog.addEventListener('close', () => {
    window.removeEventListener('kopeyka:categories-changed', refreshCategorySelect);
  }, { once: true });
  let transferId, transferTime;
  function setTransferBusy(busy) {
    form.inert = busy;
    grip.disabled = busy;
    dialog.setAttribute('aria-busy', String(busy));
    submitLabel.textContent = busy ? 'Отправляем…' : 'Отправить перевод';
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (categoryEditor) {
      categoryEditor.querySelector('input').focus();
      return;
    }
    if (submit.disabled) return;
    const value = getAmount(readAmount());
    if (!value) {
      error.textContent = 'Введите сумму от 0,01 до 999 999 999 999 ₽ с точностью до копейки.';
      amount.setAttribute('aria-invalid', 'true');
      amount.focus();
      return;
    }
    const now = new Date();
    const currentFamily = getFamilyContext?.() || null;
    if ((currentFamily?.id || null) !== familyId) {
      error.textContent = 'Семейный кошелёк изменился. Откройте форму заново.';
      return;
    }
    if (type === 'transfer') {
      if (!currentFamily?.members?.some(person => person.id === recipient.value)) {
        populateRecipients(currentFamily?.members || []);
        error.textContent = 'Проверьте получателя: список участников изменился.';
        recipient.focus();
        return;
      }
      transferId ||= crypto.randomUUID();
      transferTime ||= [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
      setTransferBusy(true);
      submit.disabled = true;
      try {
        await onTransfer({ id: transferId, familyId, memberId: recipient.value, amount: value, date: date.value, time: transferTime });
        dialog.close();
      } catch (failure) {
        error.textContent = failure?.message || 'Не удалось отправить перевод. Проверьте соединение и повторите попытку.';
      } finally {
        setTransferBusy(false);
        submit.disabled = false;
      }
      return;
    }
    const id = transaction?.id || globalThis.crypto?.randomUUID?.() || String(Date.now()) + '-' + Math.random().toString(36).slice(2);
    const time = transaction?.time || [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    const item = { id, type, amount: value, category: category.value, date: date.value, time, note: note.value.trim() };
    if (familyId) {
      if (!privateNote.checked || !transaction || typeof transaction.shareFamilyNote === 'boolean') item.shareFamilyNote = !privateNote.checked;
    } else if (typeof transaction?.shareFamilyNote === 'boolean') item.shareFamilyNote = transaction.shareFamilyNote;
    submit.disabled = true;
    try {
      await onSave(item);
      dialog.close();
    } catch (failure) {
      error.textContent = failure.name === 'InvalidStateError' ? failure.message : 'Не удалось сохранить запись. Попробуйте ещё раз.';
      submit.disabled = false;
    }
  });
  amount.addEventListener('input', () => {
    amount.removeAttribute('aria-invalid');
    error.textContent = '';
  });
  if (transaction && onDelete) {
    const remove = button('tx-remove');
    remove.setAttribute('aria-label', 'Удалить операцию');
    remove.append(glyph('trash-2', 19));
    actions.prepend(remove);
    remove.addEventListener('click', () => {
      if (dialog.querySelector('.tx-delete-confirm')) return;
      const confirm = el('section', 'tx-delete-confirm');
      const heading = el('h2', '', 'Удалить операцию?');
      heading.id = 'tx-delete-heading';
      dialog.setAttribute('aria-labelledby', heading.id);
      const summary = el('p', '', (transaction.note || categoryFor(transaction).name) + ' · ');
      const originalAmount = el('span');
      setAmount(originalAmount, money(transaction.amount));
      summary.append(originalAmount);
      const footer = el('div', 'tx-confirm-actions');
      const cancel = button('tx-cancel', 'Отмена');
      cancel.addEventListener('click', () => {
        confirm.remove();
        form.hidden = false;
        dialog.setAttribute('aria-labelledby', title.id);
        remove.focus();
      });
      const commit = button('tx-delete', 'Удалить');
      commit.addEventListener('click', async () => {
        commit.disabled = true;
        try {
          await onDelete(transaction.id);
          dialog.close();
        } catch (failure) {
          summary.textContent = failure.name === 'InvalidStateError' ? failure.message : 'Не удалось удалить запись. Попробуйте ещё раз.';
          commit.disabled = false;
        }
      });
      footer.append(cancel, commit);
      confirm.append(heading, summary, footer);
      form.hidden = true;
      dialog.append(confirm);
      cancel.focus();
    });
  }
  presentDialog(dialog, amount);
  if (!transaction) recordUsage('form_open');
  if (transaction) amount.select();
}
