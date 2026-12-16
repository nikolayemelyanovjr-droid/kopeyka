import { dateKey, getCategoryById, inRange, isFamilyTransfer, money, rangeFor, totals } from './finance.js';
import { renderBalanceChart } from './charts.js?v=1.14.3';
import { renderRows } from './transactions.js?v=20261216';
import { icon } from './icons.js?v=1.14.3';
import { applyAmountPrivacy, setAmount } from './amount-privacy.js';

export const overviewPeriods = { day: 'День', week: 'Неделя', month: 'Месяц', year: 'Год' };
const mounted = new WeakMap();
let overviewId = 0;
const fallbackCategory = { id: '', name: 'Другое', color: '#b9b9c7', icon: 'receipt-text' };
const safeColor = color => /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : fallbackCategory.color;

function plural(count, one, few, many) {
  const category = new Intl.PluralRules('ru-RU').select(count);
  return category === 'one' ? one : category === 'few' ? few : many;
}

function amountMarkup(value, className = 'stat-value') {
  const amount = money(value);
  const number = amount.slice(0, -2);
  return `<strong class="${className}${amount.length > 11 ? ' long-value' : ''}" style="--value-length:${amount.length}"><span data-amount="digits">${number}</span>&nbsp;<span class="currency">₽</span></strong>`;
}

function activityBars(records, range, type) {
  const values = Array(12).fill(0);
  const start = range.start.getTime();
  const now = Date.now();
  let end = range.end.getTime();
  if (now > start && now < end) end = now;
  const dated = records.map(item => ({
    amount: item.amount, time: new Date(item.date + 'T' + (item.time || '00:00') + ':00').getTime()
  }));
  for (const entry of dated) end = Math.max(end, entry.time);
  for (const entry of dated) {
    const index = Math.min(11, Math.floor((entry.time - start) / Math.max(1, end - start) * 12));
    values[index] += entry.amount;
  }
  const max = Math.max(...values, 1);
  const bars = values.map((amount, i) => {
    const height = amount ? Math.max(3, amount / max * 30) : 2;
    return `<rect x="${i * 7}" y="${32 - height}" width="4" height="${height}" rx="2" opacity="${amount ? 1 : .24}"/>`;
  }).join('');
  return `<svg class="activity-bars" viewBox="0 0 82 32" role="img" aria-label="${type === 'income' ? 'Поступления' : 'Списания'} в течение периода">${bars}</svg>`;
}

function flowCard(type, records, value, range) {
  const incoming = type === 'income';
  const label = incoming ? 'Доходы' : 'Расходы';
  const count = records.length;
  const fromFamily = incoming ? records.reduce((sum, row) => sum + (isFamilyTransfer(row) ? Math.round(row.amount * 100) : 0), 0) / 100 : 0;
  const noun = incoming ? plural(count, 'поступление', 'поступления', 'поступлений') : plural(count, 'списание', 'списания', 'списаний');
  return `<article class="stat-card flow-card stat-${type}">
    <div class="flow-icon">${icon(incoming ? 'arrow-down-left' : 'arrow-up-right', 21)}</div>
    <div class="flow-body"><span class="stat-label">${label}</span>${amountMarkup(value)}${fromFamily > 0 ? `<span class="flow-transfer">В том числе от семьи: <span data-amount>${money(fromFamily)}</span></span>` : ""}</div>
    <div class="flow-activity">${activityBars(records, range, type)}<span class="flow-count">${count} ${noun}</span></div>
  </article>`;
}

