import { icon } from './icons.js';
import { SUPABASE_KEY, SUPABASE_URL } from './account-config.js';
import {
  accountChangePassword, accountLogin, accountLogout, accountSignup, getAccountAuth,
} from './account-auth.js';
import {
  getAccountName, getAccountSyncStatus, setAccountName, syncAccountNow,
} from './account-sync.js';
import {
  activeAccountId, importLegacyWallet, isAccountLocked, legacyImportInfo,
} from './account-scope.js';

const mounted = new WeakMap();
const lastSyncDate = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
});
const statusLabels = {
  off: 'Ожидает подключения', pending: 'Изменения ждут отправки', syncing: 'Идёт синхронизация',
  ok: 'Данные синхронизированы', offline: 'Изменения сохраняются на устройстве', error: 'Ошибка синхронизации',
};

function field(id, label, type, autocomplete, options = '') {
  return `<div class="ac-field"><label for="ac-${id}">${label}</label>
    <input id="ac-${id}" name="${id}" type="${type}" autocomplete="${autocomplete}" ${options}></div>`;
}

function action(key, label, style = 'secondary') {
  return `<button type="button" class="ac-button ac-${style}" data-ac="${key}">${label}</button>`;
}

function submit(label) {
  return `<button type="submit" class="ac-button ac-primary">${label}</button>`;
}

function notice() {
  return '<p class="ac-notice" role="status" aria-live="polite"></p>';
}

function editRow(key, title, detail, symbol) {
  return `<button type="button" class="ac-row" data-ac="${key}">
    <span class="ac-row-icon">${icon(symbol, 18)}</span><span class="ac-row-copy"><b>${title}</b><small>${detail}</small></span>
    ${icon('chevron-right', 17)}</button>`;
}

function errorMessage(error) {
  return error?.message || 'Не удалось сохранить изменения. Попробуйте ещё раз.';
}

