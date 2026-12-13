import { icon } from './icons.js?v=1.14.3';
import {
  createSync, disconnectSync, getPairingCode, getSyncStatus, joinSync,
  REPO_URL, syncNow, TOKEN_URL, updateSyncToken,
} from './sync-cloud.js';

const phaseNames = {
  off: 'На этом устройстве',
  syncing: 'Идёт синхронизация',
  ok: 'Синхронизировано',
  offline: 'Нет сети',
  error: 'Нужна проверка',
  pending: 'Ожидает синхронизации',
};

const syncDate = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

function tokenFields() {
  return `<label class="sc-field" for="sc-token">Токен GitHub</label>
    <input id="sc-token" name="token" type="password" required autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="github_pat_…" aria-describedby="sc-token-hint">
    <p id="sc-token-hint" class="sc-hint">На каждом устройстве можно использовать отдельный токен.</p>
    <details class="sc-instructions"><summary>Как получить токен</summary>
      <ol>
        <li>Если репозиторий ещё не создан, <a href="https://github.com/new?name=kopeyka-sync-private" target="_blank" rel="noopener noreferrer">создайте kopeyka-sync-private</a> в своём аккаунте GitHub и выберите видимость <b>Private</b>.</li>
        <li>Откройте <a class="sc-token-link" target="_blank" rel="noopener noreferrer">создание fine-grained token</a>.</li>
        <li>В разделе <b>Repository access</b> выберите <b>Only select repositories</b> → <b>kopeyka-sync-private</b>.</li>
        <li>В <b>Repository permissions</b> установите для <b>Contents</b> значение <b>Read and write</b>. Создайте токен и вставьте его в поле выше.</li>
      </ol>
      <label class="sc-small-label" for="sc-token-url">Адрес для браузера</label>
      <input id="sc-token-url" type="text" readonly spellcheck="false">
    </details>`;
}

function choice(action, title, description, symbol) {
  return `<button type="button" class="sc-choice" data-sc="${action}">
    <span class="sc-choice-icon">${icon(symbol, 20)}</span>
    <span class="sc-choice-copy"><strong>${title}</strong><small>${description}</small></span>
    ${icon('chevron-right', 18)}
  </button>`;
}

function button(action, label, variant = 'secondary') {
  return `<button type="button" class="sc-btn sc-${variant}" data-sc="${action}">${label}</button>`;
}

function visibleError(value) {
  const message = typeof value === 'string' ? value : value?.message;
  if (!message || message.length > 360 || /github_pat_|gh[pousr]_|bearer\s|https?:\/\/|[A-Za-z0-9_+/=-]{35,}/i.test(message)) {
    return 'Не удалось выполнить синхронизацию. Проверьте подключение, доступ к репозиторию и данные подключения.';
  }
  return message;
}

