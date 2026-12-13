import { icon } from './icons.js?v=1.14.3';
import { activeAccountId } from './account-scope.js';
import { clearUsage, getUsageSummary, startUsage, usageText } from './usage.js';

const formatDate = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const periodNames = { day: 'День', week: 'Неделя', month: 'Месяц', year: 'Год' };
const sectionNames = { overview: 'Обзор', operations: 'Операции', reports: 'Отчёты' };

function displayDate(iso) {
  return formatDate.format(new Date(iso + 'T12:00:00'));
}

function recommendations({ activeDays, counts }) {
  const count = key => counts[key] || 0;
  const proposals = [];
  if (activeDays < 3) return proposals;

  const periods = Object.keys(periodNames).sort((a, b) => count('period_' + b) - count('period_' + a));
  const preferred = periods[0];
  const selected = count('period_' + preferred);
  const totalPeriods = periods.reduce((sum, key) => sum + count('period_' + key), 0);
  if (preferred !== 'month' && selected >= 3 && selected / totalPeriods >= 0.6) {
    proposals.push(`Период по умолчанию — «${periodNames[preferred]}». Его доля среди всех выборов периода — ${selected} из ${totalPeriods}.`);
  }

  const expenses = count('save_expense');
  const incomes = count('save_income');
  const total = expenses + incomes;
  if (total >= 5 && incomes / total >= 0.75) {
    proposals.push(`Открывать форму сразу на вкладке «Доход». На неё пришлось ${incomes} из ${total} новых операций.`);
  }
  const opened = count('form_open');
  const edited = count('edit_save');
  if (opened >= 6 && opened - total >= 3 && total / opened <= 0.6) {
    proposals.push(`Попробовать черновик с продолжением ввода. Открытий формы новой операции — ${opened}, сохранённых операций — ${total}.`);
  }
  if (edited >= 3 && edited / (edited + total) >= 0.3) {
    proposals.push(`Рассмотреть предварительный просмотр полей перед сохранением. За месяц добавлено операций — ${total}, сохранено правок — ${edited}.`);
  }
  if (count('custom_compare') >= 3) {
    proposals.push(`Добавить быстрый доступ к сравнению с другим периодом. Число выборов этого режима — ${count('custom_compare')}.`);
  }
  if (count('category_create') >= 3) {
    proposals.push(`Закрепить свои категории в начале списка при вводе операции. Создано категорий за месяц — ${count('category_create')}.`);
  }

  const pages = Object.keys(sectionNames).sort((a, b) => count('page_' + b) - count('page_' + a));
  const mostVisited = pages[0];
  const visits = count('page_' + mostVisited);
  const totalVisits = pages.reduce((sum, key) => sum + count('page_' + key), 0);
  if (mostVisited !== 'overview' && visits >= 5 && visits / totalVisits >= 0.65) {
    proposals.push(`Стартовый экран — «${sectionNames[mostVisited]}». На него пришлось ${visits} из ${totalVisits} открытий разделов.`);
  }
  return proposals.slice(0, 3);
}

function noAdvice({ activeDays, counts }) {
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  return activeDays < 3 || total < 5
    ? 'Пока слишком мало наблюдений для персональной рекомендации.'
    : 'По вашим действиям подходящей замены текущим настройкам пока не видно.';
}
const countedActions = 'Учитываются открытия разделов и формы, сохранение операций, правки, создание категорий, выбор периодов и сравнения. Суммы, заметки и названия категорий в сводку не входят.';
const accountStorage = 'Дни активности и счётчики действий с устройств этого аккаунта объединяются при синхронизации. Они передаются в зашифрованном виде вместе с кошельком.';
const share = 'Чтобы поделиться сводкой с другим человеком, просмотрите её, скопируйте и отправьте самостоятельно.';

// Only the mounted panel receives remote changes. Detached report views are collectible.
const mountedPanels = new WeakMap();
window.addEventListener('kopeyka:account-usage-applied', () => {
  const panel = document.getElementById('rp-usage');
  if (panel) mountedPanels.get(panel)?.();
});

