import { dateKey, getCategoryById, inRange, isFamilyTransfer, money, periodTitle, rangeFor, shiftPeriod, totals } from './finance.js';
import { icon } from './icons.js?v=1.14.3';
import { applyAmountPrivacy } from './amount-privacy.js';
import { recordUsage } from './usage.js';
import { createUsagePanel } from './usage-panel.js?v=1.14.3';

const periods = { day: 'День', week: 'Неделя', month: 'Месяц', year: 'Год' };
const previousLabels = {
  day: 'Предыдущий день',
  week: 'Предыдущая неделя',
  month: 'Предыдущий месяц',
  year: 'Предыдущий год',
};
const metrics = [
  { key: 'income', title: 'Доходы', symbol: 'arrow-down-left' },
  { key: 'expense', title: 'Расходы', symbol: 'arrow-up-right' },
  { key: 'net', title: 'Итог за период', symbol: 'wallet' },
];

const weeklyBigDefault = 10000;
const weeklyTables = [
  ['daily', 'Обычные расходы'], ['large', 'Крупные покупки'],
  ['received', 'Получено от семьи'], ['sent', 'Переведено семье'],
];
export function weeklyBreakdown(rows, transferRows, threshold) {
  const sums = { daily:0, large:0, received:0, sent:0 };
  for (const row of rows) {
    if (row.type !== 'expense' || isFamilyTransfer(row) || row.transfer === true) continue;
    const value = Math.round(row.amount * 100);
    sums[value >= Math.round(threshold * 100) ? 'large' : 'daily'] += value;
  }
  for (const row of transferRows) {
    if (!isFamilyTransfer(row) && row.transfer !== true) continue;
    sums[row.type === 'expense' ? 'sent' : 'received'] += Math.round(row.amount * 100);
  }
  return sums;
}
function weeklyRows(now, other, familyTotals, transferFreshness) {
  const lines = familyTotals ? [['daily','Обычные расходы'],['large','Крупные покупки'],['sent','Переводы внутри семьи']]
    : weeklyTables;
  function cell(tag, key, values) {
    const pending = !familyTotals && transferFreshness && !transferFreshness.verifiedAt
      && ['sent', 'received'].includes(key) && !values[key];
    return pending ? `<${tag}>Не проверено</${tag}>` : `<${tag} data-amount>${money(values[key] / 100)}</${tag}>`;
  }
  return lines.map(([key,label])=>`<div class="rp-week-line"><strong>${label}</strong>
    ${cell('b', key, now)}${cell('span', key, other)}</div>`).join('');
}
function initialDate(value) {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(value + 'T12:00:00') : new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function dateControl(action, date, title, label) {
  return `<label class="rp-date-control">
    ${icon('calendar-days', 18)}<span>${title}</span>${icon('chevron-down', 16)}
    <input type="date" data-rp="${action}" aria-label="${label}" value="${dateKey(date)}">
  </label>`;
}

function metricCard(metric, current, previous, currentTitle, previousTitle) {
  const value = current[metric.key];
  const reference = previous[metric.key];
  const difference = Math.round((value - reference) * 100) / 100;
  const direction = Math.sign(difference);
  const positive = metric.key === 'expense' ? direction < 0 : direction > 0;
  const tone = direction === 0 ? 'neutral' : positive ? 'positive' : 'negative';
  const sign = difference > 0 ? '+' : difference < 0 ? '−' : '';
  const signedDifference = direction === 0 ? 'Без изменений' : sign + money(Math.abs(difference));
  return `<article class="rp-metric rp-metric--${metric.key}">
    <div class="rp-metric-heading"><span class="rp-metric-icon">${icon(metric.symbol, 20)}</span><h2>${metric.title}</h2></div>
    <div class="rp-metric-amounts">
      <div class="rp-current-amount"><span class="rp-metric-period">${currentTitle}</span><strong class="rp-metric-value" data-amount>${money(value)}</strong></div>
      <div class="rp-metric-reference"><span>${previousTitle}</span><b data-amount>${money(reference)}</b></div>
    </div>
    <span class="rp-difference rp-difference--${tone}" aria-label="Изменение: ${signedDifference}" ${direction ? 'data-amount-label="Размер изменения скрыт"' : ''}>
      ${icon(direction > 0 ? 'arrow-up-right' : direction < 0 ? 'arrow-down-right' : 'minus', 15)}<span ${direction ? 'data-amount' : ''}>${signedDifference}</span></span>
  </article>`;
}

function categoryRows(current, previous, type, categoryFor) {
  const amounts = new Map();
  for (const [list, key] of [[current, 'value'], [previous, 'reference']]) {
    for (const transaction of list) {
      if (transaction.type !== type) continue;
      const category = categoryFor(transaction);
      if (!category) continue;
      let row = amounts.get(category.id);
      if (!row) {
        row = { ...category, value: 0, reference: 0 };
        amounts.set(category.id, row);
      }
      row[key] += Math.round(transaction.amount * 100);
    }
  }
  const rows = [...amounts.values()].sort((a, b) => b.value - a.value || b.reference - a.reference || a.name.localeCompare(b.name, 'ru'));
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'rp-empty';
    empty.textContent = `За эти периоды ${type === 'expense' ? 'расходов' : 'доходов'} пока нет.`;
    return empty;
  }

  const max = rows.reduce((largest, row) => Math.max(largest, row.value, row.reference), 0);
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const element = document.createElement('div');
    element.className = 'rp-category';
    element.innerHTML = `
      <div class="rp-category-name"><span class="rp-category-icon">${icon(row.icon, 18)}</span><strong></strong></div>
      <div class="rp-bars">
        <div class="rp-bar-entry"><div class="rp-track"><div class="rp-bar rp-bar--current" style="width:${row.value / max * 100}%"></div></div><span data-amount>${money(row.value / 100)}</span></div>
        <div class="rp-bar-entry"><div class="rp-track"><div class="rp-bar rp-bar--previous" style="width:${row.reference / max * 100}%"></div></div><span data-amount>${money(row.reference / 100)}</span></div>
      </div>`;
    element.querySelector('strong').textContent = row.name;
    if (CSS.supports('color', row.color)) element.style.setProperty('--rp-category-color', row.color);
    fragment.append(element);
  }
  return fragment;
}

