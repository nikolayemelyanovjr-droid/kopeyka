import { icon } from './icons.js?v=1.14.3';
import { applyAmountPrivacy } from './amount-privacy.js';
import { dateKey, money, periodTitle, rangeFor, shiftPeriod } from './finance.js';
import { renderOverview } from './overview.js?v=20261216';
import { renderReports } from './reports.js?v=20261222';
import {
  createFamily, createFamilyInvite, getFamilyState, joinFamily, leaveFamily,
  removeFamilyMember, syncFamilyNow, updateFamilyProfile,
} from './family-sync.js?v=20261216';

const mounted = new WeakMap();
const shareBase = 'https://nikolayemelyanovjr-droid.github.io/kopeyka/';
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
        ${['income','expense'].map(type => `<span><b data-amount>${escaped(amount(values[type]))}</b><small>${share(values[type], sums[type])}</small></span>`).join('')}</div>`;
    }).join('')}</section>`;
}

function financialRows(state) {
  const members = new Map(state.members.map(m => [m.id, m.name || 'Участник']));
  const categories = new Map();
  const rows = [];
  function add(row) {
    if (!members.has(row.ownerId)) return;
    const type = row.type;
    const name = (row.categoryName || 'Другое').normalize('NFKC').trim().replace(/\s+/gu, ' ') || 'Другое';
    const canonicalName = name.toLocaleLowerCase('ru-RU');
    const id = 'family-' + type + '-' + [...canonicalName].map(c => c.codePointAt(0).toString(36)).join('-');
    if (!categories.has(id)) categories.set(id, {
      id, type, name, icon: row.categoryIcon || (type === 'income' ? 'banknote' : 'tag'),
      color: /^#[a-f0-9]{6}$/i.test(row.categoryColor) ? row.categoryColor : '#aa9dcc',
    });
    const category = categories.get(id);
    rows.push({ ...row, category: id, categoryName: category.name, categoryIcon: category.icon,
      categoryColor: category.color, familyCategory: category, ownerName: members.get(row.ownerId),
      note: row.hidden ? '' : row.note || '' });
  }
  for (const row of state.transactions) add({ ...row, id: row.ownerId + ':' + row.id, transfer: false });
  for (const move of state.transfers) {
    for (const [type,ownerId,other] of [['expense',move.fromId,move.toId],['income',move.toId,move.fromId]]) {
      add({id: 'transfer:' + move.id + ':' + type, ownerId, type, amount: move.amount, date: move.date,
        time: move.time || '', categoryName: type === 'income' ? 'Перевод от семьи' : 'Перевод семье', categoryIcon:'arrow-left-right', categoryColor:'#ae9bd8',
        note: (type === 'expense' ? 'Перевод для ' : 'Перевод от ') + (members.get(other) || 'участника семьи'), hidden:false, transfer:true});
    }
  }
  for (const move of state.archivedTransfers || []) {
    add({id:'archived:' + [move.ownerId, move.type, move.date].join(':'), ownerId:move.ownerId, type:move.type, amount:move.amount, date:move.date, time:'00:00',
      categoryName:'Перевод семье', categoryIcon:'arrow-left-right', categoryColor:'#ae9bd8', hidden:true, transfer:true});
  }
  return rows.sort((a,b) => b.date.localeCompare(a.date) || (b.time || '').localeCompare(a.time || '') || b.id.localeCompare(a.id));
}

