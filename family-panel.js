import { icon } from './icons.js';
import { dateKey, money, periodTitle, rangeFor, shiftPeriod } from './finance.js';
import {
  createFamily, createFamilyInvite, getFamilyState, joinFamily, leaveFamily,
  removeFamilyMember, syncFamilyNow,
} from './family-sync.js';

const mounted = new WeakMap();
const shareBase = 'https://nikolayemelyanovjr-droid.github.io/kopeyka/';
const periodLabels = { day: 'День', week: 'Неделя', month: 'Месяц', year: 'Год' };
const typeLabels = { income: 'Доходы', expense: 'Расходы' };
const shades = ['#8768d7','#71a995','#d59476','#97a4d5','#c597b0','#a4a7b3'];
const shareNotice = 'Участники увидят имя, даты, категории и суммы ваших личных операций, включая прежние. У операций, записанных до подключения семьи, описания по умолчанию скрыты. В новых операциях описание видно семье, если вы не отметите «Скрыть описание от семьи». Фото профиля и электронная почта остаются приватными.';

function escaped(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
}

function btn(key, text, style = 'secondary') {
  return `<button type="button" class="fm-btn fm-${style}" data-fm="${key}">${text}</button>`;
}

function consent() {
  return `<div class="fm-privacy"><span class="fm-privacy-icon">${icon('shield-check', 18)}</span><p>${shareNotice}</p></div>
    <label class="fm-consent"><input name="consent" type="checkbox" required>
    <span>Я согласен открыть эти данные участникам семьи.</span></label>`;
}

function asPercent(part, total) {
  return total ? Math.min(100, 100 * part / total) : 0;
}

const percentage = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
function share(part, total) { return percentage.format(asPercent(part, total)) + ' %'; }
function minor(value) { return Math.round(Number(value) * 100); }
function amount(cents) { return money(cents / 100); }

function metric(title, value, symbol, tone) {
  return `<div class="fm-metric"><span class="fm-metric-heading"><i class="fm-icon fm-${tone}">${icon(symbol, 18)}</i>${title}</span>
    <strong>${escaped(amount(value))}</strong></div>`;
}

function categoryCard(type, rows, total) {
  const sums = new Map();
  for (const row of rows) {
    if (row.type !== type) continue;
    const label = row.categoryName || 'Другое';
    sums.set(label, (sums.get(label) || 0) + minor(row.amount));
  }
  const lines = [...sums].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'));
  const content = lines.map(([name, value], i) => `<div class="fm-category">
    <div><b>${escaped(name)}</b><span>${escaped(amount(value))} <small>· ${share(value, total)}</small></span></div>
    <div class="fm-track"><i style="width:${asPercent(value, total)}%;background:${shades[i % shades.length]}"></i></div></div>`).join('');
  return `<section class="fm-card fm-categories"><h3>${typeLabels[type]} по категориям</h3>
    ${content || '<p class="fm-empty">За этот период операций нет.</p>'}</section>`;
}

function peopleReport(members, rows, sums, uid) {
  const byId = new Map(members.map(m => [m.id, { income: 0, expense: 0 }]));
  for (const row of rows) {
    const member = byId.get(row.ownerId);
    if (member) member[row.type] += minor(row.amount);
  }
  return `<section class="fm-card fm-people"><h3>Вклад участников</h3>
    <div class="fm-person fm-table-labels"><span>Участник</span><span>Заработано</span><span>Потрачено</span></div>
    ${members.map(member => {
      const values = byId.get(member.id);
      return `<div class="fm-person"><b>${escaped(member.name || 'Участник')}${member.id === uid ? ' <small>· Я</small>' : ''}</b>
        ${['income','expense'].map(type => `<span><b>${escaped(amount(values[type]))}</b><small>${share(values[type], sums[type])}</small></span>`).join('')}</div>`;
    }).join('')}</section>`;
}