function donut(shown, sum, type) {
  const label = type === 'income' ? 'Доходы' : 'Расходы';
  let offset = 0;
  const segments = shown.map(item => {
    const share = item.amount / sum * 100;
    const gap = shown.length === 1 ? 0 : Math.min(1.2, share * .14);
    const start = offset + gap / 2;
    offset += share;
    return `<circle cx="92" cy="92" r="72" pathLength="100" fill="none" stroke="${item.color}"
      stroke-width="22" stroke-dasharray="${share - gap} ${100 - share + gap}" stroke-dashoffset="-${start}" transform="rotate(-90 92 92)"/>`;
  }).join('');
  const fullAmount = money(sum);
  const centerText = fullAmount.length > 11
    ? new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }).format(sum) + ' ₽'
    : fullAmount;
  const size = Math.min(20, 177 / centerText.length);
  return `<svg class="breakdown-donut" viewBox="0 0 184 184" role="img" aria-label="${label} по категориям, всего ${fullAmount}" data-amount-label="${label} по категориям, сумма скрыта">
    ${segments || '<circle cx="92" cy="92" r="72" stroke="#eeecf3" stroke-width="22" fill="none"/>'}
    <text x="92" y="85" text-anchor="middle" fill="#747482" font-family="inherit" font-size="12">Всего</text>
    <text data-amount x="92" y="108" text-anchor="middle" fill="#252438" font-family="inherit" font-size="${size}" font-weight="650" letter-spacing="-.7">${centerText}</text>
    </svg><div class="donut-key"${shown.length > 6 ? ` tabindex="0" role="region" aria-label="Легенда: ${label.toLocaleLowerCase('ru-RU')}"` : ""}>${shown.length ? shown.map(item => `<div class="key-item"><span class="category-mark" style="--category-color:${item.color}">${icon(item.icon, 13)}</span><span class="key-name"></span><b>${Math.round(item.amount / sum * 100)}%</b></div>`).join('') : '<span class="empty-compact">' + (type === 'income' ? 'Доходов пока нет' : 'Расходов пока нет') + '</span>'}</div>`;
}

function categoryFor(row, family) {
  const local = getCategoryById(row.category);
  if (!family) return local || fallbackCategory;
  const name = row.categoryName || local?.name || fallbackCategory.name;
  return {
    id: row.category || '', name,
    color: safeColor(row.categoryColor || local?.color),
    icon: row.categoryIcon || local?.icon || fallbackCategory.icon,
  };
}

function categoryKey(category, family) {
  // Different participants can assign the same opaque ID to different names.
  return family ? JSON.stringify([category.id, category.name.normalize('NFKC').toLocaleLowerCase('ru')]) : category.id;
}

function categoryBreakdown(list, family, type) {
  const sums = new Map();
  for (const row of list) {
    if (row.type !== type) continue;
    const category = categoryFor(row, family);
    const key = categoryKey(category, family);
    if (!sums.has(key)) sums.set(key, { ...category, key, minor: 0 });
    sums.get(key).minor += Math.round(row.amount * 100);
  }
  return [...sums.values()].sort((a,b) => b.minor - a.minor || a.name.localeCompare(b.name, 'ru'))
    .map(category => ({ ...category, amount: category.minor / 100 }));
}