const checkedTime = new Intl.DateTimeFormat('ru-RU', { hour:'2-digit', minute:'2-digit' });
const checkedDateTime = new Intl.DateTimeFormat('ru-RU', { day:'numeric', month:'long', hour:'2-digit', minute:'2-digit' });
function checkedLabel(at) {
  return dateKey(new Date(at)) === dateKey(new Date()) ? checkedTime.format(at) : checkedDateTime.format(at);
}
function transferHistory(state, memberId, period, anchor) {
  const names = new Map(state.members.map(m => [m.id, m.name || 'Участник']));
  const {start,end} = rangeFor(period,anchor), first = dateKey(start), last = dateKey(end);
  const items = state.transfers.filter(x => x.date >= first && x.date <= last && (!memberId || x.fromId === memberId || x.toId === memberId))
    .sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  const focal = memberId || state.uid;
  return `<section class="fm-card fm-transfer-history" aria-label="История переводов">
    <div class="fm-transfer-head"><div><h3>История переводов</h3><p>Один перевод — одна запись. Он не меняет общие доходы и расходы семьи.</p></div><b>${escaped(periodTitle(period,anchor))}</b></div>
    ${items.length ? '<ul>'+items.map(x=>{
      const from = names.get(x.fromId) || 'Бывший участник', to = names.get(x.toId) || 'Бывший участник';
      const sent = x.fromId === focal, received = x.toId === focal;
      const label = sent ? 'Перевод семье' : received ? 'Перевод от семьи' : 'Перевод между участниками';
      return `<li><span class="fm-glyph">${icon('arrow-left-right',18)}</span><div><strong>${label}</strong><small>${escaped(from)} → ${escaped(to)} · ${escaped(x.date.split('-').reverse().join('.'))}</small></div>
        <b data-amount>${sent?'−':received?'+':''}${escaped(money(x.amount))}</b></li>`;
    }).join('')+'</ul>' : '<p class="fm-transfer-empty">За этот период переводов нет.</p>'}
  </section>`;
}
function groupShell() {
  return `<section class="fm-card fm-group"><div class="fm-group-title"><span class="fm-glyph">${icon('house',22)}</span><div><h2 data-group></h2><p data-description hidden></p><p data-member-count></p></div></div>
    <details class="fm-manage"><summary>Настройки семьи</summary>
      <div class="fm-profile-settings" hidden>
        ${btn('edit-profile','Изменить название и описание')}
        <form data-form="profile" hidden>
          <label>Название семьи<input name="name" required maxlength="60" autocomplete="off"></label>
          <label>Описание <small>необязательно</small><textarea name="description" rows="2" maxlength="240"></textarea></label>
          <div class="fm-conflict" data-profile-conflict hidden><p>Профиль семьи изменился на другом устройстве. Сверьте свои изменения с текущими данными.</p><b data-current-name></b><p data-current-description></p></div>
          <div class="fm-actions"><button type="submit" class="fm-btn fm-primary">Сохранить</button>${btn('cancel-profile','Отмена')}</div>
        </form></div>
      <h3>Участники и приглашения</h3><div class="fm-members"></div><div class="fm-actions">${btn('invite','Создать приглашение','primary')}${btn('leave','Выйти из семьи')}</div>
      <div class="fm-invite" hidden><label for="fm-invite-code">Код приглашения</label><textarea id="fm-invite-code" readonly rows="2"></textarea>
        <label for="fm-invite-link">Ссылка приглашения</label><textarea id="fm-invite-link" readonly rows="2"></textarea>
        <p data-expires></p><div class="fm-actions">${btn('copy-link','Скопировать ссылку')}${btn('copy-code','Скопировать код')}</div></div>
      <div data-confirm></div></details></section>
    <div class="fm-navigation">
      <div class="fm-tabs fm-finance-tabs" role="group" aria-label="Раздел семейных финансов">
        ${btn('tab-overview','Обзор')}${btn('tab-reports','Отчёты')}${btn('tab-transfers','Переводы')}
      </div>
      <label class="fm-view">Чьи финансы<select name="member" aria-label="Чьи финансы"></select></label>
    </div>
    <div class="fm-overview-bar">
      <label class="fm-transfer-period" hidden>Период<select name="transfer-period" aria-label="Период истории переводов"><option value="day">День</option><option value="week">Неделя</option><option value="month">Месяц</option><option value="year">Год</option></select></label>
      <div class="fm-date-nav"><button type="button" data-fm="prev" aria-label="Предыдущий период">${icon('chevron-left',18)}</button>
        <label><span data-period-name></span><input type="date" name="date" aria-label="Выбрать дату обзора"></label>
        <button type="button" data-fm="next" aria-label="Следующий период">${icon('chevron-right',18)}</button></div>
    </div>
    <div class="fm-finances"></div><p class="fm-report-note"></p><div class="fm-contributions"></div>`;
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
  root.innerHTML = '<div class="fm-status"><div><span data-network></span><small data-fm-freshness role="status"></small></div><button type="button" data-fm="refresh">Обновить</button></div><p class="fm-notice" role="status" aria-live="polite"></p><div class="fm-content"></div>';
  container.replaceChildren(root);
  const content = root.querySelector('.fm-content');
  let initialInvite = String(inviteCode || '').trim();
  let enrolMode = initialInvite ? 'join' : 'create';
  let memberId = '', tab = 'overview', period = 'month', anchor = new Date();
  let reportOptions = {comparison:'previous', categoryType:'expense'};
  let financialKey = '', dataVersion = 0, rows = [], stateSnapshot = null;
  let currentTab = '', reportUpdate = null, renderedView = '', contributionKey = '';
  let profileDraft = null;
  let key = '', lastMembers = '', invite = null, confirm = null, busy = false;

  function tell(message, failed = false) {
    const el = root.querySelector('.fm-notice');
    el.classList.toggle('fm-failure',failed); el.textContent = message;
  }

  function memberTools(state) {
    const owner = state.group.ownerId === state.uid || state.members.some(m=>m.id === state.uid && m.role === 'owner');
    const signature = JSON.stringify([state.uid,owner,state.members]);
    if (signature !== lastMembers) {
      lastMembers = signature;
      const membersHost = content.querySelector('.fm-members');
      const focusedMember = membersHost.contains(document.activeElement) ? document.activeElement.dataset.id : null;
      membersHost.innerHTML = state.members.map(m => `<div class="fm-member">
        <span>${escaped(m.name || 'Участник')}${m.id === state.uid ? ' <small>· Я</small>' : ''}</span>
        ${owner && m.id !== state.uid ? `<button type="button" data-fm="remove" data-id="${escaped(m.id)}" aria-label="Исключить участника ${escaped(m.name)}">Исключить</button>` : ''}</div>`).join('');
      if (focusedMember) {
        const next = [...membersHost.querySelectorAll('button[data-id]')].find(button => button.dataset.id === focusedMember);
        (next || content.querySelector('.fm-manage summary')).focus({preventScroll:true});
      }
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

  function profileTools(state) {
    const group = state.group;
    const canEdit = Boolean(group.creatorId && group.creatorId === state.uid);
    const tools = content.querySelector('.fm-profile-settings');
    tools.hidden = !canEdit;
    if (!canEdit) profileDraft = null;
    const form = tools.querySelector('form');
    form.hidden = !profileDraft;
    tools.querySelector('[data-fm=edit-profile]').hidden = !!profileDraft;
    if (!profileDraft) return;
    const conflict = form.querySelector('[data-profile-conflict]');
    conflict.hidden = !profileDraft.conflict;
    if (profileDraft.conflict) {
      conflict.querySelector('[data-current-name]').textContent = group.name;
      conflict.querySelector('[data-current-description]').textContent = group.description || 'Без описания';
    }
    form.querySelector('button[type=submit]').textContent = profileDraft.conflict ? 'Сохранить мои изменения' : 'Сохранить';
  }

  function drawContributions() {
    const host = content.querySelector('.fm-contributions');
    if (!host || !stateSnapshot) return;
    const signature = [dataVersion,memberId,period,dateKey(anchor),tab].join('|');
    if (contributionKey === signature) return;
    contributionKey = signature;
    if (memberId || tab === 'transfers') { host.replaceChildren(); return; }
    const {start,end} = rangeFor(period,anchor);
    const first = dateKey(start), last = dateKey(end);
    const selected = rows.filter(row => !row.transfer && row.date >= first && row.date <= last);
    const sums = {income:0, expense:0};
    for (const row of selected) sums[row.type] += minor(row.amount);
    host.innerHTML = peopleReport(stateSnapshot.members,selected,sums,stateSnapshot.uid);
    applyAmountPrivacy(host);
  }

  function showTab(next) {
    if (tab === next) return;
    tab = next;
    refresh();
  }

  function drawGroup(state) {
    stateSnapshot = state;
    if (memberId && !state.members.some(m=>m.id === memberId)) memberId = '';
    content.querySelector('[data-group]').textContent = state.group.name || 'Семья';
    const description = content.querySelector('[data-description]');
    description.textContent = state.group.description || '';
    description.hidden = !description.textContent;
    content.querySelector('[data-member-count]').textContent = 'Участников — ' + state.members.length;
    memberTools(state);
    profileTools(state);
    const memberFilter = content.querySelector('[name=member]');
    if (memberFilter.value !== memberId) memberFilter.value = memberId;
    for (const button of content.querySelectorAll('.fm-finance-tabs button')) {
      button.setAttribute('aria-pressed',String(button.dataset.fm === 'tab-'+tab));
    }
    content.querySelector('.fm-overview-bar').hidden = tab === 'reports';
    const selector = content.querySelector('[name=transfer-period]');
    selector.parentElement.hidden = tab !== 'transfers';
    selector.value = period;
    const filterLabel = memberFilter.closest('label');
    filterLabel.firstChild.textContent = tab === 'transfers' ? 'Участник перевода' : 'Чьи финансы';
    content.querySelector('[data-period-name]').textContent = periodTitle(period,anchor);
    const input=content.querySelector('[name=date]');
    if (document.activeElement !== input) input.value = dateKey(anchor);

    const dataKey = JSON.stringify([state.uid,state.members,state.transactions,state.transfers,state.archivedTransfers]);
    if (dataKey !== financialKey) {
      financialKey = dataKey;
      dataVersion++;
      rows = financialRows(state);
    }
    const host = content.querySelector('.fm-finances');
    const entering = currentTab !== tab;
    if (entering) {
      currentTab = tab;
      host.replaceChildren();
      reportUpdate = null;
      renderedView = '';
    }
    const viewKey = JSON.stringify(tab === 'reports' ? [dataVersion,memberId] : [dataVersion,memberId,period,dateKey(anchor)]);
    if (viewKey !== renderedView) {
      renderedView = viewKey;
      const transactions = rows.filter(row => memberId ? row.ownerId === memberId : !row.transfer);
      if (tab === 'transfers') {
        host.innerHTML = transferHistory(state, memberId, period, anchor);
        applyAmountPrivacy(host);
      } else if (tab === 'overview') {
        renderOverview(host, {transactions,balanceTransactions:memberId ? transactions : rows,period,anchor,family:true,
          onPeriodChange(next) { period = next; refresh(); },
          onReports() { showTab('reports'); content.querySelector('[data-fm=tab-reports]').focus({preventScroll:true}); },
        });
      } else if (reportUpdate) reportUpdate(transactions, { transferRows: rows.filter(row => row.transfer && (memberId ? row.ownerId === memberId : row.id.startsWith('transfer:'))), familyTotals: !memberId });
      else {
        reportUpdate = renderReports(host,transactions,{
          ...reportOptions,period,anchor,showUsage:false,categoryFor:row=>row.familyCategory,
          transferRows:rows.filter(row => row.transfer && (memberId ? row.ownerId === memberId : row.id.startsWith('transfer:'))),familyTotals:!memberId,
          onChange(next) {
            period = next.period;
            anchor = next.anchor;
            reportOptions = {comparison:next.comparison, previousAnchor:next.previousAnchor, categoryType:next.categoryType,threshold:next.threshold,expenseFocus:next.expenseFocus};
            drawContributions();
          },
        });
      }
    }
    content.querySelector('.fm-report-note').hidden = tab === 'transfers';
    content.querySelector('.fm-report-note').textContent = memberId
      ? 'Переводы участника учтены в его доходах и расходах.'
      : 'Переводы между участниками исключены из семейных доходов и расходов.';
    drawContributions();
  }

  function refresh() {
    if (!root.isConnected) return;
    const state = getFamilyState();
    const next = !state.uid ? 'guest' : state.group ? 'group-'+state.group.id : 'enrol-'+enrolMode;
    if (next !== key) {
      if (key.startsWith('group-')) {
        invite=null; confirm=null; memberId=''; tab='overview'; profileDraft=null;
        period='month'; anchor=new Date(); reportOptions={comparison:'previous',categoryType:'expense'};
        stateSnapshot=null; rows=[]; financialKey=''; currentTab=''; contributionKey=''; reportUpdate=null;
      }
      key=next; lastMembers='';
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
    const network = status.querySelector('[data-network]');
    const freshness = status.querySelector('[data-fm-freshness]');
    network.textContent = state.error || state.progress || ({
      syncing:'Обновляем семейные данные…',offline:'Без сети',error:'Не удалось загрузить семейные данные',
      pending:'Ожидает синхронизации',ok:'Семейные данные обновляются автоматически',
    }[state.phase] || 'Проверяем семейные данные…');
    const fresh = state.phase === 'ok';
    const label = state.phase === 'partial'
      ? (state.lastVerifiedAt ? 'Последняя полная проверка — ' + checkedLabel(state.lastVerifiedAt) : '')
      : state.lastVerifiedAt ? (fresh ? 'Обновлено: ' : 'Показаны данные на ') + checkedLabel(state.lastVerifiedAt)
      : state.group ? 'Сохранённые данные · время последней проверки неизвестно' : '';
    if (freshness.textContent !== label) freshness.textContent = label;
    status.dataset.familyPhase = state.phase;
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
      const result = await work();
      if (root.isConnected) { refresh(); tell(result?.phase === 'partial' ? '' : success); }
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
    const form=event.target;
    if (!form.matches('form[data-form]')) return;
    event.preventDefault();
    if (busy) return;
    if (form.dataset.form === 'profile') {
      const current = getFamilyState();
      if (!profileDraft || !current.uid || current.group?.creatorId !== current.uid) return;
      const name = form.elements.name.value.trim(), description = form.elements.description.value.trim();
      if (!name) { tell('Введите название семьи.',true); form.elements.name.focus(); return; }
      const familyId = current.group.id, expectedRevision = profileDraft.revision;
      run(async()=>{
        try { await updateFamilyProfile({familyId,name,description,expectedRevision}); }
        catch (error) {
          const latest = getFamilyState().group;
          if (error?.code === 'FAMILY_PROFILE_CONFLICT' && latest?.id === familyId && profileDraft) {
            profileDraft.revision = latest.profileRevision;
            profileDraft.conflict = true;
            form.querySelector('[data-profile-conflict]').hidden=false;
          }
          throw error;
        }
        profileDraft=null;
        if (root.isConnected) { refresh(); content.querySelector('[data-fm=edit-profile]')?.focus({preventScroll:true}); }
      },'Профиль семьи сохранён.');
      return;
    }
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
    if (action === 'tab-transfers') { showTab('transfers'); return; }
    if (action === 'refresh') { run(syncFamilyNow,'Семейные данные обновлены.'); return; }
    if (action === 'create-mode' || action === 'join-mode') {
      enrolMode=action === 'join-mode' ? 'join':'create'; refresh(); return;
    }
    if (action === 'edit-profile') {
      const state = getFamilyState();
      if (!state.uid || state.group?.creatorId !== state.uid) return;
      profileDraft = {revision:state.group.profileRevision, conflict:false};
      profileTools(state);
      const form = content.querySelector('form[data-form=profile]');
      form.elements.name.value = state.group.name || '';
      form.elements.description.value = state.group.description || '';
      form.elements.name.focus();
      return;
    }
    if (action === 'cancel-profile') {
      profileDraft=null; refresh(); content.querySelector('[data-fm=edit-profile]')?.focus(); return;
    }
    if (action === 'tab-overview' || action === 'tab-reports') { showTab(action.slice(4)); return; }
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
    if (action === 'prev' || action === 'next') {
      anchor=shiftPeriod(period,anchor,action==='next'?1:-1);
      refresh();
    }
  });
  root.addEventListener('change', event => {
    if (event.target.name === 'transfer-period' && ['day','week','month','year'].includes(event.target.value)) {
      period = event.target.value; refresh(); return;
    }
    const input=event.target;
    if (input.matches('.fm-view [name=member]')) memberId=input.value;
    else if (input.matches('.fm-date-nav [name=date]') && input.value && input.validity.valid) anchor=new Date(input.value+'T12:00:00');
    else return;
    refresh();
  });
  // Change only the status label for each page, without rebuilding charts or forms.
  function showProgress(event) {
    if (root.isConnected) root.querySelector('[data-network]').textContent = event.detail;
  }
  window.addEventListener('kopeyka:family-progress', showProgress);
  const observer = new MutationObserver(()=>{ if(root.parentElement!==container)dispose(); });
  function dispose() {
    window.removeEventListener('kopeyka:family-progress', showProgress);
    observer.disconnect();
    if(mounted.get(container)?.root===root)mounted.delete(container);
  }
  observer.observe(container,{childList:true});
  mounted.set(container,{root,refresh,updateInvite,dispose});
  refresh();
}