export function createUsagePanel() {
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'rp-usage-toggle';
  toggle.setAttribute('aria-controls', 'rp-usage');
  const panel = document.createElement('section');
  panel.id = 'rp-usage';
  panel.className = 'rp-usage';
  panel.setAttribute('aria-label', 'Месяц наблюдений');
  let expanded = false;
  let showText = false;
  let confirmClear = false;
  const about = activeAccountId
    ? 'Наблюдение действует один месяц для этого аккаунта. ' + accountStorage + ' ' + countedActions
    : 'В течение месяца дни активности и счётчики действий сохраняются на этом устройстве. ' + countedActions;
  const clearText = activeAccountId
    ? 'Из аккаунта будут удалены счётчики и сводки за все периоды наблюдений. На остальных устройствах удаление произойдёт при синхронизации.'
    : 'Счётчики и сводка за этот период будут удалены с устройства.';

  function announce(message) {
    panel.querySelector('[role="status"]').textContent = message;
  }

  function refresh(focusAction) {
    // Reading the summary can finalize an observation. A swipe preview is transient.
    const summary = toggle.closest('[inert]') ? null : getUsageSummary();
    if (!summary) {
      showText = false;
      confirmClear = false;
    }
    const status = summary ? (summary.complete ? 'Завершён' : 'Идёт') : '';
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.innerHTML = `${icon('list-checks', 17)}<span>Месяц наблюдений</span>${status ? '<small></small>' : ''}${icon('chevron-down', 15)}`;
    if (status) toggle.querySelector('small').textContent = status;
    panel.hidden = !expanded;
    if (!expanded) return;
    const suggestions = summary?.complete ? recommendations(summary) : [];
    const completedAdvice = suggestions.length ? suggestions.join('\n') : summary?.complete ? noAdvice(summary) : '';
    const action = (name, label, primary = false) => `<button type="button" data-usage="${name}" class="rp-usage-action${primary ? ' rp-usage-action--primary' : ''}">${label}</button>`;
    panel.innerHTML = summary ? `
      <div class="rp-usage-info"><div class="rp-usage-symbol">${icon(summary.complete ? 'check' : 'calendar-days', 20)}</div>
        <div><h2>${summary.complete ? 'Наблюдение завершено' : 'Идёт наблюдение'}</h2>
        <p>Начало — ${displayDate(summary.start)} · Завершение — ${displayDate(summary.end)}</p>
        <p>Дней с активностью — ${summary.activeDays}.</p></div></div>
      ${activeAccountId ? `<p class="rp-usage-share">${accountStorage} День с активностью на нескольких устройствах считается один раз.</p>` : ''}
      ${summary.otherPeriods ? '<p class="rp-usage-share">Показан последний период. В аккаунте также сохранены наблюдения за другие периоды.</p>' : ''}
      ${summary.complete ? '<div class="rp-advice"><h3>Предложения по настройке</h3><div data-advice></div></div>' : ''}
      <p class="rp-usage-share">${share}</p>
      <div class="rp-usage-actions">
        <button type="button" class="rp-usage-action rp-usage-action--primary" data-usage="review" aria-expanded="${showText}" aria-controls="rp-usage-summary">${showText ? 'Скрыть сводку' : 'Посмотреть сводку'}</button>
        ${action('ask-clear', summary.complete ? 'Удалить сводку' : 'Остановить и удалить')}
      </div>
      <div id="rp-usage-summary" class="rp-usage-summary" ${showText ? '' : 'hidden'}>
        <label for="rp-usage-text">Текст сводки</label>
        <textarea id="rp-usage-text" readonly rows="8"></textarea>
        ${action('copy', 'Скопировать сводку')}
      </div>
      ${confirmClear ? `<div class="rp-usage-confirm"><h3>Удалить данные наблюдений?</h3><p>${clearText}</p><div class="rp-usage-actions">${action('cancel', 'Отмена')}${action('clear', 'Удалить данные')}</div></div>` : ''}
      <p role="status" class="rp-usage-notice"></p>` : `
      <div class="rp-usage-info"><div class="rp-usage-symbol">${icon('shield-check', 20)}</div>
        <div><h2>Как вы пользуетесь Копейкой</h2><p>${about}</p></div></div>
      <p class="rp-usage-share">После месяца приложение предложит настройки по вашим привычкам. ${share}</p>
      ${action('start', 'Начать наблюдение', true)}
      <p role="status" class="rp-usage-notice"></p>`;

    if (summary?.complete) {
      const content = panel.querySelector('[data-advice]');
      if (suggestions.length) {
        const list = document.createElement('ul');
        for (const suggestion of suggestions) {
          const item = document.createElement('li');
          item.textContent = suggestion;
          list.append(item);
        }
        content.append(list);
      } else content.textContent = completedAdvice;
    }
    if (summary && showText) {
      panel.querySelector('textarea').value = usageText()
        + (summary.complete ? '\n\nПредложения по настройке\n' + completedAdvice : '');
    }
    if (focusAction) panel.querySelector(`[data-usage="${focusAction}"]`)?.focus({ preventScroll: true });
  }

  toggle.addEventListener('click', () => {
    expanded = !expanded;
    confirmClear = false;
    refresh();
  });

  panel.addEventListener('click', async event => {
    const action = event.target.closest('button[data-usage]')?.dataset.usage;
    if (action === 'start') {
      if (!startUsage()) { announce('Не удалось сохранить наблюдение на устройстве.'); return; }
      refresh('review');
      announce('Наблюдение началось.');
    } else if (action === 'review') {
      showText = !showText;
      refresh('review');
    } else if (action === 'ask-clear' || action === 'cancel') {
      confirmClear = action === 'ask-clear';
      refresh(confirmClear ? 'cancel' : 'ask-clear');
    } else if (action === 'clear') {
      if (!clearUsage()) { announce('Не удалось удалить данные. Попробуйте ещё раз.'); return; }
      confirmClear = false;
      showText = false;
      refresh('start');
      announce('Данные наблюдений удалены.');
    } else if (action === 'copy') {
      const field = panel.querySelector('textarea');
      try {
        await navigator.clipboard.writeText(field.value);
        announce('Сводка скопирована.');
      } catch {
        field.focus();
        field.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { /* Manual selection remains available. */ }
        announce(copied ? 'Сводка скопирована.' : 'Текст выделен. Используйте команду «Копировать» на устройстве.');
      }
    }
  });

  if (activeAccountId) mountedPanels.set(panel, () => {
    const focused = document.activeElement;
    const field = focused?.id === 'rp-usage-text' ? focused : null;
    const selection = field && [field.selectionStart, field.selectionEnd, field.scrollTop];
    refresh(panel.contains(focused) ? focused.dataset.usage : undefined);
    const updated = selection && panel.querySelector('#rp-usage-text');
    if (updated && showText) {
      updated.focus({ preventScroll: true });
      updated.setSelectionRange(selection[0], selection[1]);
      updated.scrollTop = selection[2];
    }
  });
  return { toggle, panel, refresh };
}