function rowKey(row) {
  return JSON.stringify([row.ownerId || '', row.id, row.transfer ? row.type : '']);
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function focusKey(node) {
  return node?.dataset?.rowKey || node?.dataset?.categoryKey || node?.dataset?.ov;
}

function restoreFocus(container, key) {
  if (!key) return;
  const control = [...container.querySelectorAll('button,select')].find(node => focusKey(node) === key);
  control?.focus({ preventScroll: true });
}

function openPanel(view, panel, anchor) {
  view.panel = panel;
  if (!view.dialog.open) view.opener = focusKey(anchor);
  updatePanel(view);
  if (!view.dialog.open) view.dialog.showModal();
  view.dialog.scrollTop = panel.scroll || 0;
  restoreFocus(view.dialog, panel.focus || 'close');
}

function backButton(label, action, handle) {
  const node = element('button', label, 'outlined-button');
  node.type = 'button';
  node.dataset.ov = action;
  node.onclick = handle;
  return node;
}

function updatePanel(view) {
  const { dialog, panel, list, range, breakdown, family, breakdownType } = view;
  if (!panel) return;
  const focused = focusKey(document.activeElement);
  const position = dialog.scrollTop;
  const header = element('header', '', 'utility-head');
  const heading = element('h2');
  heading.id = view.title;
  const close = element('button', '', 'icon-button');
  close.type = 'button';
  close.dataset.ov = 'close';
  close.setAttribute('aria-label', 'Закрыть');
  close.innerHTML = icon('x', 17);
  close.onclick = () => dialog.close();
  header.append(heading, close);
  const body = element('div');
  const childPanel = (child, button) => {
    panel.scroll = dialog.scrollTop;
    panel.focus = focusKey(button);
    openPanel(view, { ...child, parent: panel }, button);
  };
  if (panel.type === 'categories') {
    heading.textContent = breakdownType === 'income' ? 'Доходы по категориям' : 'Расходы по категориям';
    if (!breakdown.length) body.append(element('p', breakdownType === 'income' ? 'За выбранный период доходов пока нет.' : 'За выбранный период расходов пока нет.'));
    for (const category of breakdown) {
      const row = element('button', '', 'detail-row');
      row.type = 'button';
      row.dataset.category = category.id;
      row.dataset.categoryKey = category.key;
      const swatch = element('span', '', 'category-mark');
      swatch.style.setProperty('--category-color', category.color);
      swatch.innerHTML = icon(category.icon, 13);
      row.append(swatch, element('span', category.name, 'detail-name'), setAmount(element('b'), money(category.amount)));
      row.insertAdjacentHTML('beforeend', icon('chevron-right', 15));
      row.onclick = () => {
        if (family) childPanel({ type: 'operations', category: category.key, limit: 40 }, row);
        else { dialog.close(); view.onCategory(category.id, range, breakdownType); }
      };
      body.append(row);
    }
  } else if (panel.type === 'operations') {
    const rows = panel.category ? list.filter(row => row.type === breakdownType && categoryKey(categoryFor(row, family), family) === panel.category) : list;
    heading.textContent = panel.category ? breakdown.find(category => category.key === panel.category)?.name || 'Операции категории' : 'Все операции';
    body.append(renderRows(rows, row => childPanel({ type: 'transaction', key: rowKey(row) }, document.activeElement), {
      family: true, categoryLookup: row => categoryFor(row, true), rowKey, limit: panel.limit,
    }));
    if (rows.length > panel.limit) body.append(backButton('Показать ещё', 'more', () => { panel.limit += 40; updatePanel(view); }));
  } else {
    const row = list.find(entry => rowKey(entry) === panel.key);
    if (!row) {
      if (panel.parent) return openPanel(view, panel.parent);
      dialog.close(); return;
    }
    const category = categoryFor(row, true);
    heading.textContent = row.transfer ? 'Семейный перевод' : 'Операция';
    const details = element('dl', '', 'overview-details');
    const line = (label, value) => details.append(element('dt', label), element('dd', value));
    line('Категория', category.name);
    details.append(element('dt', 'Сумма'), setAmount(element('dd'), (row.type === 'income' ? '+' : '−') + money(row.amount)));
    if (row.hidden === false) {
      if (row.ownerName) line('Участник', row.ownerName);
      line('Дата', new Intl.DateTimeFormat('ru-RU', {day:'numeric', month:'long', year:'numeric'}).format(new Date(row.date + 'T12:00:00')));
      if (row.note) line('Описание', row.note);
    }
    body.append(details);
  }
  if (panel.parent) body.append(backButton('Назад', 'back', () => openPanel(view, panel.parent)));
  dialog.replaceChildren(header, body);
  if (dialog.open) {
    dialog.scrollTop = position;
    restoreFocus(dialog, focused);
    if (!dialog.contains(document.activeElement)) close.focus({ preventScroll: true });
  }
}

function overviewMount(container) {
  let view = mounted.get(container);
  if (view?.content.parentNode === container) return view;
  const content = element('div', '', 'overview-content');
  const dialog = element('dialog', '', 'utility-dialog overview-dialog');
  view = { content, dialog, panel: null, title: 'overview-dialog-' + ++overviewId };
  dialog.setAttribute('aria-labelledby', view.title);
  dialog.addEventListener('close', () => {
    view.panel = null;
    dialog.replaceChildren();
    restoreFocus(content, view.opener);
  });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
  container.replaceChildren(content, dialog);
  mounted.set(container, view);
  return view;
}

export function renderOverview(container, {
  transactions, balanceTransactions = transactions, period, anchor, family = false,
  onPeriodChange, onReports, onOperations, onTransaction, onCategory,
}) {
  const view = overviewMount(container);
  const {content, dialog} = view;
  const prefix = family ? view.title + '-' : '';
  const focused = content.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  const range = rangeFor(period, anchor);
  const list = inRange(transactions, range);
  const { income, expense, net } = totals(list);
  const firstDay = dateKey(range.start);
  const chartRows = family ? inRange(balanceTransactions, range) : list;
  const opening = family ? Math.round(totals(balanceTransactions.filter(row => row.date < firstDay)).net * 100) : 0;
  const balance = family ? (opening + Math.round(totals(chartRows).net * 100)) / 100 : net;
  const breakdownType = view.breakdownType || 'expense';
  const breakdown = categoryBreakdown(list, family, breakdownType);
  Object.assign(view, { list, range, breakdown, breakdownType, family, onCategory });
  const donutTitle = breakdownType === 'income' ? 'Доходы по категориям' : 'Расходы по категориям';
  const selectOptions = Object.entries(overviewPeriods).map(([key,label]) => `<option value="${key}" ${key === period ? 'selected' : ''}>${label}</option>`).join('');
  const n = list.length;
  content.innerHTML = `<section class="stat-grid" aria-label="Итоги периода">
      <article class="stat-card stat-balance">
        <div class="balance-copy">
          <div class="balance-label"><span>${icon('wallet',17)}</span>${family ? 'Баланс на конец периода' : 'Баланс за период'}</div>
          ${amountMarkup(balance)}
          <div class="balance-foot">${icon('receipt-text', 14)}${n} ${plural(n, 'операция', 'операции', 'операций')}</div>
        </div>
        <img class="balance-art" src="./kopeyka-coins.svg" alt="" width="266" height="232" fetchpriority="high">
      </article>
      ${flowCard('income', list.filter(item => item.type === 'income'), income, range)}
      ${flowCard('expense', list.filter(item => item.type === 'expense'), expense, range)}
    </section>
    <div class="analytics-grid">
      <section class="panel balance-panel">
        <header class="panel-head"><h2>Динамика баланса</h2>
        <label class="compact-select"><select id="${prefix}chart-period" data-ov="chart-period" aria-label="Период обзора">${selectOptions}</select>${icon('chevron-down',12)}</label></header>
        <div class="plot-label"><i class="line-key"></i>Баланс, ₽</div><div id="${prefix}balance-chart" data-ov="balance-chart" class="overview-chart"></div>
        <button class="panel-foot" id="${prefix}compare" data-ov="compare"><span>${icon('arrow-left-right',16)}Сравнить периоды</span>${icon('arrow-right',16)}</button>
      </section>
      <section class="panel expense-panel">
        <header class="panel-head breakdown-head"><h2>${donutTitle}</h2>
          <div class="breakdown-switch" role="group" aria-label="Тип операций на круговой диаграмме">
            <button type="button" data-ov="breakdown-expense" aria-pressed="${breakdownType === 'expense'}">Расходы</button>
            <button type="button" data-ov="breakdown-income" aria-pressed="${breakdownType === 'income'}">Доходы</button>
          </div>
        </header>
        <div class="donut-body">${donut(breakdown, breakdownType === 'income' ? income : expense, breakdownType)}</div>
        <button class="panel-foot" id="${prefix}all-categories" data-ov="all-categories"><span>${icon('layers',16)}Все категории</span>${icon('arrow-right',16)}</button>
      </section>
    </div>
    <section class="panel recent-panel">
      <header class="panel-head recent-head"><h2>Последние операции</h2><button id="${prefix}all-operations" data-ov="all-operations" class="panel-link" aria-label="Все операции"><span class="all-desktop">Все операции</span><span class="all-mobile">Все</span> ${icon('arrow-right',15)}</button></header>
      <div class="recent-list"></div>
    </section>`;
  applyAmountPrivacy(content);
  content.querySelectorAll('.key-name').forEach((label, index) => {
    label.textContent = breakdown[index].name;
  });
  for (const type of ['expense', 'income']) {
    content.querySelector('[data-ov=breakdown-' + type + ']').onclick = () => {
      if (view.breakdownType === type) return;
      view.breakdownType = type;
      renderOverview(container, { transactions, balanceTransactions, period, anchor, family, onPeriodChange, onReports, onOperations, onTransaction, onCategory });
    };
  }
  renderBalanceChart(content.querySelector('[data-ov=balance-chart]'), chartRows, period, anchor, opening);
  const recent = content.querySelector('.recent-list');
  recent.append(renderRows(list, family
    ? row => openPanel(view, { type: 'transaction', key: rowKey(row) }, document.activeElement)
    : onTransaction, { family, categoryLookup: row => categoryFor(row, family), rowKey }));
  content.querySelector('[data-ov=compare]').onclick = onReports;
  const allCategories = content.querySelector('[data-ov=all-categories]');
  allCategories.onclick = () => openPanel(view, { type: 'categories' }, allCategories);
  const allOperations = content.querySelector('[data-ov=all-operations]');
  allOperations.onclick = family ? () => openPanel(view, { type: 'operations', limit: 40 }, allOperations) : onOperations;
  content.querySelector('[data-ov=chart-period]').onchange = event => onPeriodChange(event.target.value);
  if (dialog.open) updatePanel(view);
  else restoreFocus(content, focused);
}
