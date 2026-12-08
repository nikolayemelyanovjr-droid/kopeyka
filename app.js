import { categories, dateKey, getTransactions, inRange, isCategoryStorageKey, money, periodTitle, rangeFor, refreshCategories, saveTransactions, shiftPeriod, totals } from './finance.js';
import { icon } from './icons.js';
import { renderBalanceChart } from './charts.js';
import { openTransaction, renderHistory, renderRows } from './transactions.js';
import { renderReports } from './reports.js';
import { recordUsage } from './usage.js';
import { mountSyncPanel } from './sync-panel.js';
import { getSyncStatus } from './sync-cloud.js';
import { activeAccountId, isAccountLocked, isCurrentScope, logicalStorageKey, accountSelectionKey } from './account-scope.js';
import { getAccountAuth, takeAccountNotice } from './account-auth.js';
import { getAccountSyncStatus, initAccountSync } from './account-sync.js';
import { initAccountAvatar } from './account-avatar.js';
import { renderAccount } from './account-panel.js';
import { getFamilyState, getPersonalTransferRows, initFamilySync, sendTransfer } from './family-sync.js';
import { renderFamily } from './family-panel.js';

const main = document.querySelector('#main');
const nav = document.querySelector('#primary-nav');
const dialog = document.querySelector('#utility-dialog');
const pages = {
  overview: ['Обзор', 'layout-dashboard'],
  operations: ['Операции', 'arrow-left-right'],
  reports: ['Отчёты', 'chart-no-axes-column-increasing'],
  family: ['Семья', 'users-round'],
  account: ['Аккаунт', 'user-round'],
};
function requiresLogin() {
  return isAccountLocked() || !isCurrentScope() || Boolean(activeAccountId && getAccountAuth()?.uid !== activeAccountId);
}
const periods = { day: 'День', week: 'Неделя', month: 'Месяц', year: 'Год' };
function visibleTransactions() {
  if (requiresLogin()) return [];
  const records = getTransactions();
  const personal = activeAccountId || getSyncStatus().connected ? records.filter(item => !item.id.startsWith('demo-')) : records;
  return activeAccountId ? personal.concat(getPersonalTransferRows()) : personal;
}
const state = { transactions: visibleTransactions(), period: 'month', anchor: new Date() };
const todayFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const phoneDateFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' });
const uppercaseFirst = text => text[0].toUpperCase() + text.slice(1);
let noticeTimer;
let historyRange = null;
let historyCategory = '';
let inviteCode = '';
const pendingInviteKey = 'kopeyka.family.pending-invite';

function captureInvite() {
  const hash = location.hash;
  if (!hash.startsWith('#family?')) return;
  const code = new URLSearchParams(hash.slice(8)).get('invite') || '';
  inviteCode = code.length <= 2048 ? code : '';
  history.replaceState(null, '', '#family');
  if (requiresLogin()) rememberInvite();
}
function rememberInvite() {
  if (inviteCode) {
    try { sessionStorage.setItem(pendingInviteKey, JSON.stringify({code: inviteCode, expires: Date.now() + 86400000})); }
    catch { /* The invitation can also be pasted after login. */ }
  }
}
function openFamilyAccount() {
  rememberInvite();
  navigate('account');
}
function consumeInvite() {
  inviteCode = '';
  try { sessionStorage.removeItem(pendingInviteKey); } catch { /* Storage is optional. */ }
}
function restoreInvite() {
  captureInvite();
  if (!activeAccountId || requiresLogin()) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingInviteKey));
    sessionStorage.removeItem(pendingInviteKey);
    if (!inviteCode && saved?.expires > Date.now() && typeof saved.code === 'string') {
      inviteCode = saved.code;
      history.replaceState(null, '', '#family');
    }
  } catch { /* A fresh link or a manually entered code still works. */ }
}

function getPage() {
  if (requiresLogin()) return 'account';
  const page = location.hash.slice(1);
  return Object.hasOwn(pages, page) ? page : 'overview';
}

