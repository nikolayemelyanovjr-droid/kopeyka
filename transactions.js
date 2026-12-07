import { categories, createCategory, dateKey, getCategoryById, money } from './finance.js';
import { icon } from './icons.js';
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

function rowFor(item, onEdit, grouped = false) {
  const category = categoryFor(item);
  const node = button('tx-row');
  const badge = el('span', 'tx-row-icon');
  badge.style.setProperty('--tx-color', category.color);
  badge.append(glyph(category.icon, 20));

  const main = el('span', 'tx-row-main');
  const title = el('span', 'tx-row-title', item.note || category.name);
  const mobileMeta = el('span', 'tx-row-sub', category.name + ' · ' + (grouped ? item.time : relativeDay(item.date)));
  main.append(title, mobileMeta);

  const tag = el('span', 'tx-chip', category.name);
  tag.style.setProperty('--tx-color', category.color);
  const date = el('span', 'tx-row-date', grouped ? item.time : relativeDay(item.date));
  const sign = item.type === 'income' ? '+' : '−';
  const amount = el('span', 'tx-row-amount tx-' + item.type, sign + money(item.amount));
  node.append(badge, main, tag, date, amount, glyph('chevron-right', 16));
  node.addEventListener('click', () => onEdit(item));
  return node;
}

export function renderRows(list, onEdit) {
  const wrap = el('div', 'tx-rows');
  const latest = sorted(list).slice(0, 5);
  for (const item of latest) wrap.append(rowFor(item, onEdit));
  if (!latest.length) wrap.append(el('p', 'tx-compact-empty', 'За выбранный период операций нет.'));
  return wrap;
}

function updateHistoryCategoryOptions(select) {
  const previous = select.value;
  const available = categories.filter(c => select.dataset.type === 'all' || c.type === select.dataset.type);
  select.replaceChildren(option('', 'Все категории'), ...available.map(c => option(c.id, c.name)));
  if (available.some(c => c.id === previous)) select.value = previous;
}

window.addEventListener('kopeyka:categories-changed', () => {
  document.querySelectorAll('.tx-history-select select').forEach(updateHistoryCategoryOptions);
});

export function renderHistory(container, transactions, onEdit, initialCategory = '') {
  const items = sorted(transactions);
  const shell = el('section', 'tx-history');
  const toolbar = el('div', 'tx-history-toolbar');
  const searchWrap = el('label', 'tx-search');
  const search = el('input');
  search.type = 'search';
  search.placeholder = 'Найти операцию';
  search.setAttribute('aria-label', 'Поиск по описанию, категории или сумме');
  searchWrap.append(glyph('search', 18), search);

  const typeWrap = el('div', 'tx-filters');
  typeWrap.setAttribute('role', 'group');
  typeWrap.setAttribute('aria-label', 'Тип операции');
  let activeType = 'all';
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
    const filtered = items.filter(item => {
      if (activeType !== 'all' && item.type !== activeType) return false;
      if (category.value && item.category !== category.value) return false;
      const searchable = [item.note, categoryFor(item).name, String(item.amount), money(item.amount)];
      return !query || searchable.some(s => String(s || '').toLocaleLowerCase('ru').includes(query));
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

export function openTransaction({ transaction = null, onSave, onDelete }) {
  if (openDialog?.open) return;
  const dialog = el('dialog', 'tx-dialog');
  openDialog = dialog;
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
    const visible = categories.filter(c => c.type === type);
    category.replaceChildren(...visible.map(c => option(c.id, c.name)));
    if (visible.some(c => c.id === lastCategory[type])) category.value = lastCategory[type];
    note.placeholder = type === 'income' ? 'Например, оплата проекта' : 'Например, обед с друзьями';
    showCategoryIcon();
  }
  for (const [value, text] of Object.entries(types)) {
    const btn = button('tx-mode-btn');
    btn.dataset.mode = value;
    btn.append(glyph(value === 'income' ? 'arrow-down-left' : 'arrow-up-right', 17), document.createTextNode(text));
    btn.addEventListener('click', () => setType(value));
    modeButtons.push(btn);
    typeWrap.append(btn);
  }
  category.addEventListener('change', () => {
    closeCategoryEditor();
    lastCategory[type] = category.value;
    showCategoryIcon();
  });
  setType(type);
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
  const sizeAmount = () => amount.style.setProperty('--tx-digits', Math.max(1, amount.value.length));
  sizeAmount();
  amount.addEventListener('input', sizeAmount);
  amountWrap.addEventListener('click', () => amount.focus());
  amountWrap.append(amount, el('span', 'tx-ruble', '₽'));
  const amountField = field('Сумма', amountWrap);

  note.maxLength = 240;
  note.value = transaction?.note || '';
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
  grid.append(categoryField, field('Дата', dateWrap));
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
    if (categoryEditor) {
      event.preventDefault();
      closeCategoryEditor(create);
    }
  });
  const error = el('p', 'tx-error');
  error.setAttribute('role', 'alert');
  const actions = el('div', 'tx-actions');
  const submit = button('tx-submit', transaction ? 'Сохранить изменения' : 'Добавить операцию');
  submit.type = 'submit';
  submit.prepend(glyph(transaction ? 'check' : 'plus', 18));
  actions.append(submit);
  form.append(header, typeWrap, amountField, grid, field('Описание', note), error, actions);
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
    if (gripStart !== null && event.clientY - gripStart > 48) dialog.close();
    dialog.style.removeProperty('--tx-drag');
    gripStart = null;
  });
  grip.addEventListener('pointercancel', () => {
    dialog.style.removeProperty('--tx-drag');
    gripStart = null;
  });
  grip.addEventListener('click', () => dialog.close());
  dialog.append(grip, form);
  document.body.append(dialog);
  const opener = document.activeElement;
  const priorOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  dialog.addEventListener('close', () => {
    window.removeEventListener('kopeyka:categories-changed', refreshCategorySelect);
    document.body.style.overflow = priorOverflow;
    dialog.remove();
    openDialog = null;
    if (opener?.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
  }, { once: true });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (categoryEditor) {
      categoryEditor.querySelector('input').focus();
      return;
    }
    if (submit.disabled) return;
    const value = getAmount(amount.value);
    if (!value) {
      error.textContent = 'Введите сумму от 0,01 до 999 999 999 999 ₽ с точностью до копейки.';
      amount.setAttribute('aria-invalid', 'true');
      amount.focus();
      return;
    }
    const now = new Date();
    const id = transaction?.id || globalThis.crypto?.randomUUID?.() || String(Date.now()) + '-' + Math.random().toString(36).slice(2);
    const time = transaction?.time || [now.getHours(), now.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    const item = { id, type, amount: value, category: category.value, date: date.value, time, note: note.value.trim() };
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
      const summary = el('p', '', (transaction.note || categoryFor(transaction).name) + ' · ' + money(transaction.amount));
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
  dialog.showModal();
  if (!transaction) recordUsage('form_open');
  amount.focus({ preventScroll: true });
  if (transaction) amount.select();
}