export function mountSyncPanel(trigger) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sc-dialog';
  dialog.setAttribute('aria-labelledby', 'sc-title');
  document.body.append(dialog);
  let screen = 'home';
  let busy = false;
  let reveal = false;
  let lastFocus = null;
  let renderedConnected = false;

  function announce(message, error = false) {
    const notice = dialog.querySelector('.sc-feedback');
    if (!notice) return;
    notice.classList.toggle('sc-failure', error);
    notice.textContent = message;
  }

  function updateStatus() {
    const state = getSyncStatus();
    if (!dialog.open) return;
    if (!busy && screen === 'home' && renderedConnected !== state.connected) {
      reveal = false;
      render();
      return;
    }
    const pill = dialog.querySelector('.sc-status');
    if (pill) {
      pill.dataset.phase = state.phase;
      pill.textContent = phaseNames[state.phase] || phaseNames.pending;
    }
    const last = dialog.querySelector('.sc-last-sync');
    if (last) {
      const date = state.lastSync && new Date(state.lastSync);
      last.textContent = date && Number.isFinite(date.getTime())
        ? 'Последняя синхронизация — ' + syncDate.format(date)
        : 'Первая синхронизация ещё не завершилась.';
    }
    const issue = dialog.querySelector('.sc-state-error');
    if (issue) {
      issue.hidden = !state.error;
      issue.textContent = state.error ? visibleError(state.error) : '';
    }
    const sync = dialog.querySelector('[data-sc="sync"]');
    if (sync) sync.disabled = busy || state.phase === 'syncing';
  }

  function introView(pending) {
    if (pending) return `<h3>Подключение не завершено</h3>
      <p>На этом устройстве сохранён код начатого кошелька. Если файл уже появился в GitHub, подключитесь по этому коду. Если создание прервалось до загрузки, повторите создание.</p>
      <div class="sc-choices">
        ${choice('join', 'Подключить устройство', 'Использовать сохранённый код', 'smartphone')}
        ${choice('create', 'Повторить создание', 'Проверить наличие кошелька в репозитории', 'wallet')}
      </div>
      ${keySection()}
      <div class="sc-settings">${button('disconnect', 'Удалить данные подключения', 'plain')}</div>`;
    return `<h3>Один кошелёк на ваших устройствах</h3>
      <p>В закрытый репозиторий GitHub загружаются зашифрованные операции и категории. В общем кошельке отображаются только ваши записи. Токен и секретный код хранятся в приложении на этом устройстве. Статистика наблюдений также хранится локально.</p>
      <div class="sc-choices">
        ${choice('create', 'Создать общий кошелёк', 'Начать с данных на этом устройстве', 'wallet')}
        ${choice('join', 'Подключить устройство', 'Использовать код существующего кошелька', 'smartphone')}
      </div>`;
  }

  function formView() {
    const creating = screen === 'create';
    const joining = screen === 'join';
    const heading = creating ? 'Создать общий кошелёк' : joining ? 'Подключить устройство' : 'Заменить токен';
    const text = creating
      ? 'Приложение создаст ключ шифрования и загрузит ваши личные операции и категории в закрытый репозиторий. Сохраните код подключения после создания кошелька.'
      : joining
        ? 'Приложение объединит личные операции и категории этого устройства с данными общего кошелька. Дальнейшие изменения будут синхронизироваться.'
        : 'Укажите новый токен с доступом к тому же закрытому репозиторию.';
    const submit = creating ? 'Создать и синхронизировать' : joining ? 'Подключить и синхронизировать' : 'Сохранить токен';
    return `<button type="button" class="sc-back" data-sc="back">${icon('arrow-left', 16)} Назад</button>
      <h3>${heading}</h3><p>${text}</p>
      <form class="sc-form" autocomplete="off">
        ${joining ? `<label class="sc-field" for="sc-code">Код подключения</label>
          <input id="sc-code" type="password" name="pairing" required autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="sc-code-hint">
          <p id="sc-code-hint" class="sc-hint">На первом устройстве откройте синхронизацию и нажмите «Показать код подключения».</p>` : ''}
        ${tokenFields()}
        <button type="submit" class="sc-btn sc-primary">${submit}</button>
      </form>`;
  }

  function keySection() {
    return `<section class="sc-key-section">
        <h4>Подключение другого устройства</h4>
        <p>Введите код на втором устройстве вместе с токеном GitHub. Сохраните отдельную копию секретного кода, например в менеджере паролей. Восстановить код из облака невозможно.</p>
        <button type="button" class="sc-btn sc-secondary" data-sc="reveal" aria-expanded="${reveal}" aria-controls="sc-key-box">${reveal ? 'Скрыть код' : 'Показать код подключения'}</button>
        <div id="sc-key-box" class="sc-key-box" ${reveal ? '' : 'hidden'}>
          <label class="sc-small-label" for="sc-key">Код подключения</label>
          <textarea id="sc-key" readonly rows="3" spellcheck="false"></textarea>
          ${button('copy', 'Скопировать код')}
        </div>
      </section>`;
  }

  function connectedView() {
    return `<div class="sc-connected-head"><h3>Общий кошелёк</h3><span class="sc-status"></span></div>
      <p class="sc-last-sync"></p><p class="sc-state-error" hidden></p>
      <div class="sc-actions">${button('sync', 'Синхронизировать сейчас', 'primary')}</div>
      ${keySection()}
      <div class="sc-settings">${button('token', 'Заменить токен', 'plain')}${button('disconnect', 'Отключить устройство', 'plain')}</div>`;
  }

  function disconnectView() {
    return `<h3>Отключить это устройство?</h3>
      <p>Синхронизация остановится. Операции и категории сохранятся на этом устройстве и в общем кошельке. Для повторного подключения потребуются код и токен.</p>
      <div class="sc-actions">${button('back', 'Отмена')}${button('confirm-disconnect', 'Отключить', 'danger')}</div>`;
  }

  function render(focusSelector) {
    const connected = getSyncStatus().connected;
    renderedConnected = connected;
    const pending = !connected && Boolean(getPairingCode());
    const content = screen === 'home' ? (connected ? connectedView() : introView(pending))
      : screen === 'disconnect' ? disconnectView() : formView();
    dialog.innerHTML = `<header class="sc-header"><span class="sc-symbol">${icon('shield-check', 22)}</span>
        <h2 id="sc-title">Синхронизация</h2>
        <button type="button" class="sc-close" aria-label="Закрыть" data-sc="close">${icon('x', 20)}</button>
      </header><div class="sc-body">${content}
        <div class="sc-feedback" role="status" aria-live="polite"></div>
        <div class="sc-repo"><span>Закрытый репозиторий</span>
          <a class="sc-repo-link" target="_blank" rel="noopener noreferrer">nikolayemelyanovjr-droid/kopeyka-sync-private</a>
        </div></div>`;
    dialog.querySelector('.sc-repo-link').href = REPO_URL;
    const tokenLink = dialog.querySelector('.sc-token-link');
    if (tokenLink) {
      tokenLink.href = TOKEN_URL;
      dialog.querySelector('#sc-token-url').value = TOKEN_URL;
    }
    if (pending && screen === 'join') dialog.querySelector('#sc-code').value = getPairingCode();
    if ((connected || pending) && screen === 'home' && reveal) {
      try { dialog.querySelector('#sc-key').value = getPairingCode(); }
      catch (error) { announce(visibleError(error), true); }
    }
    updateStatus();
    if (focusSelector) dialog.querySelector(focusSelector)?.focus({ preventScroll: true });
  }

  function setBusy(value) {
    busy = value;
    dialog.setAttribute('aria-busy', String(value));
    for (const control of dialog.querySelectorAll('button:not([data-sc="close"]), input:not([readonly])')) {
      control.disabled = value;
    }
    if (value) announce('Выполняется…');
    else updateStatus();
  }

  async function run(operation, success) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await operation();
      if (result === false) throw new Error(getSyncStatus().error || 'Не удалось выполнить действие.');
      screen = 'home';
      reveal = false;
      if (dialog.open) {
        render('[data-sc="close"]');
        announce(success);
      }
    } catch (error) {
      if (dialog.open && (getSyncStatus().connected !== renderedConnected || (screen === 'create' && getPairingCode()))) {
        screen = 'home';
        render('[data-sc="close"]');
      }
      announce(visibleError(error), true);
    } finally {
      setBusy(false);
    }
  }

  dialog.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const token = dialog.querySelector('#sc-token');
    const code = dialog.querySelector('#sc-code');
    if (!token.value.trim() || (code && !code.value.trim())) {
      announce('Заполните поля подключения.', true);
      (!token.value.trim() ? token : code).focus();
      return;
    }
    if (screen === 'create') await run(() => createSync(token.value.trim()), 'Кошелёк создан. Сохраните отдельную копию секретного кода подключения.');
    else if (screen === 'join') await run(() => joinSync(token.value.trim(), code.value.trim()), 'Устройство подключено.');
    else if (screen === 'token') await run(() => updateSyncToken(token.value.trim()), 'Токен обновлён.');
  });

  dialog.addEventListener('click', async event => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
        dialog.close();
        return;
      }
    }
    const action = event.target.closest('button[data-sc]')?.dataset.sc;
    if (action === 'close') { dialog.close(); return; }
    if (!action || busy) return;
    if (action === 'create' || action === 'join' || action === 'token' || action === 'disconnect') {
      screen = action;
      reveal = false;
      render(action === 'disconnect' ? '[data-sc="back"]' : '.sc-back');
    } else if (action === 'back') {
      screen = 'home'; reveal = false;
      render('[data-sc="close"]');
    } else if (action === 'sync') {
      await run(syncNow, 'Синхронизация выполнена.');
    } else if (action === 'confirm-disconnect') {
      await run(disconnectSync, 'Устройство отключено.');
    } else if (action === 'reveal') {
      reveal = !reveal;
      render('[data-sc="reveal"]');
    } else if (action === 'copy') {
      const field = dialog.querySelector('#sc-key');
      if (!field?.value) return;
      try {
        await navigator.clipboard.writeText(field.value);
        announce('Код подключения скопирован.');
      } catch {
        field.focus();
        field.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { /* The selected text remains available to copy. */ }
        announce(copied ? 'Код подключения скопирован.' : 'Код выделен. Используйте команду «Копировать» на устройстве.');
      }
    }
  });

  dialog.addEventListener('close', () => {
    reveal = false;
    screen = 'home';
    dialog.replaceChildren();
    if (lastFocus?.isConnected) lastFocus.focus({ preventScroll: true });
  });

  function open() {
    if (dialog.open) return;
    lastFocus = document.activeElement;
    screen = 'home'; reveal = false;
    render();
    dialog.showModal();
    if (busy) setBusy(true);
    updateStatus();
    dialog.querySelector('.sc-close').focus({ preventScroll: true });
  }

  trigger?.addEventListener('click', open);
  window.addEventListener('kopeyka:sync-status', updateStatus);
  return open;
}
