import { api, fmtDate, dow, toast, getUser, escapeHtml, renderAuthBar } from './app.js';
import { mountPlanPicker, packageFields } from './package-plan-picker.js';
import { shiftPeriod, periodLabel, heroView, tierView, rowsView, detailItems, DETAIL_PAGE, moreLabel, FOOT_NOTE } from './coach-payroll-view.js';
import { seriesConfirmHtml, seriesDoneText } from './series-reschedule-view.js';
import { bookingMenuHtml } from './booking-edit-view.js';

const $ = (id) => document.getElementById(id);
const DOW_LABELS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
let me = null;
let isAdmin = false;
let selectedCoachId = null; // admin 代選的教練 id；null = 自己/未選
const expandedMembers = new Set(); // 展開中的客人 member_id（重繪時保留展開狀態）

// admin 代選教練時，GET/DELETE 用的 querystring；非 admin 或未選 → 空字串（落回 self）
function coachQuery() {
  return (isAdmin && selectedCoachId != null) ? `?coachId=${selectedCoachId}` : '';
}
// admin 代選教練時，POST/PATCH body 補上 coachId
function withCoach(body) {
  return (isAdmin && selectedCoachId != null) ? { ...body, coachId: selectedCoachId } : body;
}
// 登錄/預覽目標教練：管理者用登錄分頁選的（非 all）；一般教練落回自己（後端 resolveCoach）
function regTargetBody(body) {
  return (isAdmin && regViewCoachId && regViewCoachId !== 'all') ? { ...body, coachId: Number(regViewCoachId) } : body;
}
// admin 尚未選教練（且自己沒有教練檔案）→ 顯示提示、不打 API
function needsCoachSelection() { return isAdmin && selectedCoachId == null; }
const PICK_PROMPT = '<p class="text-slate-500">請先從上方選擇教練</p>';

function refreshPendingBanner() {
  const banner = $('pending-banner');
  if (!banner) return;
  banner.classList.toggle('hidden', !(me && !me.is_active));
}

// 班表時間欄：下拉只給 10 分為單位（00/10/20/30/40/50），呈現像 Google Calendar 的小捲動框；
// 手動仍可打精確分鐘（送出/離開焦點時正規化為 HH:MM）。原生時間欄/ datalist 的下拉高度無法自訂，故自製。
const TIME10_OPTIONS = Array.from({ length: 24 * 6 }, (_, i) =>
  `${String(Math.floor(i / 6)).padStart(2, '0')}:${String((i % 6) * 10).padStart(2, '0')}`);
function normTime(v) {
  v = (v || '').trim();
  if (!v) return '';
  let h, m;
  if (v.includes(':')) { const p = v.split(':'); h = p[0]; m = p[1]; }
  else { const d = v.replace(/\D/g, ''); if (d.length <= 2) { h = d; m = '0'; } else { h = d.slice(0, d.length - 2); m = d.slice(-2); } }
  h = parseInt(h, 10); m = parseInt(m, 10);
  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return v; // 無法解析 → 原樣，交後端擋
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
const TIME10_ATTRS = 'type="text" inputmode="numeric" maxlength="5" placeholder="HH:MM" autocomplete="off" data-time10';

// 自訂時間下拉（固定高度小框、可捲動）。掛在 body 以免被父層裁切。
function attachTimeDropdown(input) {
  const dd = document.createElement('div');
  dd.className = 'time-dd';
  dd.style.display = 'none';
  document.body.appendChild(dd);
  const position = () => {
    const r = input.getBoundingClientRect();
    dd.style.left = `${r.left}px`;
    dd.style.top = `${r.bottom + 2}px`;
    dd.style.width = `${r.width}px`;
  };
  const show = () => {
    const digits = input.value.replace(/\D/g, '');
    const opts = TIME10_OPTIONS.filter(t => !digits || t.replace(':', '').startsWith(digits));
    if (!opts.length) { dd.style.display = 'none'; return; } // 打精確分鐘(非10單位) → 不顯示
    dd.innerHTML = opts.map(t => `<div class="time-dd-opt" data-v="${t}">${t}</div>`).join('');
    position();
    dd.style.display = 'block';
    // 捲到目前值附近（沒值則 08:00）
    const anchor = dd.querySelector(`[data-v="${normTime(input.value)}"]`) || dd.querySelector('[data-v="08:00"]');
    if (anchor) dd.scrollTop = Math.max(0, anchor.offsetTop - dd.clientHeight / 2);
  };
  const hide = () => { dd.style.display = 'none'; };
  input.addEventListener('focus', show);
  input.addEventListener('input', show);
  input.addEventListener('blur', () => setTimeout(() => { if (input.value.trim()) input.value = normTime(input.value); hide(); }, 150));
  dd.addEventListener('mousedown', (e) => {
    const o = e.target.closest('.time-dd-opt');
    if (!o) return;
    e.preventDefault(); // 保持 input 焦點、避免先觸發 blur
    input.value = o.dataset.v;
    hide();
  });
  window.addEventListener('scroll', () => { if (dd.style.display !== 'none') position(); }, true);
  window.addEventListener('resize', () => { if (dd.style.display !== 'none') position(); });
}

async function init() {
  // 先取真正的使用者（含 is_admin），決定是否顯示教練下拉。
  const authUser = await api('/api/auth/me').catch(() => ({ role: 'coach' }));
  isAdmin = !!authUser.is_admin;

  if (isAdmin) {
    try {
      await setupCoachPicker(); // 顯示+填入下拉，預設選自己（若有教練檔案）
    } catch (e) {
      toast(`載入教練清單失敗：${e.message}`, 'error');
    }
  } else {
    try {
      me = await api('/api/coach/me');
    } catch (e) {
      if (e.status === 404) { location.href = '/'; return; }
      throw e;
    }
  }

  refreshPendingBanner();
  await renderAuthBar(authUser);

  // Tab switching
  document.querySelectorAll('.tab').forEach(t => {
    t.addEventListener('click', () => switchTab(t.dataset.tab));
  });

  switchTab('register'); // 預設落在登錄預約（教練日常主要操作；含管理者共用下拉隱藏邏輯）
  document.body.style.visibility = 'visible';
}

// admin：建立教練下拉。只列已啟用教練；若自己的教練檔案未啟用也補進清單以支援「預設選自己」。
async function setupCoachPicker() {
  const picker = $('coach-picker');
  let self = null;
  try { self = await api('/api/coach/me'); } catch (e) { if (e.status !== 404) throw e; }
  myCoachId = self?.id ?? null; // 登錄預約頁籤「預設選自己」用（登入者自己的教練身份）

  const all = await api('/api/admin/coaches');
  const active = all.filter(c => c.is_active);
  if (self && !active.some(c => c.id === self.id)) active.unshift(self);

  picker.innerHTML = '<option value="">— 請選擇教練 —</option>' +
    active.map(c => `<option value="${c.id}">${escapeHtml(c.display_name)}${c.is_active ? '' : '（未啟用）'}</option>`).join('');

  if (self) {
    selectedCoachId = self.id;
    me = self;
    picker.value = String(self.id);
  } else {
    selectedCoachId = null;
    me = null;
  }
  picker.classList.remove('hidden');
  picker.addEventListener('change', onCoachChange);
}

async function onCoachChange() {
  const v = $('coach-picker').value;
  selectedCoachId = v ? Number(v) : null;
  expandedMembers.clear(); // 換教練重新開始
  resetPayroll();
  me = (selectedCoachId == null) ? null : await api(`/api/coach/me${coachQuery()}`);
  refreshPendingBanner();
  switchTab('bookings'); // 切回第一個分頁並重渲染
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('tab-active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('hidden', p.id !== `tab-${name}`));
  if (name === 'bookings') renderBookings();
  if (name === 'availability') renderAvailability();
  if (name === 'profile') renderProfile();
  if (name === 'register') renderRegister();
  if (name === 'payroll') renderPayroll();
  // 登錄分頁用自己的「全部教練」選擇器；隱藏共用下拉避免混淆。共用下拉只給管理者 →
  // 非管理者完全不碰（否則 toggle(class,false) 會把本該隱藏的空下拉顯示出來）。
  const sharedPicker = $('coach-picker');
  if (isAdmin && sharedPicker) sharedPicker.classList.toggle('hidden', name === 'register');
}

// '2026-06-21T17:00:00' → '06/21 17:00'（緊湊、省年）
function fmtSlot(startAt) {
  return String(startAt || '').slice(5, 16).replace('T', ' ').replace('-', '/');
}
function statusDot(b) {
  return b.paid_at ? '<span class="nk-dot ok">已確認</span>' : '<span class="nk-dot warn">待確認</span>';
}

async function renderBookings() {
  const wrap = $('tab-bookings');
  if (needsCoachSelection()) { wrap.innerHTML = PICK_PROMPT; return; }
  const list = await api(`/api/coach/me/bookings${coachQuery()}`);
  if (list.length === 0) { wrap.innerHTML = '<p class="text-slate-500">沒有預約</p>'; return; }

  const now = Date.now();
  const isUpcoming = (b) => b.status !== 'cancelled' && new Date(b.start_at).getTime() > now;
  const asc = (a, b) => (a.start_at < b.start_at ? -1 : 1);
  const desc = (a, b) => (a.start_at > b.start_at ? -1 : 1);

  // 依 member_id 分組
  const groups = new Map();
  for (const b of list) {
    let g = groups.get(b.member_id);
    if (!g) { g = { memberId: b.member_id, memberName: b.member_name, has1on2: false, gs: [] }; groups.set(b.member_id, g); }
    g.gs.push(b);
    if (b.session_type === '1on2') g.has1on2 = true;
  }
  // 標題名牌：整組每一堂都是同一位同行才顯示 A＋B，否則只顯示 A
  for (const g of groups.values()) {
    const mate = g.gs[0].companion_name && g.gs.every(b => b.companion_name === g.gs[0].companion_name)
      ? g.gs[0].companion_name : null;
    g.name = mate ? `${g.memberName}＋${mate}` : g.memberName;
  }

  // 每組算錨點 + 排序資料
  const cards = [];
  for (const g of groups.values()) {
    const active = g.gs.filter(b => b.status !== 'cancelled');
    const upcoming = active.filter(isUpcoming).sort(asc);
    const pastActive = active.filter(b => !isUpcoming(b)).sort(desc);
    const cancelled = g.gs.filter(b => b.status === 'cancelled').sort(desc);
    const anchor = upcoming[0] || pastActive[0] || cancelled[0];
    cards.push({ g, activeCount: active.length, hasUpcoming: upcoming.length > 0, anchor,
      ordered: [...upcoming, ...pastActive, ...cancelled] });
  }

  // 群組排序：有 upcoming 在前（錨點升冪）；無 upcoming 在後（錨點降冪）
  cards.sort((A, B) => {
    if (A.hasUpcoming !== B.hasUpcoming) return A.hasUpcoming ? -1 : 1;
    return A.hasUpcoming ? asc(A.anchor, B.anchor) : desc(A.anchor, B.anchor);
  });

  const anchorStatus = (b) => (b.status === 'cancelled'
    ? '<span class="nk-dot" style="color:var(--ink-mute)">已取消</span>' : statusDot(b));
  const sessRow = (b) => {
    const tag = b.session_type === '1on2' ? ' <span class="nk-tag">1對2</span>' : '';
    if (b.status === 'cancelled') {
      return `<div class="bk-sess is-cancelled"><span class="bk-sess-when" style="color:var(--ink-mute)">${fmtSlot(b.start_at)}${tag} · 已取消${b.cancel_reason ? `（${escapeHtml(b.cancel_reason)}）` : ''}</span></div>`;
    }
    if (!isUpcoming(b)) {
      return `<div class="bk-sess"><span class="bk-sess-when" style="color:var(--ink-mute)">${fmtSlot(b.start_at)}${tag} · 已結束</span></div>`;
    }
    return `<div class="bk-sess"><span class="bk-sess-when">${fmtSlot(b.start_at)}${tag} ${statusDot(b)}</span><button data-id="${b.id}" class="bk-cancel cancel-btn">緊急取消</button></div>`;
  };

  // Rail Rule：只有首個「有 upcoming」的群組卡掛左緣鐵軌（下一堂）
  const nextCard = cards.find(c => c.hasUpcoming) || null;
  let html = '<div id="bk-list">';
  for (const c of cards) {
    const g = c.g;
    const allPast = c.hasUpcoming ? '' : ' is-allpast';
    const isNext = c === nextCard ? ' is-next' : '';
    const nameTag = g.has1on2 ? ' <span class="nk-tag">1對2</span>' : '';
    if (g.gs.length === 1) {
      const b = g.gs[0];
      const canCancel = isUpcoming(b);
      html += `
        <div class="bk-group bk-single${allPast}${isNext}">
          <div class="bk-head">
            <div class="bk-id">
              <span class="bk-name">${escapeHtml(g.name)}</span>${nameTag}
              <span class="bk-sep"></span>
              <span class="bk-next-d">${fmtSlot(b.start_at)}</span>
              ${anchorStatus(b)}
            </div>
            ${canCancel ? `<button data-id="${b.id}" class="bk-cancel cancel-btn">緊急取消</button>` : ''}
          </div>
        </div>`;
    } else {
      const open = expandedMembers.has(g.memberId) ? ' open' : '';
      html += `
        <div class="bk-group${open}${allPast}${isNext}" data-mid="${g.memberId}">
          <div class="bk-head bk-toggle">
            <div class="bk-id">
              <span class="bk-name">${escapeHtml(g.name)}</span>${nameTag}
              <span class="bk-sep"></span>
              <span class="bk-next-d">${fmtSlot(c.anchor.start_at)}</span>
              ${anchorStatus(c.anchor)}
            </div>
            <span class="bk-count">共 ${c.activeCount} 堂</span>
            <svg class="bk-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>
          </div>
          <div class="bk-body">${c.ordered.map(sessRow).join('')}</div>
        </div>`;
    }
  }
  html += '</div>';
  wrap.innerHTML = html;

  const listEl = $('bk-list');
  const syncFocus = () => listEl.classList.toggle('has-open', listEl.querySelector('.bk-group.open') != null);
  syncFocus();

  // 展開/收合（點 head；點到取消鈕不觸發）
  wrap.querySelectorAll('.bk-toggle').forEach(head => {
    head.addEventListener('click', (e) => {
      if (e.target.closest('.cancel-btn')) return;
      const group = head.closest('.bk-group');
      const mid = Number(group.dataset.mid);
      if (group.classList.toggle('open')) expandedMembers.add(mid); else expandedMembers.delete(mid);
      syncFocus();
    });
  });

  // 緊急取消
  wrap.querySelectorAll('.cancel-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const reason = prompt('取消原因（會通知會員）：');
      if (!reason) return;
      try {
        await api(`/api/bookings/${btn.dataset.id}${coachQuery()}`, { method: 'DELETE', body: { reason } });
        toast('已取消');
        renderBookings();
      } catch (err) {
        toast(`取消失敗：${err.message}`, 'error');
      }
    });
  });
}