function navigate(page) {
  if (getPage() === page) render();
  else location.hash = page;
}

function tell(message) {
  const notice = document.querySelector('#notice');
  notice.textContent = message;
  notice.classList.add('visible');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => notice.classList.remove('visible'), 3500);
}

function edit(transaction = null) {
  if (requiresLogin()) return;
  function currentRecords() {
    const records = getTransactions();
    if (transaction) {
      const latest = records.find(item => item.id === transaction.id);
      if (!latest || latest.shareFamilyNote !== transaction.shareFamilyNote || Object.keys(transaction).some(key => latest[key] !== transaction[key])) {
        const message = latest ? 'Операция изменилась. Откройте её заново, чтобы увидеть актуальные данные.' : 'Операция уже удалена. Закройте форму, чтобы вернуться к списку.';
        throw new DOMException(message, 'InvalidStateError');
      }
    }
    return records;
  }
  openTransaction({
    transaction,
    getFamilyContext() {
      const { group, members, uid } = getFamilyState();
      return group && !requiresLogin() ? { id: group.id, members: members.filter(member => member.id !== uid) } : null;
    },
    async onTransfer(details) {
      await sendTransfer(details);
      state.transactions = visibleTransactions();
      state.anchor = new Date(details.date + 'T12:00:00');
      render();
      tell('Перевод записан');
    },
    onSave(record) {
      const records = currentRecords().filter(item => item.id !== record.id);
      if (transaction?.id.startsWith('demo-')) record.id = 'entry-' + record.id.slice(5);
      saveTransactions([record, ...records]);
      recordUsage(transaction ? 'edit_save' : record.type === 'income' ? 'save_income' : 'save_expense');
      state.transactions = visibleTransactions();
      state.anchor = new Date(record.date + 'T12:00:00');
      render();
      tell(transaction ? 'Изменения сохранены' : 'Операция добавлена');
    },
    onDelete(id) {
      saveTransactions(currentRecords().filter(item => item.id !== id));
      state.transactions = visibleTransactions();
      render();
      tell('Операция удалена');
    },
  });
}

function plural(count, one, few, many) {
  const category = new Intl.PluralRules('ru-RU').select(count);
  return category === 'one' ? one : category === 'few' ? few : many;
}

function amountMarkup(value, className = 'stat-value') {
  const amount = money(value);
  const number = amount.slice(0, -2);
  return `<strong class="${className}${amount.length > 11 ? ' long-value' : ''}" style="--value-length:${amount.length}">${number}&nbsp;<span class="currency">₽</span></strong>`;
}

