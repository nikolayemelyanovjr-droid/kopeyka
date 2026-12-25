import { dateKey, getTransactions, inRange, isCategoryStorageKey, periodTitle, refreshCategories, saveTransactions, shiftPeriod } from './finance.js';
import { icon } from './icons.js?v=1.14.3';
import { mountAmountVisibility } from './amount-privacy.js';
import { overviewPeriods as periods, renderOverview } from './overview.js?v=20261216';
import { openTransaction, renderHistory } from './transactions.js?v=20261216';
import { renderReports } from './reports.js?v=20261222';
import { recordUsage } from './usage.js';
import { mountSyncPanel } from './sync-panel.js?v=1.14.3';
import { getSyncStatus } from './sync-cloud.js';
import { activeAccountId, isAccountLocked, isCurrentScope, logicalStorageKey, accountSelectionKey } from './account-scope.js';
import { getAccountAuth, takeAccountNotice } from './account-auth.js';
import { getAccountSyncStatus, initAccountSync } from './account-sync.js';
import { initAccountAvatar } from './account-avatar.js';
import { renderAccount } from './account-panel.js?v=1.14.3';
import { getFamilyState, getPersonalTransferFreshness, getPersonalTransferRows, initFamilySync, wakeFamilySync, sendTransfer } from './family-sync.js?v=20261216';
import { renderFamily } from './family-panel.js?v=20261222';

import { mountSectionSwipe } from './section-swipe.js?v=3';

const main = document.querySelector('#main');
const amountVisibility = mountAmountVisibility();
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
function visibleTransactions() {
  if (requiresLogin()) return [];
  const records = getTransactions();
  const personal = activeAccountId || getSyncStatus().connected ? records.filter(item => !item.id.startsWith('demo-')) : records;
  return activeAccountId ? personal.concat(getPersonalTransferRows()) : personal;
}
const state = { transactions: visibleTransactions(), period: 'month', anchor: new Date() };
// Report view choices belong to this wallet and tab, not to the synced ledger.
const reportPreferencesKey = 'kopeyka.report-view.v1.' +
  (activeAccountId ? 'account.' + encodeURIComponent(activeAccountId) : 'guest');
const reportDate = value =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  dateKey(new Date(value + 'T12:00:00')) === value ? value : undefined;
function loadReportPreferences() {
  if (requiresLogin()) return null;
  try {
    const saved = JSON.parse(sessionStorage.getItem(reportPreferencesKey));
    const anchor = reportDate(saved?.anchor);
    if (!anchor || !Object.hasOwn(periods, saved.period)) return null;
    const previousAnchor = reportDate(saved.previousAnchor);
    return {
      period: saved.period, anchor, previousAnchor,
      comparison: saved.comparison === 'custom' && previousAnchor ? 'custom' : 'previous',
      categoryType: saved.categoryType === 'income' ? 'income' : 'expense',
      expenseFocus: saved.expenseFocus === 'daily' ? 'daily' : 'all',
      threshold: Number.isInteger(saved.threshold) && saved.threshold >= 1 && saved.threshold <= 1000000000
        ? saved.threshold : undefined,
    };
  } catch { return null; }
}
let reportPreferences = loadReportPreferences();
function rememberReportPreferences(next) {
  if (requiresLogin() || getPage() !== 'reports') return;
  reportPreferences = {
    ...next, anchor: dateKey(next.anchor), previousAnchor: dateKey(next.previousAnchor),
  };
  try { sessionStorage.setItem(reportPreferencesKey, JSON.stringify(reportPreferences)); }
  catch { /* Navigation still retains the view in memory. */ }
}

const todayFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const phoneDateFormat = new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' });
const uppercaseFirst = text => text[0].toUpperCase() + text.slice(1);
let noticeTimer;
let historyRange = null;
let historyCategory = '';
let historyType = 'all';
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

function showDialog(title, body, buttons = '') {
  dialog.innerHTML = `<header class="utility-head"><h2 id="utility-title">${title}</h2><button type="button" class="icon-button" aria-label="Закрыть" data-close>${icon('x', 17)}</button></header>${body}${buttons}`;
  dialog.setAttribute('aria-labelledby', 'utility-title');
  dialog.querySelectorAll('[data-close]').forEach(button => button.onclick = () => dialog.close());
  dialog.showModal();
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

function renderDashboard(container) {
  renderOverview(container, {
    transactions: state.transactions, period: state.period, anchor: state.anchor,
    onPeriodChange: changeDashboardPeriod,
    onReports: () => navigate('reports'),
    onTransaction: edit,
    onOperations() {
      historyRange = null;
      historyCategory = '';
      historyType = 'all';
      navigate('operations');
    },
    onCategory(categoryId, range, type) {
      historyRange = range;
      historyCategory = categoryId;
      historyType = type;
      navigate('operations');
    },
  });
}

function renderPageHeader(page, intro, slot) {
  const titles = { overview: 'Финансовый обзор', operations: 'Операции', reports: 'Отчёты', family: 'Семейный бюджет', account: 'Аккаунт' };
  const context = intro.querySelector('.intro-date');
  intro.classList.toggle('overview-intro', page === 'overview');
  intro.querySelector('h1').textContent = titles[page];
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
      slot.firstElementChild.onclick = () => { historyCategory = ''; historyRange = null; historyType = 'all'; render(); };
    }
  }
}