async function renderAvailability() {
  if (needsCoachSelection()) { $('tab-availability').innerHTML = PICK_PROMPT; return; }
  const [rules, exceptions] = await Promise.all([
    api(`/api/coach/me/rules${coachQuery()}`),
    api(`/api/coach/me/exceptions${coachQuery()}`),
  ]);

  $('tab-availability').innerHTML = `
    <details open class="mb-5">
      <summary class="section-title cursor-pointer" style="margin-bottom:10px;">每週基底班表</summary>
      <div id="rule-list" class="space-y-2 mb-4"></div>
      <details class="card mb-2">
        <summary class="font-semibold cursor-pointer">+ 新增規則</summary>
      <form id="rule-form" class="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-2">
        <select name="day_of_week" class="border rounded p-2 text-sm">
          ${DOW_LABELS.map((l, i) => `<option value="${i}">${l}</option>`).join('')}
        </select>
        <input ${TIME10_ATTRS} name="start_time" class="border rounded p-2 text-sm">
        <input ${TIME10_ATTRS} name="end_time" class="border rounded p-2 text-sm">
        <button class="btn-primary text-sm">加入</button>
      </form>
      </details>
    </details>

    <details open class="mb-2">
      <summary class="section-title cursor-pointer" style="margin-bottom:10px;">特殊日期（請假 / 加開）</summary>
      <div id="exception-list" class="space-y-2 mb-4"></div>
      <details class="card">
        <summary class="font-semibold cursor-pointer">+ 標記例外</summary>
      <form id="exception-form" class="mt-3 space-y-2">
        <div class="flex gap-2">
          <input type="date" name="exception_date" required class="border rounded p-2 text-sm flex-1">
          <select name="type" class="border rounded p-2 text-sm">
            <option value="leave">請假</option>
            <option value="extra">加開</option>
          </select>
        </div>
        <label class="flex items-center gap-2 text-sm" id="ex-allday-wrap">
          <input type="checkbox" id="ex-allday" checked> 整天
        </label>
        <div class="flex gap-2 hidden" id="ex-times">
          <input ${TIME10_ATTRS} name="start_time" class="border rounded p-2 text-sm flex-1">
          <input ${TIME10_ATTRS} name="end_time" class="border rounded p-2 text-sm flex-1">
        </div>
        <input type="text" name="note" placeholder="備註（選填）" class="border rounded p-2 text-sm w-full">
        <button class="btn-primary text-sm w-full">加入</button>
      </form>
      </details>
    </details>
  `;

  // 重繪時先移除舊的下拉浮層（避免殘留），再為每個時間欄掛自訂下拉 + 正規化。
  document.querySelectorAll('.time-dd').forEach(el => el.remove());
  document.querySelectorAll('#tab-availability input[data-time10]').forEach(attachTimeDropdown);

  const ruleList = $('rule-list');
  if (rules.length === 0) ruleList.innerHTML = '<p class="text-slate-500 text-sm">還沒設定班表</p>';
  for (const r of rules) {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between p-2 border rounded av-row';
    row.innerHTML = `<span class="av-text">${DOW_LABELS[r.day_of_week]} ${r.start_time}–${r.end_time}</span>
      <button data-id="${r.id}" class="text-red-500 text-sm rule-del">刪除</button>`;
    ruleList.appendChild(row);
  }
  ruleList.querySelectorAll('.rule-del').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('確定刪除？')) return;
    await api(`/api/coach/me/rules/${b.dataset.id}${coachQuery()}`, { method: 'DELETE' });
    renderAvailability();
  }));

  $('rule-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const start = normTime(fd.get('start_time'));
    const end = normTime(fd.get('end_time'));
    if (!start || !end) { toast('請選擇起訖時間', 'error'); return; }
    try {
      await api('/api/coach/me/rules', {
        method: 'POST',
        body: withCoach({ day_of_week: Number(fd.get('day_of_week')), start_time: start, end_time: end }),
      });
      toast('已加入');
      renderAvailability();
    } catch (err) {
      const m = { invalid_time: '結束時間需晚於開始', invalid_time_format: '時間格式錯誤' };
      toast(m[err.data?.error] || `錯誤：${err.message}`, 'error');
    }
  });

  const exList = $('exception-list');
  if (exceptions.length === 0) exList.innerHTML = '<p class="text-slate-500 text-sm">沒有特殊日期</p>';
  for (const ex of exceptions) {
    const row = document.createElement('div');
    // 狀態小圓點 + 色字（取代 🟡🟢）：請假=琥珀菱形點、加開=綠色圓點
    const tag = ex.type === 'leave'
      ? (ex.start_time
          ? `<span class="nk-dot amber">請假 ${ex.start_time}–${ex.end_time}</span>`
          : '<span class="nk-dot amber">請假（整天）</span>')
      : `<span class="nk-dot green">加開 ${ex.start_time}–${ex.end_time}</span>`;
    row.className = 'flex items-center justify-between p-2 border rounded av-row';
    row.innerHTML = `<span class="av-text flex items-center gap-2 flex-wrap">${ex.exception_date} · ${tag}${ex.note ? ` · ${escapeHtml(ex.note)}` : ''}</span>
      <button data-id="${ex.id}" class="text-red-500 text-sm ex-del">刪除</button>`;
    exList.appendChild(row);
  }
  exList.querySelectorAll('.ex-del').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('確定刪除？')) return;
    await api(`/api/coach/me/exceptions/${b.dataset.id}${coachQuery()}`, { method: 'DELETE' });
    renderAvailability();
  }));

  // 表單切換：加開 → 一律顯示時段、無「整天」；請假 → 顯示「整天」勾選框，
  // 勾「整天」時隱藏時段（整天請假），取消勾選則指定時段（部分請假）。
  const exTypeSel = $('exception-form').querySelector('[name=type]');
  const exAllday = $('ex-allday');
  function syncExceptionForm() {
    const isLeave = exTypeSel.value === 'leave';
    $('ex-allday-wrap').classList.toggle('hidden', !isLeave);
    const showTimes = !isLeave || !exAllday.checked;
    $('ex-times').classList.toggle('hidden', !showTimes);
  }
  exTypeSel.addEventListener('change', syncExceptionForm);
  exAllday.addEventListener('change', syncExceptionForm);
  syncExceptionForm();

  $('exception-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const type = fd.get('type');
    const allDay = type === 'leave' && exAllday.checked;
    const start_time = allDay ? null : (normTime(fd.get('start_time')) || null);
    const end_time = allDay ? null : (normTime(fd.get('end_time')) || null);
    if (!allDay && (!start_time || !end_time)) { toast('請選擇起訖時間', 'error'); return; }
    try {
      await api('/api/coach/me/exceptions', {
        method: 'POST',
        body: withCoach({ exception_date: fd.get('exception_date'), type, start_time, end_time, note: fd.get('note') || null }),
      });
      toast('已加入');
      renderAvailability();
    } catch (err) {
      const m = { invalid_time: '結束時間需晚於開始', invalid_time_format: '時間格式錯誤', missing_time: '請選擇起訖時間' };
      toast(m[err.data?.error] || `錯誤：${err.message}`, 'error');
    }
  });
}

async function renderProfile() {
  if (needsCoachSelection() || !me) { $('tab-profile').innerHTML = PICK_PROMPT; return; }
  $('tab-profile').innerHTML = `
    <form id="profile-form" class="space-y-3 max-w-lg">
      <label class="block">
        <span class="text-sm text-slate-600">顯示名稱</span>
        <input name="display_name" value="${escapeAttr(me.display_name)}" class="mt-1 w-full border rounded p-2 text-sm" required>
      </label>
      <label class="block">
        <span class="text-sm text-slate-600">專長</span>
        <input name="specialty" value="${escapeAttr(me.specialty || '')}" class="mt-1 w-full border rounded p-2 text-sm" placeholder="例：增肌減脂 · 體態雕塑">
      </label>
      <label class="block">
        <span class="text-sm text-slate-600">介紹</span>
        <textarea name="bio" rows="4" class="mt-1 w-full border rounded p-2 text-sm">${escapeHtml(me.bio || '')}</textarea>
      </label>
      <div>
        <span class="text-sm text-slate-600 profile-field-label">頭像</span>
        <div class="flex items-center gap-3 mt-1">
          <div class="w-16 h-16 rounded-full bg-slate-200 overflow-hidden">
            ${me.avatar_path ? `<img src="/avatars/${me.avatar_path}" class="w-full h-full object-cover">` : ''}
          </div>
          <input type="file" id="avatar-input" accept="image/png,image/jpeg" class="text-sm">
        </div>
      </div>
      <button class="btn-primary">儲存</button>
    </form>
  `;

  $('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/coach/me/profile', {
        method: 'PATCH',
        body: withCoach({
          display_name: fd.get('display_name'),
          specialty: fd.get('specialty') || null,
          bio: fd.get('bio') || null,
        }),
      });
      const file = $('avatar-input').files[0];
      if (file) {
        if (file.size > 2 * 1024 * 1024) { toast('頭像超過 2MB', 'error'); return; }
        const reader = new FileReader();
        reader.onload = async () => {
          await api('/api/coach/me/avatar', { method: 'POST', body: withCoach({ avatar_base64: reader.result }) });
          toast('已儲存');
          me = await api(`/api/coach/me${coachQuery()}`);
          renderProfile();
        };
        reader.readAsDataURL(file);
      } else {
        toast('已儲存');
        me = await api(`/api/coach/me${coachQuery()}`);
      }
    } catch (err) { toast(`錯誤：${err.message}`, 'error'); }
  });
}

function escapeAttr(s) { return escapeHtml(s); }