function financialRows(state) {
  const rows = state.transactions.map(row => ({...row, transfer: false}));
  for (const transfer of state.transfers) {
    for (const [type,ownerId] of [['expense',transfer.fromId],['income',transfer.toId]]) {
      rows.push({ id: transfer.id + '-' + type, ownerId, type, amount: transfer.amount,
        date: transfer.date, time: transfer.time || '', categoryName: 'Семейный перевод',
        note: transfer.note || '', hidden: false, transfer: true });
    }
  }
  for (const [index, transfer] of (state.archivedTransfers || []).entries()) {
    rows.push({id:'archived-'+index, ownerId:transfer.ownerId, type:transfer.type, amount:transfer.amount,
      date:transfer.date, time:'', categoryName:'Семейный перевод', note:'', hidden:true, transfer:true});
  }
  return rows.sort((a,b) => b.date.localeCompare(a.date) || (b.time || '').localeCompare(a.time || '') || String(b.id).localeCompare(String(a.id)));
}

function reportMarkup(state, period, anchor, memberId, limit) {
  const {start,end} = rangeFor(period, anchor);
  const first = dateKey(start), last = dateKey(end);
  const currentMembers = new Set(state.members.map(member => member.id));
  const history = financialRows(state).filter(row => row.date <= last && currentMembers.has(row.ownerId)
    && (!memberId || row.ownerId === memberId));
  const balance = history.reduce((sum,row) => sum + (row.type === 'expense' ? -1 : 1) * minor(row.amount), 0);
  const rows = history.filter(row => row.date >= first && (memberId || !row.transfer));
  const sums = { income: 0, expense: 0 };
  for (const row of rows) sums[row.type] += minor(row.amount);
  const names = new Map(state.members.map(m => [m.id,m.name || 'Участник']));
  const txns = rows.slice(0, limit).map(row => {
    const category = row.categoryName || 'Другое';
    const value = (row.type === 'expense' ? '−' : '+') + money(row.amount);
    const date = row.date.split('-').reverse().join('.');
    const secondary = [row.note ? category : '', names.get(row.ownerId), date].filter(Boolean).join(' · ');
    return `<div class="fm-tx${row.hidden ? ' fm-tx-private' : ''}">
      <div><b>${escaped(!row.hidden && row.note ? row.note : category)}</b>${row.hidden ? '' : `<small>${escaped(secondary)}</small>`}</div>
      <strong class="${row.type === 'income' ? 'fm-positive' : ''}">${escaped(value)}</strong></div>`;
  }).join('');
  return `<div class="fm-metrics">${metric('Доходы',sums.income,'arrow-down-left','green')}${metric('Расходы',sums.expense,'arrow-up-right','coral')}${metric('Баланс на конец периода',balance,'wallet','purple')}</div>
    <p class="fm-report-note">${memberId ? 'В личном балансе и оборотах учтены переводы участника.' : 'Переводы между участниками исключены из семейных доходов и расходов.'}</p>
    ${memberId ? '' : peopleReport(state.members,rows,sums,state.uid)}
    <div class="fm-category-grid">${categoryCard('expense',rows,sums.expense)}${categoryCard('income',rows,sums.income)}</div>
    <section class="fm-card fm-history"><h3>Операции</h3>
      ${txns || '<p class="fm-empty">За этот период операций нет.</p>'}
      ${rows.length > limit ? btn('more','Показать ещё') : ''}</section>`;
}

function groupShell() {
  return `<section class="fm-card fm-group"><div class="fm-group-title"><span class="fm-glyph">${icon('house',22)}</span><div><h2 data-group></h2><p data-member-count></p></div></div>
    <details class="fm-manage"><summary>Участники и приглашения</summary>
      <div class="fm-members"></div><div class="fm-actions">${btn('invite','Создать приглашение','primary')}${btn('leave','Выйти из семьи')}</div>
      <div class="fm-invite" hidden><label for="fm-invite-code">Код приглашения</label><textarea id="fm-invite-code" readonly rows="2"></textarea>
        <label for="fm-invite-link">Ссылка приглашения</label><textarea id="fm-invite-link" readonly rows="2"></textarea>
        <p data-expires></p><div class="fm-actions">${btn('copy-link','Скопировать ссылку')}${btn('copy-code','Скопировать код')}</div></div>
      <div data-confirm></div></details></section>
    <section class="fm-card fm-controls" aria-label="Настройки семейного отчёта">
      <label class="fm-view">Чьи финансы<select name="member" aria-label="Чьи финансы"></select></label>
      <div class="fm-periods" role="group" aria-label="Длительность периода">${Object.entries(periodLabels).map(([k,v])=>btn('period-'+k,v)).join('')}</div>
      <div class="fm-date-nav"><button type="button" data-fm="prev" aria-label="Предыдущий период">${icon('chevron-left',18)}</button>
        <label><span data-period-name></span><input type="date" name="date" aria-label="Выбрать дату отчёта"></label>
        <button type="button" data-fm="next" aria-label="Следующий период">${icon('chevron-right',18)}</button></div>
    </section><div class="fm-report"></div>`;
}