function renderSection(page, container, preview = false) {
  if (page === 'account') {
    renderAccount(container, { openLegacySync: !activeAccountId && !requiresLogin() ? openSync : null });
  } else if (page === 'family') {
    renderFamily(container, {inviteCode, openAccount: openFamilyAccount, onInviteConsumed: consumeInvite});
  } else if (page === 'reports') {
    return renderReports(container, state.transactions, {
      period: state.period, anchor: state.anchor, ...reportPreferences,
      transferFreshness: getPersonalTransferFreshness(),
      onPreferencesChange: preview ? undefined : rememberReportPreferences,
    });
  } else if (page === 'operations') {
    const list = historyRange ? inRange(state.transactions, historyRange) : state.transactions;
    renderHistory(container, list, edit, historyCategory, historyType);
  } else renderDashboard(container);
}

function hideDemoControl(page) {
  return page === 'account' || page === 'family' || !state.transactions.some(item => item.id.startsWith('demo-'));
}

const intro = document.querySelector('.page-intro');
const footer = document.querySelector('.page-footer');
const garland = document.querySelector('.christmas-garland');
const phoneLayout = matchMedia('(max-width: 760px)');
const periodSlot = document.querySelector('#period-slot');

// Draw a fresh destination, without cloning an open form or changing the active route.
function renderPreview(page, pane) {
  const heading = intro.cloneNode(true);
  const tools = heading.querySelector('.page-tools');
  tools.replaceChildren();
  const content = document.createElement('div');
  content.className = 'app-main';
  const foot = footer.cloneNode(true);
  foot.querySelector('#demo-control').hidden = hideDemoControl(page);
  foot.querySelector('#phone-download').classList.add('preview-download');
  for (const clone of [heading, foot]) {
    clone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
  }
  pane.append(garland.cloneNode(true), heading, content, foot);
  renderPageHeader(page, heading, phoneLayout.matches ? document.createElement('div') : tools);
  renderSection(page, content, true);
}

let updatePersonalReport = null;
function render() {
  const page = getPage();
  renderPageHeader(page, intro, periodSlot);
  document.body.classList.toggle('account-locked', requiresLogin());
  nav.innerHTML = Object.entries(pages).filter(([key]) => !requiresLogin() || key === 'account').map(([key, [name, glyph]]) =>
    `<a class="nav-item" href="#${key}" aria-label="${name}" title="${name}" ${key === page ? 'aria-current="page"' : ''}>${icon(glyph,17)}<span>${name}</span></a>`).join('');
  document.title = pages[page][0] + ' — Копейка';
  updatePersonalReport = renderSection(page, main);
  document.querySelector('#demo-control').hidden = hideDemoControl(page);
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
    historyRange = null; historyCategory = ''; historyType = 'all';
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
    if (page === 'family') wakeFamilySync();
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
mountSectionSwipe(document.querySelector('.workspace-shell'), {
  sections: Object.keys(pages), currentSection: getPage, enabled: () => !requiresLogin(),
  renderPreview,
  navigate(page) {
    // Complete routing synchronously so a second swipe can start immediately.
    history.pushState(null, '', '#' + page);
    handleRoute();
  },
});
let transferSignature = '';
window.addEventListener('kopeyka:family-changed', () => {
  if (!isCurrentScope()) return;
  const page = getPage();
  const signature = JSON.stringify(getPersonalTransferRows());
  const changed = signature !== transferSignature;
  transferSignature = signature;
  if (changed) state.transactions = visibleTransactions();
  if (page === 'reports' && updatePersonalReport && !requiresLogin()) updatePersonalReport(state.transactions, {transferFreshness:getPersonalTransferFreshness()});
  else if (page === 'family' || (changed && page !== 'account')) render();
});
window.addEventListener('kopeyka:sync-applied', () => {
  state.transactions = visibleTransactions();
  const page = getPage();
  if (page === 'reports' && updatePersonalReport && !requiresLogin()) updatePersonalReport(state.transactions);
  else if (page !== 'account') render();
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
const newAction = document.querySelector('#new-transaction');
function positionControls() {
  document.querySelector(phoneLayout.matches ? '#phone-action' : '#wide-action').append(newAction);
  document.querySelector(phoneLayout.matches ? '#phone-tools' : '.page-tools').append(periodSlot);
  document.querySelector(phoneLayout.matches ? '#phone-sync' : '#wide-sync').before(amountVisibility);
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
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js?v=34').catch(error => console.warn('Офлайн-режим недоступен', error)));
}