// ===== 薪資預估：教練看自己這一期的應發與升階門檻 =====
// 字串與數字全部來自 coach-payroll-view.js；這裡只管讀取、狀態與畫 HTML。
let pePeriod = null;         // null＝本期；否則 'YYYY-MM'
const peOpen = new Set();    // 展開中的列（oneOnOne／group／shift）
const peShowAll = new Set(); // 已按「顯示全部」的列
let peSeq = 0;               // 請求序號：較舊的回應晚到就丟掉
let peData = null;           // 畫面上這一期的資料；開合列、顯示全部都從這裡重畫，不重打 API
const PE_LOADING = '<p class="text-slate-500">載入中…</p>';
const PE_FAILED = '<p class="text-slate-500">讀取失敗，請重新整理再試一次</p>';
const PE_CHEV = '<svg class="pe-chev" aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 2.5 9.5 7 5 11.5"/></svg>';

// 換教練：回到本期、收起全部列，還在路上的回應作廢
function resetPayroll() {
  pePeriod = null; peOpen.clear(); peShowAll.clear(); peData = null; peSeq++;
}

function payrollUrl() {
  const q = new URLSearchParams();
  if (pePeriod) q.set('period', pePeriod);
  if (isAdmin && selectedCoachId != null) q.set('coachId', String(selectedCoachId));
  const s = q.toString();
  return `/api/coach/me/payroll${s ? `?${s}` : ''}`;
}

async function renderPayroll() {
  const panel = $('tab-payroll');
  const seq = ++peSeq;
  if (needsCoachSelection()) { panel.innerHTML = PICK_PROMPT; return; }
  // 換期別時期別列留著（按鈕照樣能按），只把下面換成載入中；第一次進來整塊載入中
  const body = peData && panel.querySelector('.pe-body');
  if (body) body.innerHTML = PE_LOADING; else panel.innerHTML = PE_LOADING;
  // 讀取或畫面出錯（例如回傳形狀不對）都顯示讀取失敗，不讓面板卡在載入中
  try {
    const data = await api(payrollUrl());
    if (seq !== peSeq) return;
    peData = data;
    drawPayroll();
  } catch {
    if (seq !== peSeq) return;
    peData = null;
    panel.innerHTML = PE_FAILED;
  }
}

function drawPayroll() {
  const panel = $('tab-payroll');
  const p = periodLabel(peData);
  const navFocus = document.activeElement?.closest?.('#tab-payroll [data-pe-nav]')?.dataset.peNav;
  panel.innerHTML = `
    <div class="pe">
      <div class="pe-period">
        <div class="pe-period-when">
          <span class="pe-period-name">${escapeHtml(p.name)}</span>
          <span class="pe-period-range">${escapeHtml(p.range)}</span>
        </div>
        <div class="pe-nav">
          <button type="button" data-pe-nav="-1"><span aria-hidden="true">◀&#xFE0E;</span> 上一期</button>
          <button type="button" data-pe-nav="0"${p.isCurrent ? ' class="is-current"' : ''}>本期</button>
          <button type="button" data-pe-nav="1">下一期 <span aria-hidden="true">▶&#xFE0E;</span></button>
        </div>
      </div>
      <div class="pe-body">${payrollBodyHtml(peData)}</div>
    </div>`;
  panel.querySelector('.pe').addEventListener('click', onPayrollClick);
  if (navFocus) panel.querySelector(`[data-pe-nav="${navFocus}"]`)?.focus();
}

// 段落 [{ t, b?, up? }] → HTML：b 粗體、b＋up 升階強調，文字一律跳脫
const peSegs = (segs) => segs.map((s) => (s.b ? `<b${s.up ? ' class="up"' : ''}>${escapeHtml(s.t)}</b>` : escapeHtml(s.t))).join('');

function payrollBodyHtml(d) {
  const h = heroView(d);
  return `
    <div class="pe-hero">
      <div class="pe-label">${escapeHtml(h.label)}</div>
      <div class="pe-total"><small>NT$</small>${escapeHtml(h.amount)}</div>
      ${h.note ? `<p class="pe-hero-note">${escapeHtml(h.note)}</p>` : ''}
    </div>
    <div class="pe-rows">${rowsView(d).map((r) => payrollRowHtml(d, r)).join('')}</div>
    <p class="pe-foot">${escapeHtml(FOOT_NOTE)}</p>`;
}

function payrollRowHtml(d, r) {
  const open = r.count > 0 && peOpen.has(r.key);
  const cells = `
    <span class="pe-row-name">${escapeHtml(r.name)}</span>
    <span class="pe-row-meta">${peSegs(r.meta)}${r.warn ? `<span class="pe-st is-warn">${escapeHtml(r.warn)}</span>` : ''}</span>
    <span class="pe-row-amt">${escapeHtml(r.amount)}</span>`;
  const head = r.count > 0
    ? `<button type="button" class="pe-row-head" data-pe-row="${r.key}" aria-expanded="${open}">${cells}${PE_CHEV}</button>`
    : `<div class="pe-row-head">${cells}</div>`;
  const tier = r.key === 'oneOnOne' ? payrollTierHtml(d) : '';
  return `<div class="pe-row${open ? ' is-open' : ''}">${head}${tier}${open ? payrollDetailHtml(d, r.key) : ''}</div>`;
}

function payrollTierHtml(d) {
  const t = tierView(d);
  if (!t) return '';
  const aria = t.legend.map((l) => `${l.label} ${l.value}`).join('、') + (t.goal ? `，${t.goal}` : '');
  return `
    <div class="pe-tier">
      <div class="pe-track" role="img" aria-label="${escapeHtml(aria)}">
        <span class="pe-track-done" style="width:${Number(t.doneWidth)}%"></span>
        <span class="pe-track-booked" style="width:${Number(t.bookedWidth)}%"></span>
      </div>
      <div class="pe-legend">
        ${t.legend.map((l) => `<span><i class="pe-sw-${l.kind}"></i>${escapeHtml(l.label)} <b>${escapeHtml(String(l.value))}</b></span>`).join('')}
        ${t.goal ? `<span class="pe-legend-goal">${escapeHtml(t.goal)}</span>` : ''}
      </div>
      <p class="pe-tier-text">${peSegs(t.text)}</p>
    </div>`;
}

function payrollDetailHtml(d, key) {
  const items = detailItems(d, key);
  const shown = peShowAll.has(key) ? items : items.slice(0, DETAIL_PAGE);
  const more = items.length > shown.length
    ? `<button type="button" class="pe-more" data-pe-more="${key}">${escapeHtml(moreLabel(key, items.length))}</button>`
    : '';
  return `<div class="pe-detail"><div class="pe-list">${shown.map(payrollItemHtml).join('')}${more}</div></div>`;
}

function payrollItemHtml(it) {
  const st = it.status ? `<span class="pe-st${it.status.booked ? ' is-booked' : ''}">${escapeHtml(it.status.label)}</span>` : '<span></span>';
  const tag = it.tag ? ` <span class="nk-tag">${escapeHtml(it.tag)}</span>` : '';
  return `<div class="pe-li">
    <span class="pe-li-when">${escapeHtml(it.when)}<i>${escapeHtml(it.dow)}</i>${escapeHtml(it.time)}</span>
    <span class="pe-li-who">${escapeHtml(it.title)}${tag}<span class="pe-li-src">${escapeHtml(it.sub)}</span></span>
    ${st}
    <span class="pe-li-amt">${escapeHtml(it.amount)}</span>
  </div>`;
}

function onPayrollClick(e) {
  if (!peData) return; // 換教練中（resetPayroll 之後）舊畫面還在，按了不理
  const nav = e.target.closest('[data-pe-nav]');
  if (nav) {
    const step = Number(nav.dataset.peNav);
    // 以「正在看（或正在讀）的那一期」為準往前後推；本期＝null
    pePeriod = step === 0 ? null : shiftPeriod(pePeriod ?? peData.currentPeriod, step);
    peOpen.clear(); peShowAll.clear();
    renderPayroll();
    return;
  }
  const head = e.target.closest('button[data-pe-row]');
  const more = e.target.closest('button[data-pe-more]');
  const key = head?.dataset.peRow || more?.dataset.peMore;
  if (!key) return;
  if (head) { if (peOpen.has(key)) peOpen.delete(key); else peOpen.add(key); } else peShowAll.add(key);
  const panel = $('tab-payroll');
  panel.querySelector('.pe-body').innerHTML = payrollBodyHtml(peData);
  // 開合：焦點回到那一列；顯示全部：焦點移到新出現的第一筆。都不捲動畫面——
  // focus() 預設會把元素捲進畫面，列頭在 20 筆上面，會把人甩回列表頂端。
  const headEl = panel.querySelector(`[data-pe-row="${key}"]`);
  const target = head ? headEl : headEl?.closest('.pe-row')?.querySelectorAll('.pe-li')[DETAIL_PAGE];
  if (target && !head) target.tabIndex = -1;
  target?.focus({ preventScroll: true });
}