export function renderReports(container, transactions, initial = {}) {
  let period = Object.hasOwn(periods, initial.period) ? initial.period : 'month';
  let anchor = initialDate(initial.anchor);
  let comparison = initial.comparison === 'custom' ? 'custom' : 'previous';
  let customAnchor = initial.previousAnchor ? initialDate(initial.previousAnchor) : shiftPeriod(period, anchor, -1);
  let categoryType = initial.categoryType === 'income' ? 'income' : 'expense';
  const usagePanel = initial.showUsage === false ? null : createUsagePanel();
  const categoryFor = initial.categoryFor || (row => getCategoryById(row.category));
  let transferRows = initial.transferRows ?? null;
  let familyTotals = initial.familyTotals === true;
  let transferFreshness = initial.transferFreshness ?? null;
  let threshold = initial.threshold ?? weeklyBigDefault;
  let expenseFocus = initial.expenseFocus === 'daily' ? 'daily' : 'all';
  const keepDaily = item => !isFamilyTransfer(item) && item.transfer !== true && Math.round(item.amount * 100) < Math.round(threshold * 100);

  function updateAmounts() {
    const other = comparison === 'previous' ? shiftPeriod(period, anchor, -1) : customAnchor;
    const currentTitle = periodTitle(period, anchor);
    const previousTitle = periodTitle(period, other);
    const currentList = inRange(transactions, rangeFor(period, anchor));
    const previousList = inRange(transactions, rangeFor(period, other));
    const currentTotals = totals(currentList);
    const previousTotals = totals(previousList);
    container.querySelector('.rp-metrics').innerHTML = metrics.map(metric =>
      metricCard(metric, currentTotals, previousTotals, currentTitle, previousTitle)).join('');
    const breakdown = container.querySelector('.rp-week');
    if (breakdown) {
      const currentTransfers = transferRows === null ? currentList : inRange(transferRows, rangeFor(period, anchor));
      const otherTransfers = transferRows === null ? previousList : inRange(transferRows, rangeFor(period, other));
      breakdown.querySelector('.rp-week-rows').innerHTML = weeklyRows(
        weeklyBreakdown(currentList,currentTransfers,threshold), weeklyBreakdown(previousList,otherTransfers,threshold),familyTotals,transferFreshness);
      const note = breakdown.querySelector('.rp-week-transfer-note');
      if (familyTotals) note.textContent = 'Сумма каждого семейного перевода показана один раз. В доходы и расходы семьи переводы не входят.';
      else if (transferFreshness) {
        const at = transferFreshness.verifiedAt;
        const stale = at && Date.now() - at > 95000;
        const when = at && new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(at);
        note.textContent = at ? (stale ? 'Переводы показаны по данным на ' : 'Переводы проверены: ') + when + '. Они не считаются заработком или покупками.'
          : 'Свежесть данных о переводах ещё не подтверждена. Показаны доступные записи.';
      } else note.textContent = 'Переводы показаны отдельно от покупок и заработка.';
    }
    const daily = period === 'week' && categoryType === 'expense' && expenseFocus === 'daily';
    container.querySelector('.rp-category-list').replaceChildren(categoryRows(daily?currentList.filter(keepDaily):currentList,
      daily?previousList.filter(keepDaily):previousList,categoryType,categoryFor));
    applyAmountPrivacy(container);
  }

  function render(focusAction) {
    const other = comparison === 'previous' ? shiftPeriod(period, anchor, -1) : customAnchor;
    const currentTitle = periodTitle(period, anchor);
    const previousTitle = periodTitle(period, other);
    const periodButtons = Object.entries(periods).map(([key, label]) =>
      `<button type="button" data-rp="period-${key}" aria-pressed="${key === period}">${label}</button>`).join('');

    container.innerHTML = `<div class="rp-report">
      <div class="rp-heading"><div class="rp-segment" aria-label="Длительность периода" role="group">${periodButtons}</div></div>
      <section class="rp-controls" aria-label="Периоды для сравнения">
        <div class="rp-field"><span class="rp-label">Период отчёта</span>
          <div class="rp-date-group">
            <button type="button" class="rp-square" data-rp="previous" aria-label="Назад на один период">${icon('chevron-left', 19)}</button>
            ${dateControl('main-date', anchor, currentTitle, 'Выбрать дату отчёта')}
            <button type="button" class="rp-square" data-rp="next" aria-label="Вперёд на один период">${icon('chevron-right', 19)}</button>
          </div>
        </div>
        <div class="rp-field"><label class="rp-label" for="rp-comparison">Период сравнения</label>
          <div class="rp-comparator">
            <span class="rp-select-wrap"><select id="rp-comparison" data-rp="comparison">
              <option value="previous" ${comparison === 'previous' ? 'selected' : ''}>${previousLabels[period]}</option>
              <option value="custom" ${comparison === 'custom' ? 'selected' : ''}>Другой период</option>
            </select>${icon('chevron-down', 16)}</span>
            ${comparison === 'custom' ? dateControl('custom-date', customAnchor, previousTitle, 'Выбрать дату сравнения') : ''}
          </div>
        </div>
      </section>
      <div class="rp-metrics"></div>
      ${period === 'week' ? `<section class="rp-breakdown rp-week" aria-label="Структура недели">
        <div class="rp-category-heading"><h2>Структура недели</h2><label>Крупная покупка от, ₽
          <input type="number" data-rp="large-threshold" min="1" max="1000000000" step="1" required>
          <span class="rp-threshold-mask" aria-label="Порог скрыт">••••</span></label></div>
        <p>Порог одинаков для обеих недель. Крупная покупка не обязательно разовая; это деление по сумме одной операции.</p>
        <div class="rp-week-line rp-week-label"><span></span><b>${currentTitle}</b><span>${previousTitle}</span></div>
        <div class="rp-week-rows"></div><p class="rp-week-transfer-note"></p>
        <div class="rp-segment rp-segment--small" aria-label="Какие расходы сравнивать" role="group">
          <button type="button" data-rp="focus-all" aria-pressed="${expenseFocus==='all'}">Все категории</button>
          <button type="button" data-rp="focus-daily" aria-pressed="${expenseFocus==='daily'}">Только обычные</button></div>
        </section>` : ''}
      <section class="rp-breakdown">
        <div class="rp-category-heading"><h2>Сравнение по категориям</h2>
          <div class="rp-segment rp-segment--small" role="group" aria-label="Тип операций по категориям">
            <button type="button" data-rp="type-expense" aria-pressed="${categoryType === 'expense'}">Расходы</button>
            <button type="button" data-rp="type-income" aria-pressed="${categoryType === 'income'}">Доходы</button>
          </div>
        </div>
        <div class="rp-legend"><span><i class="rp-current-key"></i>${currentTitle}</span><span><i class="rp-previous-key"></i>${previousTitle}</span></div>
        <div class="rp-category-list"></div>
      </section>
    </div>`;

    if (period === 'week') container.querySelector('[data-rp="large-threshold"]').value = threshold;
    if (usagePanel) {
      const heading = container.querySelector('.rp-heading');
      heading.append(usagePanel.toggle);
      heading.after(usagePanel.panel);
      usagePanel.refresh();
    }
    updateAmounts();
    container.querySelector('.rp-report').addEventListener('click', event => {
      const element = event.target.closest('button[data-rp]');
      if (!element) return;
      const action = element.dataset.rp;
      if (action.startsWith('period-') && action.slice(7) !== period) {
        period = action.slice(7);
        if (usagePanel) recordUsage('period_' + period);
      }
      if (action.startsWith('focus-')) { expenseFocus = action.slice(6); categoryType = 'expense'; }
      if (action.startsWith('type-')) categoryType = action.slice(5);
      if (action === 'previous' || action === 'next') anchor = shiftPeriod(period, anchor, action === 'next' ? 1 : -1);
      render(action);
    });
    container.querySelector('.rp-report').addEventListener('change', event => {
      const { value, dataset } = event.target;
      if (dataset.rp === 'large-threshold') {
        if (event.target.validity.valid && value) threshold = Number(value);
        else event.target.value = threshold;
      } else if (dataset.rp === 'comparison') {
        if (value === 'custom' && comparison !== 'custom') {
          customAnchor = shiftPeriod(period, anchor, -1);
          if (usagePanel) recordUsage('custom_compare');
        }
        comparison = value;
      } else if (dataset.rp === 'main-date' || dataset.rp === 'custom-date') {
        if (value && event.target.validity.valid) {
          if (dataset.rp === 'main-date') anchor = initialDate(value);
          else customAnchor = initialDate(value);
        }
      } else {
        return;
      }
      render(dataset.rp);
    });
    if (focusAction) container.querySelector(`[data-rp="${focusAction}"]`)?.focus({ preventScroll: true });
    initial.onChange?.({ period, anchor: new Date(anchor), previousAnchor: new Date(other), comparison, categoryType, threshold, expenseFocus });
  }

  render();
  return (updatedTransactions, info = {}) => {
    transactions = updatedTransactions;
    if (Object.hasOwn(info,'transferRows')) transferRows = info.transferRows;
    if (Object.hasOwn(info,'familyTotals')) familyTotals = info.familyTotals === true;
    if (Object.hasOwn(info,'transferFreshness')) transferFreshness = info.transferFreshness;
    updateAmounts();
  };
}