function noGroupShell(mode) {
  const joining = mode === 'join';
  return `<section class="fm-card fm-enrol"><span class="fm-glyph">${icon('house', 23)}</span><h2>Семейный кошелёк</h2>
    <p>Учитывайте доходы и расходы вместе и смотрите отчёты по каждому участнику.</p>
    <div class="fm-tabs" role="group" aria-label="Подключение к семье">
      <button type="button" data-fm="create-mode" aria-pressed="${!joining}">Создать семью</button>
      <button type="button" data-fm="join-mode" aria-pressed="${joining}">Присоединиться</button></div>
    <form data-form="${joining ? 'join' : 'create'}">
      ${joining ? '<label>Код или ссылка приглашения<textarea name="invite" required rows="3" autocomplete="off" autocapitalize="none" spellcheck="false"></textarea></label>' : '<label>Название семьи<input name="name" required maxlength="60" autocomplete="off"></label>'}
      ${consent()}<button class="fm-btn fm-primary" type="submit">${joining ? 'Вступить в семью' : 'Создать семью'}</button>
    </form></section>`;
}

export function renderFamily(container, { inviteCode = '', openAccount, onInviteConsumed } = {}) {
  const prev = mounted.get(container);
  if (prev?.root.parentElement === container) {
    prev.updateInvite(inviteCode);
    prev.refresh();
    return;
  }
  prev?.dispose();
  const root = document.createElement('div');
  root.className = 'fm-panel';
  root.innerHTML = '<div class="fm-status"><span data-network></span><button type="button" data-fm="refresh">Обновить</button></div><p class="fm-notice" role="status" aria-live="polite"></p><div class="fm-content"></div>';
  container.replaceChildren(root);
  const content = root.querySelector('.fm-content');
  let initialInvite = String(inviteCode || '').trim();
  let enrolMode = initialInvite ? 'join' : 'create';
  let memberId = '', period = 'month', anchor = new Date(), limit = 12;
  let key = '', lastMembers = '', lastReport = '', invite = null, confirm = null, busy = false;

  function tell(message, failed = false) {
    const el = root.querySelector('.fm-notice');
    el.classList.toggle('fm-failure',failed); el.textContent = message;
  }

  function memberTools(state) {
    const owner = state.group.ownerId === state.uid || state.members.some(m=>m.id === state.uid && m.role === 'owner');
    const signature = JSON.stringify([state.uid,owner,state.members]);
    if (signature !== lastMembers) {
      lastMembers = signature;
      content.querySelector('.fm-members').innerHTML = state.members.map(m => `<div class="fm-member">
        <span>${escaped(m.name || 'Участник')}${m.id === state.uid ? ' <small>· Я</small>' : ''}</span>
        ${owner && m.id !== state.uid ? `<button type="button" data-fm="remove" data-id="${escaped(m.id)}" aria-label="Исключить участника ${escaped(m.name)}">Исключить</button>` : ''}</div>`).join('');
      const select = content.querySelector('[name=member]');
      select.replaceChildren(new Option('Вся семья',''));
      for (const m of state.members) select.add(new Option(m.id === state.uid ? 'Я' : (m.name || 'Участник'),m.id));
    }
    const confirmation = content.querySelector('[data-confirm]');
    if (confirm && (confirm === 'leave' || state.members.some(m=>m.id === confirm))) {
      const name = state.members.find(m=>m.id === confirm)?.name || 'Участник';
      const leaving = confirm === 'leave';
      if (confirmation.dataset.action !== confirm) {
        confirmation.dataset.action = confirm;
        confirmation.innerHTML = `<div class="fm-confirm"><h3>${leaving ? 'Выйти из семьи?' : 'Исключить участника?'}</h3>
          <p>${leaving ? 'Вы потеряете доступ к семейному обзору. Ваш личный кошелёк останется у вас.' + (owner && state.members.length > 1 ? ' Владельцем станет участник, который вступил раньше остальных.' : '') : escaped(name) + ' потеряет доступ к семейным данным.'}</p><div class="fm-actions">${btn('cancel-confirm','Отмена')}${btn('confirm',leaving ? 'Подтвердить выход' : 'Подтвердить исключение','danger')}</div></div>`;
      }
    } else { confirm = null; delete confirmation.dataset.action; confirmation.replaceChildren(); }
    const box = content.querySelector('.fm-invite');
    box.hidden = !invite;
    if (invite) {
      const codeField=box.querySelector('#fm-invite-code'), linkField=box.querySelector('#fm-invite-link');
      const link = shareBase + '#family?invite=' + encodeURIComponent(invite.code);
      if (codeField.value !== invite.code) codeField.value = invite.code;
      if (linkField.value !== link) linkField.value = link;
      const expiry = new Date(invite.expiresAt);
      box.querySelector('[data-expires]').textContent = Number.isFinite(expiry.getTime()) ? 'Одноразовое приглашение действует до ' + expiry.toLocaleString('ru-RU') : 'Одноразовое приглашение';
    }
  }

  function drawGroup(state) {
    if (memberId && !state.members.some(m=>m.id === memberId)) memberId = '';
    content.querySelector('[data-group]').textContent = state.group.name || 'Семья';
    content.querySelector('[data-member-count]').textContent = 'Участников — ' + state.members.length;
    memberTools(state);
    content.querySelector('[name=member]').value = memberId;
    for (const button of content.querySelectorAll('.fm-periods button')) button.setAttribute('aria-pressed',String(button.dataset.fm === 'period-'+period));
    content.querySelector('[data-period-name]').textContent = periodTitle(period,anchor);
    const input=content.querySelector('[name=date]');
    if (document.activeElement !== input) input.value = dateKey(anchor);
    const report = content.querySelector('.fm-report');
    const markup = reportMarkup(state,period,anchor,memberId,limit);
    if (markup !== lastReport) {
      report.innerHTML = markup;
      lastReport = markup;
    }
  }

  function refresh() {
    if (!root.isConnected) return;
    const state = getFamilyState();
    const next = !state.uid ? 'guest' : state.group ? 'group-'+state.group.id : 'enrol-'+enrolMode;
    if (next !== key) {
      if (key.startsWith('group-')) { invite=null; confirm=null; memberId=''; limit=12; }
      key=next; lastMembers=''; lastReport='';
      if (next === 'guest') {
        content.innerHTML = `<section class="fm-card fm-enrol"><span class="fm-glyph">${icon('house',23)}</span><h2>Семейные финансы</h2>
          <p>${initialInvite ? 'Вы получили приглашение. Войдите в аккаунт, чтобы выбрать, присоединиться ли к семье.' : 'Войдите в аккаунт, чтобы создать семью или принять приглашение.'}</p>
          ${initialInvite ? '<label class="fm-guest-code">Код приглашения<textarea name="guest-code" readonly rows="2"></textarea></label>' + btn('guest-copy','Скопировать код') : ''}
          <div class="fm-actions">${btn('login','Войти в аккаунт','primary')}</div></section>`;
        if (initialInvite) content.querySelector('[name=guest-code]').value=initialInvite;
      } else if (state.group) content.innerHTML = groupShell();
      else {
        content.innerHTML=noGroupShell(enrolMode);
        if (enrolMode === 'join') content.querySelector('[name=invite]').value=initialInvite;
      }
    }
    if (initialInvite && !content.querySelector('[data-fm=decline]')) {
      const area = document.createElement('div');
      area.className = 'fm-incoming';
      area.innerHTML = (state.group ? '<p>Вы уже состоите в семье. Чтобы вступить в другую, сначала выйдите из текущей.</p>' : '') + btn('decline','Отклонить приглашение');
      content.append(area);
    } else if (!initialInvite) content.querySelector('.fm-incoming')?.remove();
    const status=root.querySelector('.fm-status');
    status.hidden = !state.uid;
    status.querySelector('[data-network]').textContent = state.error || ({
      syncing:'Обновляем семейные данные…',offline:'Без сети · показаны сохранённые данные',error:'Не удалось загрузить семейные данные',
      pending:'Ожидает синхронизации',ok:'Семейные данные обновлены',
    }[state.phase] || 'Семейные данные');
    status.querySelector('button').disabled = busy || state.phase === 'syncing';
    if (state.group && state.uid) drawGroup(state);
  }

  function updateInvite(code) {
    if (!code || code === initialInvite) return;
    initialInvite = String(code);
    if (!getFamilyState().group) { enrolMode='join'; key=''; }
  }

  async function run(work,success) {
    if (busy) return;
    busy=true;
    for (const button of root.querySelectorAll('button[type=submit], [data-fm=confirm], [data-fm=invite]')) button.disabled=true;
    try {
      await work();
      if (root.isConnected) { refresh(); tell(success); }
    } catch (error) {
      if (root.isConnected) tell(error?.message || 'Не удалось выполнить действие. Повторите попытку.',true);
    } finally {
      busy=false;
      for (const button of root.querySelectorAll('button[type=submit], [data-fm=confirm], [data-fm=invite]')) button.disabled=false;
      refresh();
    }
  }

  async function copy(field) {
    try { await navigator.clipboard.writeText(field.value); tell('Скопировано.'); }
    catch {
      field.focus(); field.select();
      let done=false;
      try { done=document.execCommand('copy'); } catch { /* Selection remains available. */ }
      tell(done?'Скопировано.':'Текст выделен. Используйте команду «Копировать».');
    }
  }

  root.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !event.target.matches('form[data-form]')) return;
    const form=event.target;
    if (!form.elements.consent.checked) { form.elements.consent.reportValidity(); return; }
    const joining=form.dataset.form === 'join';
    const value=(joining ? form.elements.invite.value : form.elements.name.value).trim();
    if (!value) { tell(joining?'Введите ссылку или код приглашения.':'Введите название семьи.',true); return; }
    run(async()=>{
      if (joining) await joinFamily(value); else await createFamily(value);
      initialInvite=''; onInviteConsumed?.();
    },joining?'Вы вступили в семью.':'Семья создана.');
  });

  root.addEventListener('click', event => {
    const button = event.target.closest('button[data-fm]');
    if (!button || busy) return;
    const action = button.dataset.fm;
    if (action === 'login') { if(openAccount)openAccount(); else location.hash='account'; return; }
    if (action === 'decline') { initialInvite=''; enrolMode='create'; key=''; onInviteConsumed?.(); refresh(); tell('Приглашение отклонено.'); return; }
    if (action === 'guest-copy') { copy(content.querySelector('[name=guest-code]')); return; }
    if (action === 'refresh') { run(syncFamilyNow,'Семейные данные обновлены.'); return; }
    if (action === 'create-mode' || action === 'join-mode') {
      enrolMode=action === 'join-mode' ? 'join':'create'; refresh(); return;
    }
    if (action === 'invite') {
      run(async()=>{ invite=await createFamilyInvite(); },'Приглашение готово. Отправьте его участнику, которому доверяете.'); return;
    }
    if (action === 'copy-code' || action === 'copy-link') {
      copy(content.querySelector(action === 'copy-code'?'#fm-invite-code':'#fm-invite-link')); return;
    }
    if (action === 'leave' || action === 'remove' || action === 'cancel-confirm') {
      confirm=action === 'leave'?'leave':action === 'remove'?button.dataset.id:null;
      refresh();
      content.querySelector(confirm?'[data-fm=cancel-confirm]':'[data-fm=leave]')?.focus({preventScroll:true});
      return;
    }
    if (action === 'confirm' && confirm) {
      const target=confirm;
      run(async()=>{if(target==='leave')await leaveFamily();else await removeFamilyMember(target);confirm=null;},
        target==='leave'?'Вы вышли из семьи.':'Участник исключён.'); return;
    }
    if (action.startsWith('period-')) period=action.slice(7);
    else if (action === 'prev' || action === 'next') anchor=shiftPeriod(period,anchor,action==='next'?1:-1);
    else if (action === 'more') {limit+=20;refresh();return;}
    else return;
    limit=12;refresh();
  });
  root.addEventListener('change', event => {
    const input=event.target;
    if (input.name === 'member') memberId=input.value;
    else if (input.name === 'date' && input.value && input.validity.valid) anchor=new Date(input.value+'T12:00:00');
    else return;
    limit=12;refresh();
  });
  const observer = new MutationObserver(()=>{ if(root.parentElement!==container)dispose(); });
  function dispose() {
    observer.disconnect();
    if(mounted.get(container)?.root===root)mounted.delete(container);
  }
  observer.observe(container,{childList:true});
  mounted.set(container,{root,refresh,updateInvite,dispose});
  refresh();
}