// 登錄預約：週曆狀態
let regWeekOffset = 0; // 0=本週
let regViewCoachId = null; // 管理者登錄分頁檢視：null=未初始化（首次渲染時預設自己）；'all' 或 coachId 字串；一般教練不使用
let regCoachOptionsCache = null; // 教練選單 options HTML 快取（避免每次重繪重撈 /api/admin/coaches）
let myCoachId = null; // 管理者登入者自己的教練 id（setupCoachPicker 填入；無教練檔案為 null）
let regDrag = null; // 拖拉改時段中的狀態：{ id, booking, srcEl, startX, startY, pointerId, moved, ghost, dropSlot }
let regRescheduleInFlight = false; // reschedule PATCH 飛行中，擋拖曳重入
let regSuppressClick = false; // 拖放結束後吞掉緊接的合成 click（避免落點空格又開登錄彈窗）
let regDiscountCodesCache = null; // [{code,discount_type,discount_value}]
async function getDiscountCodes() {
  if (regDiscountCodesCache) return regDiscountCodesCache;
  try { regDiscountCodesCache = await api('/api/coach/discount-codes'); } catch { regDiscountCodesCache = []; }
  return regDiscountCodesCache;
}
function discountOptionsHtml(codes) {
  const label = (c) => c.discount_type === 'percent' ? `${c.discount_value}% 折扣`
    : c.discount_type === 'fixed_price' ? `每堂 $${c.discount_value}`
    : `折抵 $${c.discount_value}`;
  return '<option value="">不使用折扣碼</option>' +
    codes.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.code)} — ${label(c)}</option>`).join('');
}
const REG_HOUR_MIN = 7, REG_HOUR_MAX = 21; // 預設顯示 07:00–21:00（slot 起點）；資料超出此範圍時動態擴充，避免藏到預約
const REG_DOW = ['一','二','三','四','五','六','日'];

function regWeekRange(offset) {
  const now = new Date();
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset * 7);
  const dow = base.getDay();
  const toMonday = dow === 0 ? -6 : 1 - dow;
  const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() + toMonday);
  const pad = (n) => String(n).padStart(2, '0');
  const fk = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dates = []; for (let i = 0; i < 7; i++) { const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i); dates.push(fk(d)); }
  return { start: fk(start), dates };
}
// 週範圍文字：整週都在今年 → 10/26 – 11/01；有一天不在今年才帶年份（同年 2027/02/22 – 02/28，跨年 2025/12/29 – 2026/01/04）
function regRangeLabel(dates) {
  const a = dates[0], b = dates[6], thisYear = String(new Date().getFullYear());
  const md = (s) => s.slice(5).replace('-', '/');
  const ya = a.slice(0, 4), yb = b.slice(0, 4);
  if (ya === thisYear && yb === thisYear) return `${md(a)} – ${md(b)}`;
  if (ya === yb) return `${ya}/${md(a)} – ${md(b)}`;
  return `${ya}/${md(a)} – ${yb}/${md(b)}`;
}

async function renderRegister() {
  regDragCleanup(); // 重繪前清掉任何進行中的拖曳狀態，避免卡死
  wpClose(false);   // 跳週選擇器若開著（例如切換教練觸發重繪）一併收掉
  const panel = $('tab-register');
  const { start, dates } = regWeekRange(regWeekOffset);
  // 工具列（管理者多一個「全部教練」選擇器）
  let pickerHtml = '';
  if (isAdmin) {
    pickerHtml = `<select id="reg-coach-picker" class="border rounded p-1 text-sm" style="width:auto;"></select>`;
  }
  panel.innerHTML = `
    <div class="reg-toolbar">
      <button id="reg-prev" class="btn-secondary reg-navbtn">← 上一週</button>
      <button id="reg-today" class="btn-secondary reg-navbtn">本週</button>
      <button id="reg-next" class="btn-secondary reg-navbtn">下一週 →</button>
      ${pickerHtml}
      <button id="reg-range" class="reg-range" type="button" aria-haspopup="dialog" title="選擇日期，跳到該週"></button>
    </div>
    <div id="reg-grid" class="reg-grid-wrap"><p class="subtle">載入中…</p></div>`;
  $('reg-prev').onclick = () => { regWeekOffset--; renderRegister(); };
  $('reg-next').onclick = () => { regWeekOffset++; renderRegister(); };
  $('reg-today').onclick = () => { regWeekOffset = 0; renderRegister(); };
  $('reg-range').textContent = regRangeLabel(dates);
  $('reg-range').onclick = () => wpOpen($('reg-range'), start);

  // 管理者：填充教練選擇器（全部教練 + 各 active coach）；首次渲染預設「登入者自己」（教練身份為主），
  // 自己無教練檔案或未啟用（不在選項內）→ 回退「全部教練」。
  if (isAdmin) {
    const picker = $('reg-coach-picker');
    if (!regCoachOptionsCache) {
      let opts = '<option value="all">全部教練</option>';
      try {
        const all = await api('/api/admin/coaches');
        opts += all.filter(c => c.is_active).map(c => `<option value="${c.id}">${escapeHtml(c.display_name)}</option>`).join('');
      } catch {}
      regCoachOptionsCache = opts;
    }
    picker.innerHTML = regCoachOptionsCache;
    if (regViewCoachId === null) {
      regViewCoachId = 'all';
      if (myCoachId != null) {
        picker.value = String(myCoachId);
        if (picker.value === String(myCoachId)) regViewCoachId = String(myCoachId); // 選項存在才預設自己
      }
    }
    picker.value = regViewCoachId;
    picker.onchange = () => { regViewCoachId = picker.value; renderRegister(); };
  }

  // 取週資料
  let data;
  try {
    let url;
    // 個別教練：走單教練路徑（resolveCoach 代選），只回該教練資料；「全部教練」才 all=1 全覽
    if (isAdmin) url = regViewCoachId !== 'all'
      ? `/api/coach/week?start=${start}&coachId=${regViewCoachId}`
      : `/api/coach/week?all=1&start=${start}`;
    else url = `/api/coach/week?start=${start}`;
    data = await api(url);
  } catch (e) { $('reg-grid').innerHTML = `<p class="subtle" style="color:#dc2626;">載入失敗：${escapeHtml(e.message)}</p>`; return; }

  const slotKey = (iso) => iso.slice(0, 13);
  // 多教練同格 → 陣列
  const bookByKey = new Map(); for (const b of data.bookings || []) { const k = slotKey(b.start_at); (bookByKey.get(k) || bookByKey.set(k, []).get(k)).push(b); }
  const grpByKey = new Map(); for (const g of data.groupSessions || []) { const k = slotKey(g.start_at); (grpByKey.get(k) || grpByKey.set(k, []).get(k)).push(g); }
  const avail = new Set((data.availableSlots || []).map(s => slotKey(s.start)));
  const isAll = isAdmin && regViewCoachId === 'all';
  const targetCoachId = isAdmin ? (regViewCoachId !== 'all' ? Number(regViewCoachId) : null) : null;
  const canRegister = !isAdmin || targetCoachId != null;

  // 動態時段
  const hourOf = (iso) => Number(String(iso).slice(11, 13));
  let hMin = REG_HOUR_MIN, hMax = REG_HOUR_MAX;
  for (const b of data.bookings || []) { hMin = Math.min(hMin, hourOf(b.start_at)); hMax = Math.max(hMax, hourOf(b.start_at)); }
  for (const g of data.groupSessions || []) { hMin = Math.min(hMin, hourOf(g.start_at)); hMax = Math.max(hMax, hourOf(g.start_at)); }
  for (const s of data.availableSlots || []) { hMin = Math.min(hMin, hourOf(s.start)); hMax = Math.max(hMax, hourOf(s.start)); }
  const hours = []; for (let h = hMin; h <= hMax; h++) hours.push(h);

  // data-date／data-hour／data-cell 是給 regMarkNow() 定位「今天、現在這個小時」用的
  const head = `<div class="reg-cell reg-head reg-timecol"></div>` +
    dates.map((d, i) => `<div class="reg-cell reg-head" data-date="${d}">${REG_DOW[i]}<br><span class="reg-date">${d.slice(5).replace('-', '/')}</span></div>`).join('');
  let rows = '';
  for (const h of hours) {
    const hh = String(h).padStart(2, '0');
    rows += `<div class="reg-cell reg-timecol" data-hour="${hh}">${hh}:00</div>`;
    for (const d of dates) {
      const iso = `${d}T${hh}:00:00`; const key = `${d}T${hh}`;
      const bks = bookByKey.get(key) || []; const gps = grpByKey.get(key) || [];
      if (bks.length || gps.length) {
        let inner = bks.map(b => {
          const tag = b.session_type === '1on2' ? '1對2' : '1對1';
          const coachLbl = isAll ? `<span class="reg-sub">· ${escapeHtml(b.coach_name || '')}</span>` : '';
          const colored = isAll && b.coach_color;
          const style = colored ? ` style="background:${escapeHtml(b.coach_color)};"` : '';
          return `<div class="reg-bk${colored ? ' reg-bk-colored' : ''}" data-bk="${b.id}"${style}><span class="reg-nm">${escapeHtml(b.member_name)}${b.companion_name ? '＋' + escapeHtml(b.companion_name) : ''}</span> <span class="reg-sub">${tag}</span>${coachLbl}</div>`;
        }).join('');
        inner += gps.map(g => `<div class="reg-gp"><span class="reg-nm">${escapeHtml(g.name)}</span> <span class="reg-sub">團課${isAll ? '· ' + escapeHtml(g.coach_name || '') : ''}</span></div>`).join('');
        // 同格兩筆以上 → 左右並排（reg-side），格高維持單筆高度
        rows += `<div class="reg-cell reg-multi${bks.length + gps.length > 1 ? ' reg-side' : ''}" data-cell="${key}">${inner}</div>`;
      } else {
        const cls = (canRegister && avail.has(key)) ? 'reg-open reg-avail' : 'reg-open';
        rows += `<div class="reg-cell ${cls}" data-slot="${iso}" data-cell="${key}">＋</div>`;
      }
    }
  }
  $('reg-grid').innerHTML = `<div class="reg-grid">${head}${rows}</div>`;
  regMarkNow();
  // 空格登錄（拖放後吞掉緊接的合成 click，避免改期同時又開登錄彈窗）
  $('reg-grid').querySelectorAll('.reg-open[data-slot]').forEach(c => c.addEventListener('click', () => {
    if (regSuppressClick) { regSuppressClick = false; return; }
    if (!canRegister) { toast('請先於上方選擇要登錄的教練', 'error'); return; }
    openRegisterModal(c.dataset.slot);
  }));
  // 預約格 → 拖拉改時段（tap 仍開編輯彈窗）
  $('reg-grid').querySelectorAll('.reg-bk[data-bk]').forEach(c => {
    const booking = data.bookings.find(b => b.id === Number(c.dataset.bk));
    if (booking) bindBookingDrag(c, booking);
  });
}

// ===== 登錄週曆：今日標示（十字定位）=====
// 今天的表頭（reg-is-today）＋現在這個小時的時間欄（reg-is-nowhour）＋兩者交叉的那一格（reg-is-now）。
// 只換 class、不重繪也不重撈，所以頁面開著跨小時／跨日時可以放心定時呼叫，不會打斷拖曳或彈窗。
// 畫面上不是本週 → 找不到今天的表頭，三個都不標；現在的小時不在顯示列內（深夜、清晨）→ 只標表頭。
const REG_NOW_CLASSES = ['reg-is-today', 'reg-is-nowhour', 'reg-is-now'];
function regMarkNow() {
  const grid = document.querySelector('#reg-grid .reg-grid');
  if (!grid) return;
  const now = new Date(), pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const hh = pad(now.getHours());
  const head = grid.querySelector(`.reg-head[data-date="${today}"]`);
  const want = head ? [head, grid.querySelector(`.reg-timecol[data-hour="${hh}"]`), grid.querySelector(`[data-cell="${today}T${hh}"]`)] : [];
  REG_NOW_CLASSES.forEach((cls, i) => {
    grid.querySelectorAll(`.${cls}`).forEach(el => { if (el !== want[i]) el.classList.remove(cls); });
    want[i]?.classList.add(cls);
  });
}
setInterval(regMarkNow, 60 * 1000);
// 分頁在背景時瀏覽器會凍結計時器（手機尤其），回到前景立刻補一次
document.addEventListener('visibilitychange', () => { if (!document.hidden) regMarkNow(); });

// ===== 登錄週曆：點週範圍 → 滾輪式年/月/日選擇器，跳到所選日期所在的那一週 =====
const WP_ITEM_H = 36;   // 每列高度；滾輪可視 5 列，中間那列＝選取（上下各留 2 列空白）
let wp = null;          // 開著時：{ layer, y, m, d, years, cols: { y, m, d } }

const wpDaysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
// (y, m, d) 所在週相對本週的週數 → 直接當 regWeekOffset（用 UTC 日期運算，避開時區／夏令時間誤差）
function wpWeekOffset(y, m, d) {
  const [ty, tm, td] = regWeekRange(0).start.split('-').map(Number);
  const sel = Date.UTC(y, m - 1, d);
  const selMon = sel - ((new Date(sel).getUTCDay() + 6) % 7) * 86400000;
  return Math.round((selMon - Date.UTC(ty, tm - 1, td)) / (7 * 86400000));
}
function wpValues(k) {
  if (k === 'y') return wp.years;
  if (k === 'm') return Array.from({ length: 12 }, (_, i) => i + 1);
  return Array.from({ length: wpDaysIn(wp.y, wp.m) }, (_, i) => i + 1);
}

function wpOpen(anchor, startStr) {
  wpClose(false);
  const [y, m, d] = startStr.split('-').map(Number);
  const thisYear = new Date().getFullYear();
  const years = [];
  for (let v = Math.min(thisYear - 2, y); v <= Math.max(thisYear + 2, y); v++) years.push(v);
  const layer = document.createElement('div');
  layer.className = 'wp-layer';
  layer.innerHTML = `
    <div class="wp-pop" role="dialog" aria-label="選擇日期，跳到該週">
      <div class="wp-cols">
        ${[['y', '年'], ['m', '月'], ['d', '日']].map(([k, lbl]) => `
          <div class="wp-col"><div class="wp-lbl">${lbl}</div>
            <div class="wp-box"><div class="wp-wheel" data-k="${k}" tabindex="0" role="listbox" aria-label="${lbl}"><div class="wp-list"></div></div></div>
          </div>`).join('')}
      </div>
      <div class="wp-foot">
        <button type="button" class="wp-cancel">取消</button>
        <button type="button" class="wp-ok"></button>
      </div>
    </div>`;
  document.body.appendChild(layer);
  wp = { layer, y, m, d, years, cols: {} };
  for (const w of layer.querySelectorAll('.wp-wheel')) {
    const k = w.dataset.k;
    wp.cols[k] = { el: w, list: w.querySelector('.wp-list'), timer: null, acc: 0, target: null };
    wpFill(k);
    w.addEventListener('scroll', () => wpOnScroll(k));
    w.addEventListener('wheel', (e) => {                // 滑鼠滾輪／觸控板：一格（累積 30px）走一列，比原生捲動好控制
      e.preventDefault();
      const c = wp.cols[k];
      c.acc += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      if (Math.abs(c.acc) >= 30) { wpStep(k, Math.sign(c.acc)); c.acc = 0; }
    }, { passive: false });
    w.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); wpStep(k, e.key === 'ArrowUp' ? -1 : 1); }
      else if (e.key === 'Enter') { e.preventDefault(); wpConfirm(); }
    });
    w.addEventListener('click', (e) => {                // 點上下的數字 → 捲到那一列
      const it = e.target.closest('.wp-it');
      if (it) wpScrollTo(k, Number(it.dataset.i));
    });
  }
  layer.querySelector('.wp-cancel').onclick = () => wpClose(true);
  layer.querySelector('.wp-ok').onclick = wpConfirm;
  layer.addEventListener('pointerdown', (e) => { if (e.target === layer) wpClose(true); });   // 點選擇器外面＝取消
  layer.addEventListener('wheel', (e) => { if (e.target === layer) e.preventDefault(); }, { passive: false }); // 開著時頁面不捲動，免得跟按鈕錯位
  document.addEventListener('keydown', wpOnKey);
  wpUpdateOk();
  // 定位：貼在週範圍按鈕下方，左右不超出畫面；下方放不下就改放上方
  const pop = layer.querySelector('.wp-pop');
  const r = anchor.getBoundingClientRect();
  const W = pop.offsetWidth, H = pop.offsetHeight;
  pop.style.left = `${Math.max(16, Math.min(r.left, innerWidth - W - 16))}px`;
  pop.style.top = `${r.bottom + 6 + H > innerHeight - 16 ? Math.max(16, r.top - 6 - H) : r.bottom + 6}px`;
  wp.cols.d.el.focus({ preventScroll: true });
}

function wpFill(k) {
  const c = wp.cols[k], vals = wpValues(k);
  const idx = Math.max(0, vals.indexOf(wp[k]));
  c.list.innerHTML = vals.map((v, i) => `<div class="wp-it${i === idx ? ' is-sel' : ''}" data-i="${i}" role="option">${v}</div>`).join('');
  c.el.scrollTop = idx * WP_ITEM_H;
  c.target = idx;
}

function wpOnScroll(k) {
  const c = wp.cols[k], vals = wpValues(k);
  const idx = Math.max(0, Math.min(vals.length - 1, Math.round(c.el.scrollTop / WP_ITEM_H)));
  c.list.querySelectorAll('.wp-it').forEach((it, i) => it.classList.toggle('is-sel', i === idx));
  clearTimeout(c.timer);
  c.timer = setTimeout(() => {                          // 停止捲動後才落定數值
    if (!wp) return;
    c.target = idx;
    if (wp[k] === vals[idx]) return;
    wp[k] = vals[idx];
    if (k !== 'd') {                                    // 年、月變了 → 日數可能變（2 月、小月），超出就夾到月底並重建「日」
      const max = wpDaysIn(wp.y, wp.m);
      if (wp.d > max) wp.d = max;
      if (wp.cols.d.list.children.length !== max) wpFill('d');
    }
    wpUpdateOk();
  }, 120);
}

function wpStep(k, dir) {
  const c = wp.cols[k];
  const from = c.target ?? Math.round(c.el.scrollTop / WP_ITEM_H);
  wpScrollTo(k, from + dir);
}
function wpScrollTo(k, i) {
  const c = wp.cols[k];
  const idx = Math.max(0, Math.min(wpValues(k).length - 1, i));
  c.target = idx;
  c.el.scrollTo({ top: idx * WP_ITEM_H, behavior: 'smooth' });
}

function wpUpdateOk() {
  const { dates } = regWeekRange(wpWeekOffset(wp.y, wp.m, wp.d));
  wp.layer.querySelector('.wp-ok').textContent = `跳到 ${regRangeLabel(dates)}`;
}

function wpOnKey(e) { if (e.key === 'Escape') wpClose(true); }

function wpClose(refocus) {
  if (!wp) return;
  for (const c of Object.values(wp.cols)) clearTimeout(c.timer);
  wp.layer.remove();
  wp = null;
  document.removeEventListener('keydown', wpOnKey);
  if (refocus) $('reg-range')?.focus();
}

function wpConfirm() {
  if (!wp) return;
  // 以畫面上停在中間的那列為準（避免剛滑完、120ms 落定前就按確定）
  for (const k of ['y', 'm', 'd']) {
    const c = wp.cols[k], vals = wpValues(k);
    wp[k] = vals[Math.max(0, Math.min(vals.length - 1, Math.round(c.el.scrollTop / WP_ITEM_H)))];
    if (k !== 'd' && wp.d > wpDaysIn(wp.y, wp.m)) wp.d = wpDaysIn(wp.y, wp.m);
  }
  regWeekOffset = wpWeekOffset(wp.y, wp.m, wp.d);
  wpClose(false);
  renderRegister().then(() => $('reg-range')?.focus());
}

// ===== 登錄週曆：拖拉改時段（Pointer Events，桌機滑鼠＋手機觸控）=====
function regClearDropHover() {
  document.querySelectorAll('.reg-drop-hover').forEach(c => c.classList.remove('reg-drop-hover'));
}

function regDragRemoveListeners(el) {
  el.removeEventListener('pointermove', onRegPointerMove);
  el.removeEventListener('pointerup', onRegPointerUp);
  el.removeEventListener('pointercancel', onRegPointerCancel);
}

function regDragCleanup() {
  if (!regDrag) return;
  if (regDrag.ghost) regDrag.ghost.remove();
  if (regDrag.srcEl) {
    regDrag.srcEl.classList.remove('reg-bk-dragging');
    regDragRemoveListeners(regDrag.srcEl);
  }
  regClearDropHover();
  regDrag = null;
}

// 對單一預約塊綁定 pointerdown：tap → 開編輯彈窗；拖過閾值 → 改時段
function bindBookingDrag(el, booking) {
  el.addEventListener('pointerdown', (e) => {
    if (regDrag || regRescheduleInFlight) return; // 已在拖曳或改期飛行中 → 忽略
    if (!e.isPrimary) return;                      // 只認主要指標
    if (e.pointerType === 'mouse' && e.button !== 0) return; // 滑鼠只認左鍵
    regDrag = {
      id: booking.id, booking, srcEl: el,
      startX: e.clientX, startY: e.clientY, pointerId: e.pointerId,
      moved: false, ghost: null, dropSlot: null,
    };
    try { el.setPointerCapture(e.pointerId); } catch {}
    el.addEventListener('pointermove', onRegPointerMove);
    el.addEventListener('pointerup', onRegPointerUp);
    el.addEventListener('pointercancel', onRegPointerCancel);
  });
}

function onRegPointerMove(e) {
  if (!regDrag || e.pointerId !== regDrag.pointerId) return; // 只回應啟動拖曳的那一指
  const dx = e.clientX - regDrag.startX, dy = e.clientY - regDrag.startY;
  if (!regDrag.moved) {
    if (Math.hypot(dx, dy) < 8) return;        // 未過閾值 → 仍可能是 tap
    regDrag.moved = true;
    regDrag.srcEl.classList.add('reg-bk-dragging');
    const g = document.createElement('div');
    g.className = 'reg-drag-ghost';
    g.textContent = regDrag.srcEl.textContent;
    document.body.appendChild(g);
    regDrag.ghost = g;
  }
  e.preventDefault();
  regDrag.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 12}px)`;
  const under = document.elementFromPoint(e.clientX, e.clientY);
  const cell = (under && under.closest) ? under.closest('.reg-open[data-slot]') : null;
  regClearDropHover();
  if (cell) { cell.classList.add('reg-drop-hover'); regDrag.dropSlot = cell.dataset.slot; }
  else { regDrag.dropSlot = null; }
}