export function renderAccount(container, { openLegacySync } = {}) {
  const prior = mounted.get(container);
  if (prior?.root.parentElement === container) {
    prior.refresh();
    return;
  }
  prior?.dispose();
  const root = document.createElement('div');
  root.className = 'ac-panel';
  container.replaceChildren(root);
  let page = 'login';
  let uid = '';
  let busy = false;
  let enteredEmail = '';
  let locked = false;
  let disposed = false;

  function account() {
    const auth = getAccountAuth();
    return auth && auth.uid === activeAccountId && !isAccountLocked() ? auth : null;
  }

  function formAuth() {
    const signup = page === 'signup';
    return `<section class="ac-card ac-guest" aria-label="Доступ к аккаунту">
      <div class="ac-tabs" role="group" aria-label="Действие с аккаунтом">
        <button type="button" data-ac="login" aria-pressed="${!signup}">Вход</button>
        <button type="button" data-ac="signup" aria-pressed="${signup}">Регистрация</button>
      </div>
      <h2>${signup ? 'Создать аккаунт' : 'Войти в аккаунт'}</h2>
      <p class="ac-description">${signup ? 'Один аккаунт для ваших финансов на телефоне и в браузере.' : locked ? 'Войдите, чтобы открыть свой кошелёк на этом устройстве.' : 'Войдите, чтобы открыть один кошелёк на своих устройствах.'}</p>
      ${SUPABASE_KEY && SUPABASE_URL ? '' : '<p class="ac-config">Вход и регистрация станут доступны после подключения сервера аккаунтов.</p>'}
      <form class="ac-form" data-form="${page}">
        ${signup ? field('name', 'Имя', 'text', 'name', 'maxlength="60" required') : ''}
        ${field('email', 'Электронная почта', 'email', 'email', 'required autocapitalize="none" spellcheck="false"')}
        ${field('password', 'Пароль', 'password', signup ? 'new-password' : 'current-password', signup ? 'minlength="10" required aria-describedby="ac-pw-hint"' : 'required')}
        ${signup ? '<p class="ac-hint" id="ac-pw-hint">Не менее 10 символов. Сохраните пароль в менеджере паролей. Он понадобится, чтобы открыть кошелёк на новом устройстве.</p>' : ''}
        ${submit(signup ? 'Создать аккаунт' : 'Войти')}
      </form>${notice()}</section>
      ${!locked && typeof openLegacySync === 'function' ? `<details class="ac-card ac-legacy"><summary>Локальный кошелёк</summary>
        <p>Если вы уже настроили синхронизацию через GitHub, здесь можно открыть её параметры.</p>
        ${action('legacy', 'Настройки синхронизации GitHub')}</details>` : ''}`;
  }

  function confirmation() {
    return `<section class="ac-card ac-guest"><span class="ac-symbol">${icon('shield-check', 24)}</span>
      <h2 tabindex="-1" data-title>Проверьте почту</h2>
      <p class="ac-description">Откройте письмо для <strong data-confirm-email></strong> и подтвердите адрес по ссылке. Затем вернитесь в приложение и войдите с паролем.</p>
      <div class="ac-actions">${action('login', 'Перейти ко входу', 'primary')}</div>${notice()}</section>`;
  }

  function editForm() {
    if (page === 'name') return `<form class="ac-form ac-editor" data-form="name" aria-label="Изменить имя">
      ${field('name', 'Имя', 'text', 'name', 'maxlength="60"')}
      <div class="ac-actions">${submit('Сохранить имя')}${action('profile', 'Отмена')}</div></form>`;
    if (page === 'password') return `<form class="ac-form ac-editor" data-form="password" aria-label="Изменить пароль">
      ${field('current-password', 'Текущий пароль', 'password', 'current-password', 'required')}
      ${field('new-password', 'Новый пароль', 'password', 'new-password', 'minlength="10" required aria-describedby="ac-pw-hint"')}
      <p class="ac-hint" id="ac-pw-hint">Не менее 10 символов.</p>
      ${field('confirm-password', 'Подтвердите новый пароль', 'password', 'new-password', 'required')}
      <div class="ac-actions">${submit('Сохранить пароль')}${action('profile', 'Отмена')}</div></form>`;
    return '';
  }

  function importView(info) {
    if (info?.error) return `<section class="ac-card ac-transfer"><h2>Данные до входа</h2><p data-import-error></p></section>`;
    if (!info?.available && !info?.completed) return '';
    if (info.completed) return `<div class="ac-imported">${icon('check', 17)}Данные локального кошелька перенесены</div>`;
    return `<section class="ac-card ac-transfer"><h2>Данные до входа</h2>
      <p>В локальном кошельке на этом устройстве есть данные, которые можно добавить в аккаунт.</p>
      <div class="ac-import-info"><span>Операций <b data-import-transactions></b></span><span>Своих категорий <b data-import-categories></b></span></div>
      ${info.hasUsage ? '<p class="ac-transfer-stat">Также в аккаунт будет перенесена статистика «Месяц наблюдений».</p>' : ''}
      ${page === 'transfer' ? `<div class="ac-confirm"><h3>Перенести данные в этот аккаунт?</h3>
        <p>Выбранный аккаунт получит данные локального кошелька${info.hasUsage ? ' вместе со статистикой наблюдений' : ''}. Их можно будет открыть на других ваших устройствах после синхронизации.</p>
        <div class="ac-actions">${action('import', 'Подтвердить перенос', 'primary')}${action('profile', 'Отмена')}</div></div>`
        : `<div class="ac-actions">${action('transfer', 'Перенести в аккаунт')}</div>`}
      </section>`;
  }

  function settings(info) {
    return `<div class="ac-layout"><section class="ac-card ac-profile">
      <div class="ac-profile-head"><div class="ac-avatar" aria-hidden="true"></div>
        <div class="ac-who"><h2 data-name></h2><p data-email></p></div></div>
      <div class="ac-row-list">
        ${editRow('name', 'Изменить имя', 'Как к вам обращаться', 'user-round')}
        ${page === 'name' ? editForm() : ''}
        ${editRow('password', 'Изменить пароль', 'Безопасность аккаунта', 'shield-check')}
        ${page === 'password' ? editForm() : ''}
      </div>
      ${page === 'logout' ? `<div class="ac-confirm"><h3>Выйти на этом устройстве?</h3>
        <p data-logout-hint></p><div class="ac-actions">${action('confirm-logout', 'Выйти из аккаунта', 'danger')}${action('profile', 'Отмена')}</div></div>`
        : `<div class="ac-signout">${action('logout', 'Выйти из аккаунта', 'plain')}</div>`}
      ${notice()}
    </section>
    <div class="ac-side"><section class="ac-card ac-state">
      <div class="ac-card-title"><h2>Синхронизация</h2><span class="ac-network"></span></div>
      <p class="ac-phase"></p><p class="ac-sync-time"></p><p class="ac-sync-error" hidden></p>
      <div class="ac-actions">${action('sync', 'Обновить')}</div></section>
      ${importView(info)}
    </div></div>`;
  }

  function tell(message, failed = false) {
    const target = root.querySelector('.ac-notice');
    if (!target) return;
    target.classList.toggle('ac-failure', failed);
    target.textContent = message;
  }

  function updateStatus() {
    const network = root.querySelector('.ac-network');
    if (!network) return;
    const state = getAccountSyncStatus();
    const online = navigator.onLine && state.phase !== 'offline';
    network.textContent = online ? 'В сети' : 'Без сети';
    network.classList.toggle('ac-offline', !online);
    root.querySelector('.ac-phase').textContent = statusLabels[state.phase] || 'Ожидает синхронизации';
    const date = state.lastSync ? new Date(state.lastSync) : null;
    root.querySelector('.ac-sync-time').textContent = date && Number.isFinite(date.getTime())
      ? 'Последнее обновление — ' + lastSyncDate.format(date) : '';
    const error = root.querySelector('.ac-sync-error');
    error.hidden = !state.error;
    error.textContent = state.error || '';
    const sync = root.querySelector('[data-ac=sync]');
    if (sync) sync.disabled = busy || state.phase === 'syncing';
    const logoutHint = root.querySelector('[data-logout-hint]');
    if (logoutHint) logoutHint.textContent = state.phase === 'ok'
      ? 'Для следующего доступа к кошельку потребуются почта и пароль.'
      : 'Проверьте состояние синхронизации, чтобы последние изменения были доступны на других устройствах. Для следующего входа потребуются почта и пароль.';
  }

  function updateProfile(auth) {
    if (!auth || !root.querySelector('[data-name]')) return;
    const name = getAccountName() || '';
    root.querySelector('[data-name]').textContent = name || 'Личный аккаунт';
    root.querySelector('[data-email]').textContent = auth.email;
    root.querySelector('.ac-avatar').textContent = (name || auth.email || 'А').trim().slice(0, 1).toLocaleUpperCase('ru-RU');
  }

  function draw(focus) {
    if (disposed) return;
    const auth = account();
    uid = auth?.uid || '';
    locked = isAccountLocked();
    if (auth) {
      let info;
      try { info = legacyImportInfo(); } catch (error) { info = {error: errorMessage(error)}; }
      root.innerHTML = settings(info);
      updateProfile(auth);
      const input = root.querySelector('[name=name]');
      if (input) input.value = getAccountName() || '';
      const importError = root.querySelector('[data-import-error]');
      if (importError) importError.textContent = info.error;
      const transactions = root.querySelector('[data-import-transactions]');
      if (transactions) {
        transactions.textContent = String(info.transactions);
        root.querySelector('[data-import-categories]').textContent = String(info.categories);
      }
      updateStatus();
    } else {
      root.innerHTML = page === 'confirmation' ? confirmation() : formAuth();
      const email = root.querySelector('[name=email]');
      if (email) email.value = enteredEmail;
      const confirmed = root.querySelector('[data-confirm-email]');
      if (confirmed) confirmed.textContent = enteredEmail;
    }
    if (focus) root.querySelector(focus)?.focus({ preventScroll: true });
  }

  function refresh() {
    if (!root.isConnected) return;
    const auth = account();
    if ((auth?.uid || '') !== uid || isAccountLocked() !== locked) {
      enteredEmail = '';
      page = auth ? 'profile' : 'login';
      busy = false;
      draw();
    } else {
      updateProfile(auth);
      updateStatus();
    }
  }

  function setBusy(value) {
    busy = value;
    root.setAttribute('aria-busy', String(value));
    for (const element of root.querySelectorAll('button, input')) element.disabled = value;
    if (!value) updateStatus();
  }

  async function run(operation, onSuccess) {
    if (busy) return;
    const previousUid = uid;
    setBusy(true);
    tell('Выполняется…');
    try {
      const result = await operation();
      if (root.isConnected && uid === previousUid) onSuccess(result);
    } catch (error) {
      if (root.isConnected && uid === previousUid) tell(errorMessage(error), true);
    } finally {
      if (root.isConnected) setBusy(false);
    }
  }

  root.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    const form = event.target;
    const values = new FormData(form);
    const value = name => String(values.get(name) || '');
    if (form.dataset.form === 'login' || form.dataset.form === 'signup') {
      enteredEmail = value('email').trim();
      if (form.dataset.form === 'signup' && !value('name').trim()) {
        tell('Введите имя.', true);
        form.elements.name.focus();
        return;
      }
      run(() => form.dataset.form === 'signup'
        ? accountSignup(enteredEmail, value('password'), value('name').trim())
        : accountLogin(enteredEmail, value('password')), result => {
        if (result?.confirmationRequired) {
          page = 'confirmation';
          draw('[data-title]');
        } else refresh();
      });
    } else if (form.dataset.form === 'name') {
      run(() => setAccountName(value('name').trim()), () => {
        page = 'profile';
        draw('[data-ac=name]');
        tell('Имя сохранено.');
      });
    } else if (form.dataset.form === 'password') {
      if (value('new-password') !== value('confirm-password')) {
        tell('Новые пароли не совпадают.', true);
        form.elements['confirm-password'].focus();
        return;
      }
      run(() => accountChangePassword(value('current-password'), value('new-password')), () => {
        page = 'profile';
        draw('[data-ac=password]');
        tell('Пароль изменён.');
      });
    }
  });

  root.addEventListener('click', event => {
    const key = event.target.closest('button[data-ac]')?.dataset.ac;
    if (!key || busy) return;
    if (key === 'legacy') { openLegacySync?.(); return; }
    if (key === 'sync') { run(syncAccountNow, () => { updateStatus(); tell('Данные обновлены.'); }); return; }
    if (key === 'import') {
      run(importLegacyWallet, () => {
        page = 'profile';
        draw('[data-ac=sync]');
        tell('Данные локального кошелька добавлены в аккаунт.');
      });
      return;
    }
    if (key === 'confirm-logout') { run(accountLogout, refresh); return; }
    if (key === page) return;
    const email = root.querySelector('#ac-email');
    if (email) enteredEmail = email.value;
    const initiator = page;
    page = key;
    const focus = { login: '#ac-email', signup: '#ac-name', name: '#ac-name', password: '#ac-current-password',
      transfer: '[data-ac=import]', logout: '[data-ac=profile]', profile: `[data-ac="${initiator}"]` };
    draw(focus[page]);
  });

  const controller = new AbortController();
  for (const event of ['online','offline','kopeyka:account-sync-status','kopeyka:account-profile-changed','kopeyka:account-auth-changed']) {
    window.addEventListener(event, refresh, {signal: controller.signal});
  }
  const observer = new MutationObserver(() => {
    if (root.parentElement !== container) dispose();
  });
  function dispose() {
    disposed = true;
    controller.abort();
    observer.disconnect();
    if (mounted.get(container)?.root === root) mounted.delete(container);
  }
  observer.observe(container, {childList:true});
  mounted.set(container, {root, refresh, dispose});
  page = account() ? 'profile' : 'login';
  draw();
}