function activityBars(records, range, type) {
  const values = Array(12).fill(0);
  const start = range.start.getTime();
  const now = Date.now();
  let end = range.end.getTime();
  if (now > start && now < end) end = now;
  const dated = records.map(item => ({
    amount: item.amount, time: new Date(item.date + 'T' + item.time + ':00').getTime()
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
  const noun = incoming ? plural(count, 'поступление', 'поступления', 'поступлений') : plural(count, 'списание', 'списания', 'списаний');
  return `<article class="stat-card flow-card stat-${type}">
    <div class="flow-icon">${icon(incoming ? 'arrow-down-left' : 'arrow-up-right', 21)}</div>
    <div class="flow-body"><span class="stat-label">${label}</span>${amountMarkup(value)}</div>
    <div class="flow-activity">${activityBars(records, range, type)}<span class="flow-count">${count} ${noun}</span></div>
  </article>`;
}

function expenseBreakdown(list) {
  return categories.filter(category => category.type === 'expense').map(category => ({
    ...category,
    amount: totals(list.filter(item => item.category === category.id)).expense,
  })).filter(category => category.amount > 0).sort((a, b) => b.amount - a.amount);
}

function donutCategories(list) {
  if (list.length <= 5) return list;
  const amount = list.slice(4).reduce((total, item) => total + item.amount, 0);
  return [...list.slice(0, 4), { name: 'Остальное', color: '#c5c6d3', amount }];
}

function donut(shown, sum) {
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
  return `<svg class="breakdown-donut" viewBox="0 0 184 184" role="img" aria-label="Расходы по категориям, всего ${fullAmount}">
    ${segments || '<circle cx="92" cy="92" r="72" stroke="#eeecf3" stroke-width="22" fill="none"/>'}
    <text x="92" y="85" text-anchor="middle" fill="#747482" font-family="inherit" font-size="12">Всего</text>
    <text x="92" y="108" text-anchor="middle" fill="#252438" font-family="inherit" font-size="${size}" font-weight="650" letter-spacing="-.7">${centerText}</text>
    </svg><div class="donut-key">${shown.length ? shown.map(item => `<div class="key-item"><i class="key-swatch" style="background:${item.color}"></i><span class="key-name"></span><b>${Math.round(item.amount / sum * 100)}%</b></div>`).join('') : '<span class="empty-compact">Расходов пока нет</span>'}</div>`;
}

function showDialog(title, body, buttons = '') {
  dialog.innerHTML = `<header class="utility-head"><h2 id="utility-title">${title}</h2><button type="button" class="icon-button" aria-label="Закрыть" data-close>${icon('x', 17)}</button></header>${body}${buttons}`;
  dialog.setAttribute('aria-labelledby', 'utility-title');
  dialog.querySelectorAll('[data-close]').forEach(button => button.onclick = () => dialog.close());
  dialog.showModal();
}

function showCategories(breakdown, range) {
  const rows = breakdown.map(category => `<button class="detail-row" type="button">
    <i class="key-swatch" style="background:${category.color}"></i><span class="detail-name"></span><b>${money(category.amount)}</b>${icon('chevron-right', 15)}
  </button>`).join('');
  showDialog('Расходы по категориям', rows || '<p>За выбранный период расходов пока нет.</p>');
  dialog.querySelectorAll('.detail-row').forEach((button, index) => {
    const category = breakdown[index];
    button.dataset.category = category.id;
    button.querySelector('.detail-name').textContent = category.name;
    button.onclick = () => {
      historyRange = range;
      historyCategory = button.dataset.category;
      dialog.close();
      navigate('operations');
    };
  });
}

function changeDashboardPeriod(next) {
  if (!Object.hasOwn(periods, next)) return;
  if (state.period !== next) {
    state.period = next;
    recordUsage('period_' + next);
  }
  render();
}

function openPeriodMenu() {
  const wrap = document.querySelector('.period-wrap');
  const button = wrap.querySelector('.period-button');
  const existing = wrap.querySelector('.period-menu');
  if (existing) {
    existing.remove();
    button.setAttribute('aria-expanded', 'false');
    return;
  }
  const menu = document.createElement('div');
  menu.className = 'period-menu';
  menu.innerHTML = `<div class="period-switch" role="group" aria-label="Длительность периода">${Object.entries(periods).map(([key,name]) => `<button data-period="${key}" aria-pressed="${key === state.period}">${name}</button>`).join('')}</div>
    <label>Выбрать дату<input type="date" value="${dateKey(state.anchor)}"></label>
    <div class="period-menu-foot"><button class="icon-button" data-step="-1" aria-label="Предыдущий период">${icon('chevron-left',17)}</button>
    <button class="outlined-button" data-today>Текущий период</button>
    <button class="icon-button" data-step="1" aria-label="Следующий период">${icon('chevron-right',17)}</button></div>`;
  wrap.append(menu);
  button.setAttribute('aria-expanded', 'true');
  menu.querySelectorAll('[data-period]').forEach(item => item.onclick = () => changeDashboardPeriod(item.dataset.period));
  menu.querySelector('input').onchange = event => { if (event.target.valueAsDate) { state.anchor = new Date(event.target.value + 'T12:00:00'); render(); } };
  menu.querySelectorAll('[data-step]').forEach(item => item.onclick = () => { state.anchor = shiftPeriod(state.period, state.anchor, Number(item.dataset.step)); render(); });
  menu.querySelector('[data-today]').onclick = () => { state.anchor = new Date(); render(); };
}

function renderDashboard() {
  const { period, anchor } = state;
  const range = rangeFor(period, anchor);
  const list = inRange(state.transactions, range);
  const { income, expense, net } = totals(list);
  const breakdown = expenseBreakdown(list);
  const slices = donutCategories(breakdown);
  const selectOptions = Object.entries(periods).map(([key,label]) => `<option value="${key}" ${key === period ? 'selected' : ''}>${label}</option>`).join('');
  const n = list.length;
  main.innerHTML = `<section class="stat-grid" aria-label="Итоги периода">
      <article class="stat-card stat-balance">
        <div class="balance-copy">
          <div class="balance-label"><span>${icon('wallet',17)}</span>Баланс за период</div>
          ${amountMarkup(net)}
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
        <label class="compact-select"><select id="chart-period" aria-label="Период обзора">${selectOptions}</select>${icon('chevron-down',12)}</label></header>
        <div class="plot-label"><i class="line-key"></i>Баланс, ₽</div><div id="balance-chart"></div>
        <button class="panel-foot" id="compare"><span>${icon('arrow-left-right',16)}Сравнить периоды</span>${icon('arrow-right',16)}</button>
      </section>
      <section class="panel expense-panel">
        <header class="panel-head"><h2>Расходы по категориям</h2></header>
        <div class="donut-body">${donut(slices, expense)}</div>
        <button class="panel-foot" id="all-categories"><span>${icon('layers',16)}Все категории</span>${icon('arrow-right',16)}</button>
      </section>
    </div>
    <section class="panel recent-panel">
      <header class="panel-head recent-head"><h2>Последние операции</h2><button id="all-operations" class="panel-link" aria-label="Все операции"><span class="all-desktop">Все операции</span><span class="all-mobile">Все</span> ${icon('arrow-right',15)}</button></header>
      <div class="recent-list"></div>
    </section>`;
  main.querySelectorAll('.key-name').forEach((label, index) => {
    label.textContent = slices[index].name;
  });
  renderBalanceChart(document.querySelector('#balance-chart'), list, period, anchor);
  main.querySelector('.recent-list').append(renderRows(list, edit));
  main.querySelector('#compare').onclick = () => navigate('reports');
  main.querySelector('#all-categories').onclick = () => showCategories(breakdown, range);
  main.querySelector('#all-operations').onclick = () => { historyRange = null; historyCategory = ''; navigate('operations'); };
  main.querySelector('#chart-period').onchange = event => changeDashboardPeriod(event.target.value);
}

function renderPageHeader(page) {
  const titles = { overview: 'Финансовый обзор', operations: 'Операции', reports: 'Отчёты', family: 'Семейный бюджет', account: 'Аккаунт' };
  const context = document.querySelector('#page-context');
  document.querySelector('.page-intro').classList.toggle('overview-intro', page === 'overview');
  document.querySelector('#page-title').textContent = titles[page];
  const slot = document.querySelector('#period-slot');
  slot.replaceChildren();
  if (page === 'overview') {
    context.innerHTML = `<span class="long-date">${uppercaseFirst(todayFormat.format(new Date()).replace(/\s?г\.$/, ''))}</span>
      <span class="phone-date">${uppercaseFirst(phoneDateFormat.format(new Date()))}</span>`;
    if (state.transactions.some(item => item.id.startsWith('demo-'))) {
      const demo = document.createElement('button');
      demo.className = 'demo-label';
      demo.textContent = 'Демоданные';
      demo.onclick = () => document.querySelector('#demo-control').click();
      context.append(demo);
    }
    const title = periodTitle(state.period, state.anchor);
    slot.innerHTML = `<div class="period-wrap"><button class="period-button" aria-expanded="false" aria-label="Выбрать период: ${title}">${icon('calendar-days',16)}<span>${title}</span>${icon('chevron-down',14)}</button></div>`;
    slot.querySelector('button').onclick = openPeriodMenu;
  } else {
    context.textContent = page === 'account' || page === 'family' ? '' : page === 'reports' ? 'Сравнение доходов и расходов по периодам'
      : historyRange ? periodTitle(state.period, state.anchor) : 'История доходов и расходов';
    if (page === 'operations' && historyRange) {
      slot.innerHTML = '<button class="outlined-button" id="clear-range">За всё время</button>';
      slot.firstElementChild.onclick = () => { historyCategory = ''; historyRange = null; render(); };
    }
  }
}

function render() {
  const page = getPage();
  renderPageHeader(page);
  document.body.classList.toggle('account-locked', requiresLogin());
  nav.innerHTML = Object.entries(pages).filter(([key]) => !requiresLogin() || key === 'account').map(([key, [name, glyph]]) =>
    `<a class="nav-item" href="#${key}" aria-label="${name}" title="${name}" ${key === page ? 'aria-current="page"' : ''}>${icon(glyph,17)}<span>${name}</span></a>`).join('');
  document.title = pages[page][0] + ' — Копейка';
  if (page === 'account') {
    renderAccount(main, { openLegacySync: !activeAccountId && !requiresLogin() ? openSync : null });
  } else if (page === 'family') {
    renderFamily(main, {inviteCode, openAccount: openFamilyAccount, onInviteConsumed: consumeInvite});
  } else if (page === 'reports') {
    renderReports(main, state.transactions, { period: state.period, anchor: state.anchor });
  } else if (page === 'operations') {
    const list = historyRange ? inRange(state.transactions, historyRange) : state.transactions;
    renderHistory(main, list, edit, historyCategory);
  } else renderDashboard();
  document.querySelector('#demo-control').hidden = page === 'account' || page === 'family' || !state.transactions.some(item => item.id.startsWith('demo-'));
}

document.querySelector('#new-transaction').onclick = () => edit();
document.querySelector('#demo-control').onclick = () => {
  showDialog('Убрать демоданные?', '<p>Примеры доходов и расходов будут удалены. Ваши собственные операции сохранятся.</p>',
    '<div class="utility-actions"><button class="outlined-button" data-close>Отмена</button><button class="primary-action" id="remove-demo">Убрать примеры</button></div>');
  dialog.querySelector('#remove-demo').onclick = () => {
    try {
      saveTransactions(getTransactions().filter(item => !item.id.startsWith('demo-')));
      state.transactions = visibleTransactions();
      dialog.close(); render(); tell('Демоданные удалены');
    } catch { dialog.close(); tell('Не удалось сохранить изменения на устройстве'); }
  };
};
dialog.addEventListener('click', event => { if (event.target === dialog && !event.target.closest('.utility-head')) {
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
} });
nav.addEventListener('click', event => {
  if (event.target.closest('a')?.hash === '#operations') {
    historyRange = null; historyCategory = '';
    if (getPage() === 'operations') render();
  }
});
let lastViewedPage;
function showPage() {
  const page = getPage();
  render();
  if (page !== lastViewedPage && !requiresLogin()) {
    lastViewedPage = page;
    recordUsage('page_' + page);
  }
}
function handleRoute() {
  captureInvite();
  if (location.hash === '#sync' && (activeAccountId || requiresLogin())) {
    history.replaceState(null, '', '#account');
    showPage();
  } else if (location.hash === '#sync') {
    history.replaceState(null, '', '#overview');
    showPage();
    openSync();
  } else {
    showPage();
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', handleRoute);
let transferSignature = '';
window.addEventListener('kopeyka:family-changed', () => {
  if (!isCurrentScope()) return;
  const page = getPage();
  const signature = JSON.stringify(getPersonalTransferRows());
  const changed = signature !== transferSignature;
  transferSignature = signature;
  if (changed) state.transactions = visibleTransactions();
  if (page === 'family' || (changed && page !== 'account')) render();
});
window.addEventListener('kopeyka:sync-applied', () => {
  state.transactions = visibleTransactions();
  if (getPage() !== 'account') render();
});
function verifyPageScope() {
  if (isCurrentScope()) return true;
  document.body.hidden = true;
  location.reload();
  return false;
}
window.addEventListener('pageshow', verifyPageScope);
window.addEventListener('storage', event => {
  if ((event.key === accountSelectionKey || event.key === null) && !verifyPageScope()) return;
  const key = logicalStorageKey(event.key);
  if (key === undefined) return;
  if (key === null || isCategoryStorageKey(key)) {
    refreshCategories();
    window.dispatchEvent(new Event('kopeyka:categories-changed'));
  }
  if (key === null || key === 'kopeyka.transactions.v1') {
    state.transactions = visibleTransactions();
    if (getPage() !== 'account') render();
  }
});
document.addEventListener('click', event => {
  const menu = document.querySelector('.period-menu');
  if (menu && !event.target.closest('.period-wrap')) openPeriodMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.querySelector('.period-menu')) { openPeriodMenu(); document.querySelector('.period-button').focus(); }
});
const isAndroidApp = location.hostname === 'appassets.androidplatform.net';
const download = document.querySelector('#android-download');
download.hidden = isAndroidApp;
download.innerHTML = icon('smartphone', 17) + '<span>Скачать для Android</span>';
document.querySelector('#phone-download').hidden = isAndroidApp;
const syncButton = document.querySelector('#sync-open');
const openSync = mountSyncPanel(null);
syncButton.addEventListener('click', () => {
  if (activeAccountId || requiresLogin()) navigate('account');
  else openSync();
});
syncButton.querySelector('.account-icon').innerHTML = icon('arrow-left-right', 20);
let walletConnected = getSyncStatus().connected;
function showSyncStatus() {
  const { connected, phase } = activeAccountId
    ? { connected: true, phase: getAccountSyncStatus().phase }
    : getSyncStatus();
  const labels = { pending: 'Ожидает отправки', syncing: 'Обмен данными', ok: 'Синхронизировано', offline: 'Нет сети', error: 'Проверьте подключение' };
  const label = connected ? (labels[phase] || 'Подключено') : 'На этом устройстве';
  syncButton.dataset.phase = connected ? phase : 'off';
  syncButton.querySelector('#sync-state').textContent = label;
  syncButton.title = 'Синхронизация · ' + label;
  if (walletConnected !== connected) {
    walletConnected = connected;
    state.transactions = visibleTransactions();
    render();
  }
}
window.addEventListener('kopeyka:sync-status', showSyncStatus);
window.addEventListener('kopeyka:account-sync-status', showSyncStatus);
showSyncStatus();
const phoneLayout = matchMedia('(max-width: 760px)');
const newAction = document.querySelector('#new-transaction');
const periodSlot = document.querySelector('#period-slot');
function positionControls() {
  document.querySelector(phoneLayout.matches ? '#phone-action' : '#wide-action').append(newAction);
  document.querySelector(phoneLayout.matches ? '#phone-tools' : '.page-tools').append(periodSlot);
  document.querySelector(phoneLayout.matches ? '#phone-sync' : '#wide-sync').append(syncButton);
}
phoneLayout.addEventListener('change', positionControls);
positionControls();
restoreInvite();
handleRoute();
const accountNotice = takeAccountNotice();
if (accountNotice) tell(accountNotice);
if (activeAccountId && !requiresLogin()) {
  initAccountSync();
  initAccountAvatar();
  initFamilySync();
}
if ('serviceWorker' in navigator && location.hostname !== 'appassets.androidplatform.net') {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(error => console.warn('Офлайн-режим недоступен', error)));
}