function onRegPointerUp(e) {
  if (!regDrag || e.pointerId !== regDrag.pointerId) return;
  const d = regDrag;
  try { d.srcEl.releasePointerCapture(e.pointerId); } catch {}
  if (!d.moved) {                              // 沒移動 = 點擊 → 開編輯彈窗
    regDragCleanup();
    openBookingEditModal(d.booking);
    return;
  }
  const slot = d.dropSlot;
  // 拖放後吞掉緊接的合成 click，避免落點空格的 click 綁定又開登錄彈窗
  regSuppressClick = true;
  setTimeout(() => { regSuppressClick = false; }, 0);
  regDragCleanup();
  if (slot) doDragReschedule(d.id, slot);     // 落在空格 → 改時段；否則無動作（自動還原）
}

function onRegPointerCancel(e) {
  if (!regDrag || e.pointerId !== regDrag.pointerId) return;
  try { regDrag.srcEl.releasePointerCapture(e.pointerId); } catch {}
  regDragCleanup();
}

async function doDragReschedule(bookingId, startAt) {
  regRescheduleInFlight = true;
  try {
    await api(`/api/coach/bookings/${bookingId}/reschedule`, { method: 'PATCH', body: { startAt } });
    toast('已改期', 'success');
  } catch (e) {
    const m = { slot_taken: '該時段已被預約', forbidden: '無權限改此預約', invalid_start_at: '時間格式錯', already_cancelled: '預約已取消', booking_not_found: '查無此預約' };
    toast(m[e.data?.error] || `改期失敗：${e.message}`, 'error');
  } finally {
    await renderRegister();                    // 成功＝移到新格；失敗＝視覺還原。重繪(含 refetch)完成後才解旗標
    regRescheduleInFlight = false;             // 避免重繪 refetch 視窗內對陳舊節點重入拖曳
  }
}

let bkeditBooking = null;
function bkeditClose() { $('bkedit-overlay').style.display = 'none'; bkeditBooking = null; }

function openBookingEditModal(booking) {
  bkeditBooking = booking;
  const ov = $('bkedit-overlay'); ov.style.display = 'grid';
  $('bkedit-close').onclick = bkeditClose;
  ov.onclick = (e) => { if (e.target === ov) bkeditClose(); };
  renderBkeditBody();
}

function bkSlotLabel(iso) { return String(iso).slice(0, 16).replace('T', ' ').replace(/-/g, '/'); }

// 方案來源標示：列出是哪一個方案（客人可能有多個）。格式 方案登錄 · 一對一 剩3/10 · 建立2026/01/12 ·「備註」
function pkgSourceLabel(b) {
  if (!b.pkg_session_type) return '方案登錄';
  const t = PKG_TYPE[b.pkg_session_type] || b.pkg_session_type;
  const created = b.pkg_created_at ? ` · 建立${String(b.pkg_created_at).slice(0, 10).replace(/-/g, '/')}` : '';
  const note = b.pkg_note ? ` ·「${escapeHtml(b.pkg_note)}」` : '';
  return `方案登錄 · ${escapeHtml(t)} 剩${escapeHtml(String(b.pkg_remaining))}/${escapeHtml(String(b.pkg_total))}${created}${note}`;
}

function renderBkeditBody() {
  const b = bkeditBooking;
  const tag = b.session_type === '1on2' ? '1對2' : '1對1';
  const source = b.pkg_source === 'online' ? (b.discount_code ? `線上預約 · 折扣碼 ${escapeHtml(b.discount_code)}` : '線上預約') : b.package_id ? pkgSourceLabel(b) : (b.discount_code ? `折扣碼 ${escapeHtml(b.discount_code)}` : '一般預約');
  const paid = b.paid_at ? '已核對' : '待核對';
  const body = $('bkedit-body');
  body.innerHTML = `
    <div class="bke-detail">
      <div><b>客人：</b>${escapeHtml(b.member_name)}${b.member_phone ? `　${escapeHtml(b.member_phone)}` : ''}</div>
      ${b.session_type === '1on2' ? `<div><b>同行：</b>${b.companion_name ? escapeHtml(b.companion_name) + (b.companion_phone ? '　' + escapeHtml(b.companion_phone) : '') : '<span class="regm-sub">（無）</span>'}</div>` : ''}
      <div><b>教練：</b>${escapeHtml(b.coach_name || '')}</div>
      <div><b>時段：</b>${bkSlotLabel(b.start_at)}（${tag}）</div>
      <div><b>付款：</b>${paid}　<b>來源：</b>${source}</div>
    </div>
    ${bookingMenuHtml({ sessionType: b.session_type, hasCompanion: !!b.member2_id, recurring: !!b.recurring_group_id })}`;
  $('bke-cancel-btn').onclick = doBkCancel;
  $('bke-resched-btn').onclick = (e) => toggleBkPanel(e.currentTarget, () => renderBkResched());
  $('bke-reassign-btn').onclick = (e) => toggleBkPanel(e.currentTarget, renderBkReassign);
  const cg = $('bke-cancel-group-btn'); if (cg) cg.onclick = doBkCancelGroup;
  const mb = $('bke-mate-btn'); if (mb) mb.onclick = (e) => toggleBkPanel(e.currentTarget, renderBkMate);
  const mc = $('bke-mate-clear-btn'); if (mc) mc.onclick = async () => {
    try { await api(`/api/coach/bookings/${b.id}/companion`, { method: 'PATCH', body: { companionId: null } }); toast('已移除同行客人', 'success'); bkeditClose(); renderRegister(); }
    catch (e) { toast(`失敗：${e.message}`, 'error'); }
  };
}

// 點一行 → 內容在那一行下面展開，再點一次收合；同時只開一個。
function toggleBkPanel(btn, render) {
  const panel = $('bke-panel'), wasOpen = btn.getAttribute('aria-expanded') === 'true';
  document.querySelectorAll('#bkedit-body .bke-item[aria-expanded]').forEach((x) => x.setAttribute('aria-expanded', 'false'));
  panel.innerHTML = ''; panel.hidden = wasOpen;
  if (wasOpen) return;
  btn.setAttribute('aria-expanded', 'true');
  btn.after(panel);
  render();
  panel.scrollIntoView({ block: 'nearest' });
}

async function doBkCancel() {
  const b = bkeditBooking;
  if (!confirm(`確定取消「${b.member_name}」${bkSlotLabel(b.start_at)} 的預約？${b.package_id ? (b.pkg_source === 'online' ? (b.paid_at ? '（已付款，會保留 1 堂可改約）' : '') : '（將回補 1 堂方案）') : ''}`)) return;
  try {
    // 管理者取消他教練的預約：帶該預約 coach_id 走 adminOnBehalf；本人取消自己不需。
    const qs = isAdmin ? `?coachId=${b.coach_id}` : '';
    await api(`/api/bookings/${b.id}${qs}`, { method: 'DELETE', body: { reason: '後台取消' } });
    toast('已取消預約', 'success'); bkeditClose(); renderRegister();
  } catch (e) { toast(`取消失敗：${e.data?.error || e.message}`, 'error'); }
}

// 取消全部預約：取消這筆所屬循環群組（同教練、同客人、含過去）的全部預約；轉給別人的那堂不動。
async function doBkCancelGroup() {
  const b = bkeditBooking;
  if (!confirm(`確定取消「${b.member_name}」這筆所屬循環的全部預約？${b.pkg_source === 'online' ? '這位客人在此循環（含已過去）的所有未取消預約將一併取消；已付款的會各保留 1 堂可改約。' : '這位客人在此循環（含已過去）的所有未取消預約將一併取消，並回補方案堂數。'}`)) return;
  try {
    const r = await api(`/api/coach/bookings/${b.id}/cancel-group`, { method: 'POST', body: { reason: '後台取消（全部）' } });
    toast(`已取消全部預約（${r.cancelled?.length || 0} 筆）`, 'success'); bkeditClose(); renderRegister();
  } catch (e) {
    const m = { forbidden: '無權限取消此預約', booking_not_found: '查無此預約', already_cancelled: '此循環已無可取消預約' };
    toast(m[e.data?.error] || `取消失敗：${e.data?.error || e.message}`, 'error');
  }
}

// startAt：從「連續預約改期」的清單返回時帶回剛才選的日期時間；沒帶＝這筆預約現在的時間
function renderBkResched(startAt = bkeditBooking.start_at) {
  const b = bkeditBooking;
  const day = String(startAt).slice(0, 10);
  const hours = []; for (let h = 6; h <= 22; h++) hours.push(String(h).padStart(2, '0'));
  $('bke-panel').innerHTML = `
    <div class="bke-sub">改到</div>
    <div class="bke-grid">
      <input id="bke-date" type="date" class="form-input bke-field" aria-label="改到哪一天" value="${day}" />
      <select id="bke-hour" class="form-select bke-field" aria-label="改到幾點">${hours.map(h => `<option value="${h}" ${String(startAt).slice(11,13)===h?'selected':''}>${h}:00</option>`).join('')}</select>
      <button type="button" id="bke-resched-go" class="bke-btn bke-btn-pri${b.recurring_group_id ? '' : ' bke-wide'}">確認改期</button>
      ${b.recurring_group_id ? '<button type="button" id="bke-resched-series" class="bke-btn bke-btn-sec">連續預約改期</button>' : ''}
    </div>`;
  const picked = () => `${$('bke-date').value}T${$('bke-hour').value}:00:00`;
  const sb = $('bke-resched-series'); if (sb) sb.onclick = () => openSeriesConfirm(picked(), sb);
  $('bke-resched-go').onclick = async () => {
    const startAt = picked();
    try {
      await api(`/api/coach/bookings/${b.id}/reschedule`, { method: 'PATCH', body: { startAt } });
      toast('已改期', 'success'); bkeditClose(); renderRegister();
    } catch (e) { const m = { slot_taken: '該時段已被預約', forbidden: '無權限', invalid_start_at: '時間格式錯' }; toast(m[e.data?.error] || `改期失敗：${e.message}`, 'error'); }
  };
}

const SERIES_ERR = { forbidden: '無權限', invalid_start_at: '時間格式錯', already_cancelled: '預約已取消', booking_not_found: '查無此預約', not_recurring: '這筆不是連續預約', nothing_to_move: '沒有可以改期的堂次', series_changed: '這串預約剛剛有變動，請返回重看一次清單' };

// 連續預約改期：先列出每一堂會改到哪、哪幾堂撞期留下，按「確定全部改期」才真的改。
async function openSeriesConfirm(startAt, btn) {
  const b = bkeditBooking;
  btn.disabled = true;
  let plan;
  try { plan = await api(`/api/coach/bookings/${b.id}/reschedule-series/preview`, { method: 'POST', body: { startAt } }); }
  catch (e) { btn.disabled = false; toast(SERIES_ERR[e.data?.error] || `讀取失敗：${e.message}`, 'error'); return; }
  if (bkeditBooking !== b || !btn.isConnected) return; // 等的時候視窗關了或切到別的面板 → 不畫
  $('bke-panel').innerHTML = seriesConfirmHtml(plan);
  $('bke-series-title').focus();
  $('bke-panel').scrollIntoView({ block: 'nearest' }); // 清單長，手機上要讓「確定全部改期」看得到
  const back = $('bke-series-back'), go = $('bke-series-go');
  back.onclick = () => renderBkResched(startAt);
  if (!go) return;
  go.disabled = true; // 連點兩下時第二下可能落在這顆 → 剛出現的半秒內按不下去
  setTimeout(() => { go.disabled = false; }, 500);
  go.onclick = async () => {
    go.disabled = back.disabled = true;
    try {
      const r = await api(`/api/coach/bookings/${b.id}/reschedule-series`, { method: 'PATCH', body: { startAt, basis: plan.basis } });
      toast(seriesDoneText(r), 'success'); if (bkeditBooking === b) bkeditClose(); renderRegister();
    } catch (e) {
      go.disabled = back.disabled = false;
      toast(SERIES_ERR[e.data?.error] || `改期失敗：${e.message}`, 'error');
    }
  };
}

function renderBkReassign() {
  const b = bkeditBooking;
  let picked = null; // {id,name,phone}
  $('bke-panel').innerHTML = `
    <div class="bke-sub">改指定客人/方案</div>
    <input id="bke-search" class="form-input bke-field" placeholder="搜尋客人姓名或電話…" autocomplete="off" />
    <div id="bke-results" class="regm-results"></div>
    <div id="bke-pkg" class="bke-stack"></div>`;
  const search = $('bke-search'); let t = null;
  search.addEventListener('input', () => {
    clearTimeout(t); const q = search.value.trim();
    if (!q) { $('bke-results').innerHTML = ''; return; }
    t = setTimeout(async () => {
      try {
        const list = await api(`/api/coach/customers/search?q=${encodeURIComponent(q)}`);
        if (!search.isConnected) return; // 等的時候這一行已收合或切到別行
        $('bke-results').innerHTML = list.length ? list.map(u => `<div class="regm-result" data-id="${u.id}">${escapeHtml(u.name)} <span class="regm-sub">${escapeHtml(u.phone || '')}</span></div>`).join('') : '<div class="regm-sub" style="padding:6px;">查無客人</div>';
        $('bke-results').querySelectorAll('.regm-result').forEach(r => r.addEventListener('click', async () => {
          picked = list.find(u => u.id === Number(r.dataset.id));
          $('bke-results').innerHTML = ''; search.value = picked.name;
          const all = await api(`/api/coach/packages?memberId=${picked.id}`);
          if (!search.isConnected) return;
          const valid = sortPkgsOldFirst(all.filter(p => p.is_valid));
          if (!valid.length) { $('bke-pkg').innerHTML = '<div class="regm-sub" style="color:var(--warn-fg);">此客人沒有可用方案，請先於會員管理或登錄彈窗開方案。</div>'; return; }
          const PT = { '1on1': '一對一', '1on2': '一對二' };
          $('bke-pkg').innerHTML = `<select id="bke-pkgsel" class="form-select bke-field" aria-label="選方案">${valid.map(p => `<option value="${p.id}"${pkgLocked(p) ? ' disabled' : ''}>${PT[p.session_type] || escapeHtml(p.session_type)}・剩 ${escapeHtml(String(p.remaining_sessions))}/${escapeHtml(String(p.total_sessions))}${pkgLocked(p) ? '・' + PKG_LOCKED_NOTE : ''}${p.source === 'online' ? '・線上單堂' : ''}</option>`).join('')}</select><button type="button" id="bke-reassign-go" class="bke-btn bke-btn-pri">確認改指定</button>`;
          $('bke-reassign-go').onclick = async () => {
            try {
              await api(`/api/coach/bookings/${b.id}/reassign`, { method: 'PATCH', body: { memberId: picked.id, packageId: Number($('bke-pkgsel').value) } });
              toast('已改指定客人/方案', 'success'); bkeditClose(); renderRegister();
            } catch (e) { const m = { package_invalid: '方案已失效/用罄', older_package_first: '同類型較早買的方案還有堂數，請先用完舊方案', package_member_mismatch: '方案不屬此客人', package_depleted: '方案堂數不足', paid_online_single: '這堂線上預約已付款，不能直接改客人或方案。要改請先取消（會保留 1 堂），或由管理者退款。', forbidden: '無權限' }; toast(m[e.data?.error] || `失敗：${e.message}`, 'error'); }
          };
        }));
      } catch (e) { if (search.isConnected) $('bke-results').innerHTML = `<div class="regm-sub" style="color:#dc2626;padding:6px;">${escapeHtml(e.message)}</div>`; }
    }, 250);
  });
}

function renderBkMate() {
  const b = bkeditBooking;
  $('bke-panel').innerHTML = `
    <div class="bke-sub">設定同行客人</div>
    <input id="bke-mate-search" class="form-input bke-field" placeholder="搜尋客人姓名或電話…" autocomplete="off" />
    <div id="bke-mate-results" class="regm-results"></div>`;
  const search = $('bke-mate-search'); let t = null;
  search.addEventListener('input', () => {
    clearTimeout(t); const q = search.value.trim();
    if (!q) { $('bke-mate-results').innerHTML = ''; return; }
    t = setTimeout(async () => {
      try {
        const list = await api(`/api/coach/customers/search?q=${encodeURIComponent(q)}`);
        if (!search.isConnected) return; // 等的時候這一行已收合或切到別行
        $('bke-mate-results').innerHTML = list.length ? list.map(u => `<div class="regm-result" data-id="${u.id}">${escapeHtml(u.name)} <span class="regm-sub">${escapeHtml(u.phone || '')}</span></div>`).join('') : '<div class="regm-sub" style="padding:6px;">查無客人</div>';
        $('bke-mate-results').querySelectorAll('.regm-result').forEach(r => r.addEventListener('click', async () => {
          const picked = list.find(u => u.id === Number(r.dataset.id));
          try {
            await api(`/api/coach/bookings/${b.id}/companion`, { method: 'PATCH', body: { companionId: picked.id } });
            toast('已設定同行客人', 'success'); bkeditClose(); renderRegister();
          } catch (e) {
            const m = { companion_same_person: '同行客人不可與主客人相同', companion_not_allowed: '只有 1對2 可設定同行', companion_not_found: '找不到此客人', forbidden: '無權限' };
            toast(m[e.data?.error] || `失敗：${e.message}`, 'error');
          }
        }));
      } catch (e) { if (search.isConnected) $('bke-mate-results').innerHTML = `<div class="regm-sub" style="color:#dc2626;padding:6px;">${escapeHtml(e.message)}</div>`; }
    }, 250);
  });
}

let regmSlot = null;       // 'YYYY-MM-DDTHH:00:00'
let regmCustomer = null;   // {id,name,phone}
let regmPackages = [];     // 該客人有效方案
let regmPackageId = null;  // 選中方案
let regmCompanion = null; // {id,name,phone}｜同行客人（1對2 方案才有）
let regmPlans = [];        // 啟用中的套裝（空＝新增方案維持舊表單）
let regmPicker = null;     // 目前畫面上的選法（有啟用中的套裝時才有）

/** 取啟用中的套裝；失敗一律當成空的（不擋開方案、不跳錯誤）。 */
async function fetchRegmPlans() {
  try { const r = await api('/api/coach/package-plans'); return Array.isArray(r?.plans) ? r.plans : []; }
  catch { return []; }
}

const PKG_TYPE = { '1on1': '一對一', '1on2': '一對二' };
function regmClose() { $('regm-overlay').style.display = 'none'; regmCustomer = null; regmPackages = []; regmPackageId = null; regmCompanion = null; }

function openRegisterModal(startAtISO) {
  regmSlot = startAtISO; regmCustomer = null; regmPackages = []; regmPackageId = null; regmCompanion = null;
  const ov = $('regm-overlay'); ov.style.display = 'grid';
  $('regm-close').onclick = regmClose;
  ov.onclick = (e) => { if (e.target === ov) regmClose(); };
  renderRegmBody();
}

function regmSlotLabel(iso) { return iso.slice(0, 16).replace('T', ' ').replace(/-/g, '/'); }

function renderRegmBody() {
  const body = $('regm-body');
  body.innerHTML = `
    <p class="regm-slot">時段：<strong>${escapeHtml(regmSlotLabel(regmSlot))}</strong>（60 分鐘）</p>
    <label class="regm-label">搜尋客人（姓名或電話）</label>
    <input id="regm-search" class="form-input regm-input" placeholder="輸入姓名或電話…" autocomplete="off" />
    <div id="regm-results" class="regm-results"></div>
    <div id="regm-picked"></div>`;
  const search = $('regm-search');
  let t = null;
  search.addEventListener('input', () => {
    clearTimeout(t);
    const q = search.value.trim();
    if (!q) { $('regm-results').innerHTML = ''; return; }
    t = setTimeout(async () => {
      try {
        const list = await api(`/api/coach/customers/search?q=${encodeURIComponent(q)}`);
        if (!list.length) { renderRegmNewCustomer(q); return; }
        $('regm-results').innerHTML = list.map(u => `<div class="regm-result" data-id="${u.id}" data-name="${escapeHtml(u.name)}" data-phone="${escapeHtml(u.phone || '')}">${escapeHtml(u.name)} <span class="regm-sub">${escapeHtml(u.phone || '')}</span></div>`).join('');
        $('regm-results').querySelectorAll('.regm-result').forEach(r => r.addEventListener('click', () => {
          regmCustomer = list.find(u => u.id === Number(r.dataset.id));
          regmCompanion = null; // 換主客人 → 同行需重選
          $('regm-results').innerHTML = ''; search.value = regmCustomer.name;
          loadRegmPackages();
        }));
      } catch (e) { $('regm-results').innerHTML = `<div class="regm-sub" style="color:#dc2626;padding:6px;">${escapeHtml(e.message)}</div>`; }
    }, 250);
  });
}

// 舊方案先用：同一位客人同類型裡，較早買的方案還有堂數時，較晚買的不能選（use_first_id 由後端算，後端也會擋）。
// 可選的排前面、要等的排後面，各自由舊到新。
const pkgLocked = (p) => !!p.use_first_id;
const sortPkgsOldFirst = (list) => list.slice().sort((a, b) => (pkgLocked(a) - pkgLocked(b)) || (a.id - b.id));
const PKG_LOCKED_NOTE = '先用完較早買的方案';

/** createdPkg：剛在彈窗裡開的新方案（有的話）。 */
async function loadRegmPackages(createdPkg = null) {
  const picked = $('regm-picked');
  picked.innerHTML = '<p class="regm-sub">載入方案中…</p>';
  const plansReq = fetchRegmPlans();   // 與方案同時請求（失敗已在內部當成空陣列）
  let all = [];
  try { all = await api(`/api/coach/packages?memberId=${regmCustomer.id}`); }
  catch (e) { picked.innerHTML = `<p class="regm-sub" style="color:#dc2626;">${escapeHtml(e.message)}</p>`; return; }
  regmPlans = await plansReq;
  regmPackages = sortPkgsOldFirst(all.filter(p => p.is_valid));
  const usable = regmPackages.filter(p => !pkgLocked(p));
  // 預設＝最早買、還有堂數的那筆；剛開了新方案 → 選「該類型」要先用的那筆（同類型舊方案還有堂數時就是舊的）
  const pick = (createdPkg && usable.find(p => p.session_type === createdPkg.session_type)) || usable[0] || null;
  regmPackageId = pick ? pick.id : null;
  if (createdPkg && pick && pick.id !== createdPkg.id) toast('方案已建立。同類型較早買的方案還有堂數，請先用完舊方案', 'info');
  renderRegmPicked();
}

/** 1對2 方案：同行客人（選填）搜尋／挑選／新增；非 1對2 隱藏並清空。 */
function renderRegmMate(pkg) {
  const box = document.getElementById('regm-mate'); if (!box) return;
  if (!pkg || pkg.session_type !== '1on2') { box.innerHTML = ''; regmCompanion = null; return; }
  if (regmCompanion) {
    box.innerHTML = `<label class="regm-label">同行客人（選填）</label>
      <div class="regm-mate-set"><span>已選：<strong>${escapeHtml(regmCompanion.name)}</strong> ${escapeHtml(regmCompanion.phone || '')}</span><button type="button" id="regm-mate-clear" class="bke-btn">移除</button></div>`;
    $('regm-mate-clear').onclick = () => { regmCompanion = null; renderRegmMate(pkg); };
    return;
  }
  box.innerHTML = `<label class="regm-label">同行客人（選填，1對2）</label>
    <input id="regm-mate-search" class="form-input regm-input" placeholder="搜尋同行客人姓名或電話…留白可" autocomplete="off" />
    <div id="regm-mate-results" class="regm-results"></div>`;
  const search = $('regm-mate-search'); let t = null;
  search.addEventListener('input', () => {
    clearTimeout(t); const q = search.value.trim();
    if (!q) { $('regm-mate-results').innerHTML = ''; return; }
    t = setTimeout(async () => {
      try {
        const list = (await api(`/api/coach/customers/search?q=${encodeURIComponent(q)}`)).filter(u => !regmCustomer || u.id !== regmCustomer.id);
        if (!list.length) {
          const isDigits = /^\d+$/.test(q);
          $('regm-mate-results').innerHTML = `<div class="regm-newc"><div class="regm-sub">查無此客人，可直接新增：</div>
            <input id="regm-mate-newname" class="form-input" placeholder="姓名" value="${escapeHtml(isDigits ? '' : q)}" autocomplete="off" />
            <input id="regm-mate-newphone" class="form-input" placeholder="電話（選填）" value="${escapeHtml(isDigits ? q : '')}" inputmode="numeric" autocomplete="off" />
            <button id="regm-mate-create" type="button" class="bke-btn bke-btn-pri">新增同行客人</button></div>`;
          $('regm-mate-create').onclick = async () => {
            const name = $('regm-mate-newname').value.trim(); const phone = $('regm-mate-newphone').value.trim();
            if (!name) { toast('請填姓名', 'error'); return; }
            try { regmCompanion = await api('/api/coach/customers', { method: 'POST', body: phone ? { name, phone } : { name } }); renderRegmMate(pkg); }
            catch (e) { const m = { missing_name: '請填姓名', invalid_phone: '電話格式須 8–15 碼數字', phone_unavailable: '此電話為員工帳號，不可用於客人' }; toast(m[e.data?.error] || `新增失敗：${e.message}`, 'error'); }
          };
          return;
        }
        $('regm-mate-results').innerHTML = list.map(u => `<div class="regm-result" data-id="${u.id}">${escapeHtml(u.name)} <span class="regm-sub">${escapeHtml(u.phone || '')}</span></div>`).join('');
        $('regm-mate-results').querySelectorAll('.regm-result').forEach(r => r.addEventListener('click', () => { regmCompanion = list.find(u => u.id === Number(r.dataset.id)); renderRegmMate(pkg); }));
      } catch (e) { $('regm-mate-results').innerHTML = `<div class="regm-sub" style="color:#dc2626;padding:6px;">${escapeHtml(e.message)}</div>`; }
    }, 250);
  });
}

function renderRegmNewCustomer(query) {
  const isDigits = /^\d+$/.test(query);
  const nameVal = isDigits ? '' : query;
  const phoneVal = isDigits ? query : '';
  $('regm-results').innerHTML = `
    <div class="regm-newc">
      <div class="regm-sub">查無此客人，可直接新增：</div>
      <input id="regm-newc-name" class="form-input" placeholder="姓名" value="${escapeHtml(nameVal)}" autocomplete="off" />
      <input id="regm-newc-phone" class="form-input" placeholder="電話（選填，可之後再補）" value="${escapeHtml(phoneVal)}" inputmode="numeric" autocomplete="off" />
      <button id="regm-newc-create" type="button" class="bke-btn bke-btn-pri">新增客人</button>
    </div>`;
  $('regm-newc-create').onclick = async () => {
    const name = $('regm-newc-name').value.trim();
    const phone = $('regm-newc-phone').value.trim();
    if (!name) { toast('請填姓名', 'error'); return; }
    try {
      const u = await api('/api/coach/customers', { method: 'POST', body: phone ? { name, phone } : { name } });
      regmCustomer = u;
      regmCompanion = null; // 換主客人 → 同行需重選
      $('regm-results').innerHTML = '';
      $('regm-search').value = u.name;
      loadRegmPackages();
    } catch (e) {
      const m = { missing_name: '請填姓名', invalid_phone: '電話格式須 8–15 碼數字', phone_unavailable: '此電話為員工帳號，不可用於客人' };
      toast(m[e.data?.error] || `新增失敗：${e.message}`, 'error');
    }
  };
}

/** 開方案表單（無方案直出 &「＋ 新增方案」展開共用）。onCreated(pkg) 於建立成功後呼叫。 */
function regmNewPkgFormHtml() {
  if (regmPlans.length) return `
      <div class="regm-newpkg">
        <div id="regm-np-picker" class="regm-np-picker"></div>
        <input id="regm-np-expiry" class="form-input" type="date" aria-label="到期日（可空）" />
        <select id="regm-np-discount" class="form-select" aria-label="折扣碼"></select>
        <button id="regm-np-create" type="button" class="bke-btn bke-btn-pri">建立方案</button>
      </div>`;
  return `
      <div class="regm-newpkg">
        <select id="regm-np-type" class="form-select"><option value="1on1">一對一</option><option value="1on2">一對二</option></select>
        <input id="regm-np-total" class="form-input" type="number" min="1" placeholder="堂數" />
        <input id="regm-np-unit" class="form-input" type="number" min="0" placeholder="每堂單價（可空）" />
        <input id="regm-np-expiry" class="form-input" type="date" aria-label="到期日（可空）" />
        <select id="regm-np-discount" class="form-select bke-wide" aria-label="折扣碼"></select>
        <div id="regm-np-calc" class="regm-sub" style="grid-column:1/-1;"></div>
        <button id="regm-np-create" type="button" class="bke-btn bke-btn-pri">建立方案</button>
      </div>`;
}
function bindRegmNewPkgForm(onCreated) {
  regmPicker = null;
  if (regmPlans.length) { bindRegmPlanForm(onCreated); return; }
  getDiscountCodes().then(codes => { const el = document.getElementById('regm-np-discount'); if (el) el.innerHTML = discountOptionsHtml(codes); });
  const calc = () => {
    const t = Number($('regm-np-total').value);
    const u = $('regm-np-unit').value;
    const el = $('regm-np-calc');
    if (!el) return;
    if (u === '' || !Number.isInteger(t) || t <= 0) { el.textContent = u === '' ? '未填單價 → 建立為「無單價」方案' : ''; return; }
    const total = Number(u) * t;
    const disc = document.getElementById('regm-np-discount')?.value;
    el.textContent = `${t} 堂 × NT$${Number(u).toLocaleString('zh-TW')} ＝ 總額 NT$${total.toLocaleString('zh-TW')}${disc ? '（套用折扣碼後以折後總額入帳）' : ''}`;
  };
  ['regm-np-total', 'regm-np-unit'].forEach(id => { $(id).oninput = calc; });
  const dsel = document.getElementById('regm-np-discount'); if (dsel) dsel.onchange = calc;
  calc();
  $('regm-np-create').onclick = async () => {
    const total = Number($('regm-np-total').value);
    if (!Number.isInteger(total) || total <= 0) { toast('請填正確堂數', 'error'); return; }
    const unit = $('regm-np-unit').value;
    if (unit !== '' && (!Number.isInteger(Number(unit)) || Number(unit) < 0)) { toast('單價需為 0 以上整數', 'error'); return; }
    const btn = $('regm-np-create');
    btn.disabled = true;
    try {
      const pkg = await api('/api/coach/packages', { method: 'POST', body: { memberId: regmCustomer.id, sessionType: $('regm-np-type').value, totalSessions: total, amount: unit === '' ? null : Number(unit) * total, expiresAt: $('regm-np-expiry').value || null, discountCode: document.getElementById('regm-np-discount')?.value || null } });
      toast('方案已建立', 'success');
      onCreated(pkg);
    } catch (e) { toast(`建立失敗：${e.message}`, 'error'); }
    finally { btn.disabled = false; }
  };
}

/** 有啟用中的套裝時的開方案表單：選法（下拉選單）＋到期日＋折扣碼＋建立。 */
function bindRegmPlanForm(onCreated) {
  const dsel = $('regm-np-discount');
  getDiscountCodes().then(codes => { const el = document.getElementById('regm-np-discount'); if (el) el.innerHTML = discountOptionsHtml(codes); });
  const picker = mountPlanPicker($('regm-np-picker'), {
    plans: regmPlans, hasDiscount: () => !!dsel.value, onChange: () => {},
  });
  regmPicker = picker;
  dsel.onchange = () => picker.refresh();
  $('regm-np-create').onclick = async () => {
    const sel = picker.selection();
    if (!sel.ok) { toast(sel.message, 'error'); return; }
    const btn = $('regm-np-create');
    btn.disabled = true;
    try {
      const pkg = await api('/api/coach/packages', { method: 'POST', body: { memberId: regmCustomer.id, ...packageFields(sel), expiresAt: $('regm-np-expiry').value || null, discountCode: dsel.value || null } });
      toast('方案已建立', 'success');
      onCreated(pkg);
    } catch (e) {
      if (e.data?.error === 'plan_price_changed' || e.data?.error === 'plan_not_available') {
        toast('套裝剛更新過，請重新選擇', 'error');
        const fresh = await fetchRegmPlans();
        regmPlans = fresh;
        if (fresh.length) picker.setPlans(fresh);
        else {   // 沒有啟用中的套裝了 → 整個重畫成舊表單（保留「＋ 新增方案」展開狀態）
          const boxOpen = document.getElementById('regm-np-box') && !$('regm-np-box').classList.contains('hidden');
          renderRegmPicked();
          if (boxOpen) openRegmNewPkg(true);
          return;
        }
      } else toast(`建立失敗：${e.message}`, 'error');
    } finally { const b = document.getElementById('regm-np-create'); if (b) b.disabled = false; }
  };
}

/** 展開／收合「新增方案」那一行。 */
function openRegmNewPkg(open) {
  $('regm-np-box').classList.toggle('hidden', !open);
  $('regm-np-toggle').setAttribute('aria-expanded', String(open));
}

function renderRegmPicked() {
  const picked = $('regm-picked');
  if (!regmPackages.length) {
    picked.innerHTML = `
      <div class="regm-nopkg">此客人沒有可用方案，請先開一個：</div>` + regmNewPkgFormHtml();
    bindRegmNewPkgForm((pkg) => loadRegmPackages(pkg));
    return;
  }
  const opts = regmPackages.map(p => {
    const unit = p.amount != null
      ? `單價 NT$${Math.round(p.amount / p.total_sessions).toLocaleString('zh-TW')}`
      : '無單價';
    return `<option value="${p.id}"${pkgLocked(p) ? ' disabled' : ''}>${PKG_TYPE[p.session_type] || escapeHtml(p.session_type)}・剩 ${escapeHtml(String(p.remaining_sessions))}/${escapeHtml(String(p.total_sessions))}・${unit}${p.expires_at ? '・到期 ' + escapeHtml(p.expires_at) : ''}${pkgLocked(p) ? '・' + PKG_LOCKED_NOTE : ''}${p.source === 'online' ? '・線上單堂' : ''}</option>`;
  }).join('');
  picked.innerHTML = `
    <label class="regm-label" for="regm-pkg">選擇方案</label>
    <select id="regm-pkg" class="form-select">${opts}</select>
    ${regmPackages.some(pkgLocked) ? '<div class="regm-sub">同類型的方案從最早買的開始用，用完才能選下一筆。</div>' : ''}
    <div class="bke-menu regm-menu">
    <button type="button" id="regm-np-toggle" class="bke-item" aria-expanded="false" aria-controls="regm-np-box">新增方案<i class="bke-chev" aria-hidden="true"></i></button>
    <div id="regm-np-box" class="bke-panel hidden">${regmNewPkgFormHtml()}</div>
    <label class="regm-check"><input id="regm-rec-on" type="checkbox" /> 開啟循環</label>
    <div id="regm-rec" class="bke-panel regm-rec hidden">
      <div class="regm-rec-row">
        <select id="regm-freq" class="form-select regm-rec-all" aria-label="多久一次">
          <option value="daily">每天</option><option value="weekly" selected>每週</option>
          <option value="monthly">每月</option><option value="yearly">每年</option><option value="custom">自訂</option>
        </select>
      </div>
      <div id="regm-custom" class="regm-rec-row hidden">
        <span>每</span><input id="regm-interval" class="form-input" aria-label="間隔" type="number" min="1" value="1" />
        <select id="regm-unit" class="form-select" aria-label="間隔單位"><option value="weekly">週</option><option value="daily">天</option><option value="monthly">月</option><option value="yearly">年</option></select>
      </div>
      <div id="regm-weekdays" class="regm-weekdays hidden"></div>
      <div class="regm-rec-row">
        <label class="regm-radio"><input type="radio" name="regm-end" value="count" checked /> 共</label>
        <input id="regm-count" class="form-input" aria-label="共幾次" type="number" min="1" max="52" value="10" /><span>次</span>
        <label class="regm-radio"><input type="radio" name="regm-end" value="date" /> 到</label>
        <input id="regm-enddate" class="form-input regm-rec-rest" aria-label="到哪一天" type="date" disabled />
      </div>
    </div>
    </div>
    <div id="regm-preview" class="regm-preview"></div>
    <div class="bke-grid">
      <button type="button" id="regm-preview-btn" class="bke-btn">預覽</button>
      <button type="button" id="regm-submit" class="bke-btn bke-btn-pri">確認登錄</button>
    </div>`;
  const sel = $('regm-pkg');
  if (regmPackageId && regmPackages.some(p => p.id === regmPackageId)) sel.value = String(regmPackageId);
  sel.onchange = () => { regmPackageId = Number(sel.value); renderRegmMate(regmPackages.find(p => p.id === regmPackageId)); };
  regmPackageId = Number(sel.value);
  $('regm-np-toggle').onclick = () => openRegmNewPkg($('regm-np-box').classList.contains('hidden'));
  bindRegmNewPkgForm((pkg) => loadRegmPackages(pkg));
  // 週幾勾選（預設循環起始日的星期）
  const wdWrap = $('regm-weekdays');
  wdWrap.innerHTML = ['一','二','三','四','五','六','日'].map((lab, i) => {
    const val = i === 6 ? 0 : i + 1; // 一=1…六=6, 日=0
    return `<label class="regm-wd"><input type="checkbox" value="${val}" /> ${lab}</label>`;
  }).join('');
  const toggleRec = () => $('regm-rec').classList.toggle('hidden', !$('regm-rec-on').checked);
  $('regm-rec-on').onchange = toggleRec;
  $('regm-freq').onchange = () => {
    const custom = $('regm-freq').value === 'custom';
    $('regm-custom').classList.toggle('hidden', !custom);
    $('regm-weekdays').classList.toggle('hidden', !(custom && $('regm-unit').value === 'weekly'));
  };
  $('regm-unit').onchange = () => $('regm-weekdays').classList.toggle('hidden', !($('regm-freq').value === 'custom' && $('regm-unit').value === 'weekly'));
  document.querySelectorAll('input[name="regm-end"]').forEach(r => r.onchange = () => {
    const isDate = document.querySelector('input[name="regm-end"]:checked').value === 'date';
    $('regm-enddate').disabled = !isDate; $('regm-count').disabled = isDate;
  });
  $('regm-preview-btn').onclick = doRegmPreview;
  $('regm-submit').onclick = doRegmSubmit;
  const pkg = regmPackages.find(p => p.id === regmPackageId);
  const mateBox = document.createElement('div');
  mateBox.id = 'regm-mate';
  mateBox.style.marginTop = '8px';
  picked.insertBefore(mateBox, $('regm-preview'));
  renderRegmMate(pkg);
}

function buildRecurrence() {
  if (!$('regm-rec-on') || !$('regm-rec-on').checked) return null;
  const freqSel = $('regm-freq').value;
  let frequency, interval = 1, byWeekday = null;
  if (freqSel === 'custom') {
    frequency = $('regm-unit').value; interval = Number($('regm-interval').value) || 1;
    if (frequency === 'weekly') {
      byWeekday = [...$('regm-weekdays').querySelectorAll('input:checked')].map(i => Number(i.value));
      if (!byWeekday.length) byWeekday = null;
    }
  } else { frequency = freqSel; }
  const endType = document.querySelector('input[name="regm-end"]:checked').value;
  const end = endType === 'date' ? { type: 'date', date: $('regm-enddate').value } : { type: 'count', count: Number($('regm-count').value) || 1 };
  return { frequency, interval, byWeekday, end };
}

async function doRegmPreview() {
  const box = $('regm-preview'); box.innerHTML = '預覽中…';
  try {
    const r = await api('/api/coach/register/preview', { method: 'POST', body: regTargetBody({ memberId: regmCustomer.id, packageId: regmPackageId, startAt: regmSlot, recurrence: buildRecurrence() }) });
    const label = { ok: '✓ 建立', conflict: '✕ 衝突跳過', no_date: '✕ 無此日', depleted: '✕ 方案用罄' };
    box.innerHTML = `<div class="regm-sub">將建立 <strong>${r.willCreate}</strong> 筆、扣 ${r.willDeduct} 堂、方案剩 ${r.remainingAfter}</div>` +
      r.occurrences.map(o => `<div class="regm-occ regm-${o.status}">${regmSlotLabel(o.startAt)} — ${label[o.status]}</div>`).join('');
  } catch (e) {
    const msgs = { older_package_first: '同類型較早買的方案還有堂數，請先用完舊方案' };
    box.innerHTML = `<div class="regm-sub" style="color:#dc2626;">${escapeHtml(msgs[e.data?.error] || e.data?.error || e.message)}</div>`;
  }
}

async function doRegmSubmit() {
  try {
    const r = await api('/api/coach/register', { method: 'POST', body: regTargetBody({ memberId: regmCustomer.id, packageId: regmPackageId, startAt: regmSlot, recurrence: buildRecurrence(), companionId: regmCompanion ? regmCompanion.id : null }) });
    toast(`已登錄 ${r.created.length} 筆${r.skipped.length ? `（跳過 ${r.skipped.length}）` : ''}`, 'success');
    regmClose(); renderRegister();
  } catch (e) {
    const msgs = { package_invalid: '方案已失效/用罄', older_package_first: '同類型較早買的方案還有堂數，請先用完舊方案', package_member_mismatch: '方案不屬此客人', nothing_created: '無可建立場次（全衝突或用罄）', slot_taken: '此時段已被預約', companion_not_allowed: '只有 1對2 方案可加同行客人', companion_same_person: '同行客人不可與主客人相同', companion_not_found: '找不到同行客人' };
    toast(msgs[e.data?.error] || `登錄失敗：${e.message}`, 'error');
  }
}

await init();
