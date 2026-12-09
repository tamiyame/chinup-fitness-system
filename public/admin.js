import { api, toast, fmtDate, dow, bootAuth, escapeHtml } from '/app.js';
import { formFromPlan, planFromForm, formCalcText, summaryText, groupPlans, planRowParts, planErrorMessage } from '/package-plan-form.js';
import { mountPlanPicker, packageFields } from '/package-plan-picker.js';
import { alertHtml } from '/gcal-sync-alert-view.js';

const user = await bootAuth({ requireAdmin: true });
// If bootAuth redirected, halt module execution so no admin content renders.
if (!user) throw new Error('__redirected_by_auth__');

// 通用「前 N 筆＋載入更多」：純前端 slice。key 區分各清單的 shown 狀態；
// 搜尋/篩選 handler 先 _shownMap.delete(key) 再呼叫 render 即重設回 PAGE。
const PAGE = 20;
const _shownMap = new Map();
function limitSlice(key, items) {
  if (!_shownMap.has(key)) _shownMap.set(key, PAGE);
  const shown = _shownMap.get(key);
  return { visible: items.slice(0, shown), rest: Math.max(0, items.length - shown) };
}
function moreButtonHtml(key, rest) {
  if (rest <= 0) return '';
  return `<button type="button" class="btn btn-ghost a-more" data-more-key="${key}">載入更多（還有 ${rest} 筆）</button>`;
}
function bindLoadMore(container, rerender) {
  const btn = container.querySelector('[data-more-key]');
  if (btn) btn.addEventListener('click', () => {
    _shownMap.set(btn.dataset.moreKey, (_shownMap.get(btn.dataset.moreKey) || PAGE) + PAGE);
    rerender();
  });
}

const ROLE_LABEL = { owner: '擁有者', admin: '管理者', coach: '教練', user: '會員' };
const ROLE_BADGE = { owner: 'waitlisted', admin: 'confirmed', coach: 'coach', user: 'open' };

const RECURRENCE_LABEL = { weekly: '每週', monthly: '每月', bimonthly: '每兩個月', quarterly: '每季', semiannual: '每半年' };
const SESSION_STATUS_LABEL = { open: '開放', confirmed: '已成班', cancelled: '未開課', completed: '結束' };
const REG_STATUS_LABEL = { confirmed: '正取', waitlisted: '候補', pending: '待付款', cancelled: '已取消', rejected: '未開課' };

// Nike 描邊 line-icons（純呈現，取代 emoji；非人臉非 emoji；color 繼承 currentColor）
const _svg = (p) => `<svg class="nk-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICO = {
  calendar: _svg('<rect x="3" y="4.5" width="18" height="16" rx="2"/><path d="M3 9h18M8 2.5v4M16 2.5v4"/>'),
  clock: _svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  users: _svg('<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19.5c0-3 2.5-5 5.5-5s5.5 2 5.5 5"/><path d="M16 5.5a3 3 0 0 1 0 5.6M16.5 14.6c2.4.4 4 2.3 4 4.9"/>'),
  coach: _svg('<circle cx="12" cy="7" r="3.4"/><path d="M5.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/>'),
  repeat: _svg('<path d="M4 8a6 6 0 0 1 10-2l2 2M20 8V4M20 8h-4"/><path d="M20 16a6 6 0 0 1-10 2l-2-2M4 16v4M4 16h4"/>'),
  range: _svg('<path d="M4 12h16M14 6l6 6-6 6"/>'),
  phone: _svg('<path d="M6 3.5h3l1.5 4-2 1.5a11 11 0 0 0 5 5l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2A16 16 0 0 1 4 5.7 2 2 0 0 1 6 3.5z"/>'),
  cash: _svg('<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.5v5M18 9.5v5"/>'),
  dumbbell: _svg('<path d="M3 9v6M6 7.5v9M18 7.5v9M21 9v6M6 12h12"/>'),
  check: _svg('<path d="M4 12.5l5 5L20 6.5"/>'),
  tag: _svg('<path d="M4 4h7l9 9-7 7-9-9z"/><circle cx="8.5" cy="8.5" r="1.4"/>'),
  book: _svg('<path d="M5 4.5h11a2 2 0 0 1 2 2v13H7a2 2 0 0 1-2-2z"/><path d="M18 19.5H7a2 2 0 0 0-2 2"/>'),
};

let templatesCache = [];

async function loadTemplates() {
  try {
    const tpls = await api('/api/admin/templates');

    let totalSessions = 0, totalRegs = 0, totalWaitlist = 0;
    for (const t of tpls) {
      const detail = await api(`/api/admin/templates/${t.id}`);
      totalSessions += detail.sessions.length;
      for (const s of detail.sessions) {
        totalRegs += s.confirmed_count;
        totalWaitlist += s.waitlist_count;
      }
    }
    document.getElementById('stat-templates').textContent = tpls.length;
    document.getElementById('stat-sessions').textContent = totalSessions;
    document.getElementById('stat-regs').textContent = totalRegs;
    document.getElementById('stat-waitlist').textContent = totalWaitlist;

    templatesCache = tpls;
    renderTemplates();
  } catch (e) {
    toast(`載入範本失敗：${e.message}`, 'error');
  }
}

function renderTemplates() {
  const container = document.getElementById('templates');
  const tpls = templatesCache;
  if (!tpls.length) {
    container.innerHTML = `
      <div class="empty-state">
        ${ICO.book.replace('nk-ico', 'nk-empty-ico')}
        <p>尚無課程範本</p>
        <p class="subtle text-sm">點「＋ 新增範本」建立第一個循環課程</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('templates', tpls);
  container.innerHTML = visible.map(t => `
    <article class="a-row">
      <div class="a-row-main">
        <div class="a-row-title">
          <h3 class="card-title">${escapeHtml(t.name)}</h3>
          <span class="badge badge-${t.status === 'published' ? 'confirmed' : 'completed'}">${t.status === 'published' ? '已發布' : escapeHtml(t.status)}</span>
        </div>
        <div class="a-row-sub">
          <p class="card-desc">${escapeHtml(t.description || '')}</p>
          <div class="meta">
            <span class="meta-item">${ICO.calendar} ${dow(t.day_of_week)} ${t.start_time}</span>
            <span class="meta-item">${ICO.clock} ${t.duration_minutes} 分</span>
            <span class="meta-item">${ICO.users} ${t.min_capacity}–${t.max_capacity} 人</span>
            <span class="meta-item">${ICO.coach} ${escapeHtml(t.coach_name || '未指定')}</span>
            <span class="meta-item">${ICO.repeat} ${RECURRENCE_LABEL[t.recurrence]}</span>
            <span class="meta-item">${ICO.range} ${t.cycle_start_date} ~ ${t.cycle_end_date}</span>
            ${t.auto_renew !== 0 ? `<span class="meta-item">${ICO.repeat} 自動續期</span>` : ''}
          </div>
        </div>
      </div>
      <div class="a-row-actions">
        <button data-id="${t.id}" class="view-btn btn btn-dark btn-sm">查看場次</button>
        <button data-id="${t.id}" class="edit-btn btn btn-ghost btn-sm">編輯</button>
        <button data-id="${t.id}" class="del-btn btn btn-danger btn-sm">刪除</button>
      </div>
    </article>
  `).join('') + moreButtonHtml('templates', rest);
  container.querySelectorAll('.edit-btn').forEach(b => b.addEventListener('click', () => openEdit(Number(b.dataset.id))));
  container.querySelectorAll('.view-btn').forEach(b => b.addEventListener('click', () => openDrawer(Number(b.dataset.id))));
  container.querySelectorAll('.del-btn').forEach(b => b.addEventListener('click', () => deleteTemplate(Number(b.dataset.id))));
  bindLoadMore(container, () => renderTemplates());
}

let notifsCache = [];

async function loadNotifs() {
  try {
    notifsCache = await api('/api/admin/notifications');
    renderNotifs();
  } catch (e) {
    document.getElementById('notifs').innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

function renderNotifs() {
  const el = document.getElementById('notifs');
  if (!notifsCache.length) {
    el.innerHTML = `
      <div class="empty-state">
        ${ICO.check.replace('nk-ico', 'nk-empty-ico')}
        <p>無紀錄</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('notifs', notifsCache);
  el.innerHTML = '<table class="data-table"><thead><tr><th>時間</th><th>收件者</th><th>類型</th><th>通道</th><th>主旨</th></tr></thead><tbody>' +
    visible.map(r => `
        <tr>
          <td data-label="時間" class="subtle">${fmtDate(r.sent_at)}</td>
          <td data-label="收件者">${escapeHtml(r.email)}</td>
          <td data-label="類型"><span class="badge badge-${typeBadge(r.type)}">${typeLabel(r.type)}</span></td>
          <td data-label="通道">${escapeHtml(r.channel)}</td>
          <td data-label="主旨" class="cell-span">${escapeHtml(r.subject)}</td>
        </tr>`).join('') + '</tbody></table>' + moreButtonHtml('notifs', rest);
  bindLoadMore(el, () => renderNotifs());
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function downloadBackup(file) {
  try {
    const { getToken } = await import('/app.js');
    const res = await fetch(`/api/admin/backups/${encodeURIComponent(file)}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    toast(`下載失敗：${e.message}`, 'error');
  }
}

async function loadBackupSummary() {
  const el = document.getElementById('backup-summary');
  const errEl = document.getElementById('backup-summary-error');
  if (!el) return;
  try {
    const r = await api('/api/admin/backups');
    if (r.lastError) {
      errEl.textContent = `上次備份失敗：${r.lastError}`;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
      errEl.textContent = '';
    }
    if (!r.files.length) {
      el.innerHTML = '資料備份：<span class="text-gray-500">尚無備份</span>';
    } else {
      const latest = r.files[0];
      el.innerHTML = `上次備份 <span class="font-medium">${fmtDate(latest.createdAt)}</span> · 共 ${r.files.length} 份`;
    }
  } catch (e) {
    el.textContent = `資料備份：載入失敗（${e.message}）`;
  }
}

async function loadBackups() {
  const tbody = document.getElementById('backup-list');
  const errBox = document.getElementById('backup-last-error');
  try {
    const r = await api('/api/admin/backups');
    if (r.lastError) {
      errBox.textContent = `上次備份失敗：${r.lastError}`;
      errBox.classList.remove('hidden');
    } else {
      errBox.classList.add('hidden');
      errBox.textContent = '';
    }
    if (!r.files.length) {
      tbody.innerHTML = '<tr><td colspan="4" class="py-4 text-center text-gray-400">尚無備份</td></tr>';
      return;
    }
    tbody.innerHTML = r.files.map((f) => `
      <tr class="border-b">
        <td class="py-2 font-mono text-xs">${f.file}</td>
        <td class="py-2">${fmtDate(f.createdAt)}</td>
        <td class="py-2 text-right">${fmtSize(f.size)}</td>
        <td class="py-2 text-right"><button class="link" data-dl="${f.file}">下載</button></td>
      </tr>
    `).join('');
    tbody.querySelectorAll('[data-dl]').forEach((btn) => {
      btn.addEventListener('click', () => downloadBackup(btn.dataset.dl));
    });
  } catch (e) {
    tbody.innerHTML = `<tr><td colspan="4" class="py-4 text-center text-red-600">載入失敗：${escapeHtml(e.message)}</td></tr>`;
  }
}

function bindBackupHandlers() {
  const dlg = document.getElementById('backup-modal');
  document.getElementById('btn-backup-manage')?.addEventListener('click', () => {
    loadBackups();
    dlg?.showModal();
  });
  document.getElementById('backup-close')?.addEventListener('click', () => dlg?.close());

  const btn = document.getElementById('btn-backup-now');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '備份中…';
    try {
      const r = await api('/api/admin/backups/run', { method: 'POST' });
      if (r.ok) {
        toast(`備份完成：${r.file}`, 'success');
        loadBackups();
        loadBackupSummary();
      } else {
        toast(`備份失敗：${r.error}`, 'error');
      }
    } catch (e) {
      toast(`備份失敗：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '立即備份';
    }
  });
}

function typeBadge(t) {
  if (t === 'course_confirmed' || t === 'registered_confirmed' || t === 'promoted') return 'confirmed';
  if (t === 'registered_waitlisted') return 'waitlisted';
  if (t === 'course_cancelled' || t === 'registration_cancelled') return 'cancelled';
  return 'open';
}
function typeLabel(t) {
  return {
    registered_confirmed: '報名成功', registered_waitlisted: '候補',
    promoted: '遞補', course_confirmed: '成班', course_cancelled: '取消',
    reminder: '提醒', registration_cancelled: '取消報名',
    period_rollover_admin: '期課續期',
    booking_cancelled_by_companion: '同行取消',
  }[t] || t;
}

// Modal
function openNew() {
  document.getElementById('modal-title').textContent = '新增範本';
  const f = document.getElementById('tpl-form');
  f.reset(); f.id.value = '';
  f.auto_renew.checked = true;
  document.getElementById('modal').style.display = 'grid';
}

async function openEdit(id) {
  const t = await api(`/api/admin/templates/${id}`);
  document.getElementById('modal-title').textContent = '編輯範本';
  const f = document.getElementById('tpl-form');

  // Preserve legacy names that aren't in current categories by appending a temp option.
  const sel = document.getElementById('tpl-name-select');
  if (sel && t.name && !categoriesCache.some(c => c.name === t.name)) {
    // Remove any previously injected legacy option first
    [...sel.querySelectorAll('option[data-legacy="1"]')].forEach(o => o.remove());
    const opt = document.createElement('option');
    opt.value = t.name;
    opt.textContent = `${t.name}（舊名稱，未列於分類）`;
    opt.dataset.legacy = '1';
    sel.appendChild(opt);
  }

  for (const k of ['name','description','min_capacity','max_capacity','day_of_week','start_time','duration_minutes','registration_deadline_hours','recurrence','cycle_start_date','cycle_end_date','price_per_session','coach_id']) {
    if (f[k]) f[k].value = t[k] ?? '';
  }
  f.auto_renew.checked = t.auto_renew !== 0;   // 舊資料缺值視為開
  f.id.value = t.id;
  document.getElementById('modal').style.display = 'grid';
}

function closeModal() { document.getElementById('modal').style.display = 'none'; }

document.getElementById('new-btn').addEventListener('click', openNew);
document.getElementById('cancel-btn').addEventListener('click', closeModal);
document.getElementById('cancel-btn-2').addEventListener('click', closeModal);
document.getElementById('tpl-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const payload = Object.fromEntries(new FormData(f).entries());
  const id = payload.id; delete payload.id;
  payload.auto_renew = f.auto_renew.checked ? 1 : 0;   // FormData 對未勾 checkbox 不帶 key，明確補 0/1
  if (payload.price_per_session !== undefined) {
    payload.price_per_session = Number(payload.price_per_session);
  }
  if (payload.coach_id !== undefined && payload.coach_id !== '') {
    payload.coach_id = Number(payload.coach_id);
  }
  try {
    if (id) {
      await api(`/api/admin/templates/${id}`, { method: 'PATCH', body: payload });
      toast('已更新範本', 'success');
    } else {
      const r = await api('/api/admin/templates', { method: 'POST', body: payload });
      toast(`已建立，展開 ${r.sessionsCreated} 個場次`, 'success');
    }
    closeModal();
    loadTemplates();
  } catch (err) {
    toast(`失敗：${err.data?.error || err.message}`, 'error');
  }
});

async function deleteTemplate(id) {
  let t;
  try {
    t = await api(`/api/admin/templates/${id}`);
  } catch (e) {
    toast(`載入範本失敗：${e.message}`, 'error');
    return;
  }

  const sessionCount = t.sessions.length;
  const activeRegs = t.sessions.reduce(
    (n, s) => n + (s.confirmed_count || 0) + (s.waitlist_count || 0),
    0
  );

  const lines = [
    `確定刪除課程範本「${t.name}」？`,
    '',
    '將連帶刪除：',
    `・${sessionCount} 個場次`,
    `・目前 ${activeRegs} 筆進行中的報名（含候補）`,
    '',
    '已取消 / 未開課的報名也會一併清除，無法復原。',
  ];
  if (!confirm(lines.join('\n'))) return;

  try {
    const r = await api(`/api/admin/templates/${id}`, { method: 'DELETE' });
    toast(`已刪除「${t.name}」（${r.sessionsDeleted} 場次、${r.registrationsDeleted} 報名）`, 'success');
    loadTemplates();
  } catch (e) {
    toast(`刪除失敗：${e.message}`, 'error');
  }
}

let drawerTemplateId = null;
let drawerPricePerSession = 0; // 補報名單價層的預設值（開 drawer 時記下範本單堂價）
const drawerSessions = new Map(); // sid → { start_at, occupied, max, status }
const drawerRenewal = new Map(); // sid → 續報下期資訊（GET /renewal；只有期內最後一堂 eligible）

function localNowStr() {
  const p = (n) => String(n).padStart(2, '0');
  const d = new Date();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function openDrawer(templateId) {
  drawerTemplateId = templateId; drawerSessions.clear(); drawerRenewal.clear();
  const d = document.getElementById('drawer');
  const c = document.getElementById('drawer-content');
  document.getElementById('drawer-sub').style.display = '';
  d.style.display = 'block';
  c.innerHTML = '<div class="subtle">載入中…</div>';
  try {
    const t = await api(`/api/admin/templates/${templateId}`);
    drawerPricePerSession = Number(t.price_per_session ?? 0);
    document.getElementById('drawer-title').textContent = `${t.name}`;
    if (!t.sessions.length) { c.innerHTML = '<div class="subtle">尚無場次</div>'; return; }

    const renderSessionRow = (s) => {
      drawerSessions.set(s.id, { start_at: s.start_at, occupied: s.occupied, max: t.max_capacity, status: s.status });
      return `
      <details class="session-row">
        <summary>
          <div>
            <div class="font-semibold">${fmtDate(s.start_at)}</div>
            <div class="subtle mt-1 session-counts" data-session-id="${s.id}">正取 ${s.confirmed_count}/${t.max_capacity} · 候補 ${s.waitlist_count}</div>
          </div>
          <div class="flex items-center gap-2">
            <button type="button" class="badge badge-confirmed session-backfill" data-session-id="${s.id}" title="為客人補此場報名">補報名</button>
            ${s.status === 'open'
              ? `<button type="button" class="badge ${s.is_open === 0 ? 'badge-closed' : 'badge-open'} session-toggle" data-session-id="${s.id}" data-open="${s.is_open === 0 ? '0' : '1'}" title="點擊切換開放／關閉此場次">${s.is_open === 0 ? '關閉' : '開放'}</button>`
              : `<span class="badge badge-${s.status}">${SESSION_STATUS_LABEL[s.status]}</span>`}
          </div>
        </summary>
        <div class="px-5 pb-4 session-roster" data-session-id="${s.id}">
          <div class="subtle">載入中…</div>
        </div>
      </details>`;
    };

    // 年→期（固定雙月 1–2…11–12）兩層收合：年降冪、期降冪、期內場次也降冪（API 依 start_at 升冪，渲染時反轉）。
    // 只展開「今天所在的年與期」；若範本沒有今天所在的期（全是歷史或全是未來），展開最新的一組。
    // 只分組既有場次，不預先產生任何前台沒有的場次。
    const periodIdx = (ymd) => Math.floor((Number(ymd.slice(5, 7)) - 1) / 2);
    const periodLabel = (p) => `${p * 2 + 1}–${p * 2 + 2} 月`;
    const today = localNowStr().slice(0, 10);
    const curYear = today.slice(0, 4), curPeriod = periodIdx(today);
    const years = new Map(); // year -> Map(periodIdx -> sessions[])
    for (const s of t.sessions) {
      const ymd = s.session_date || s.start_at.slice(0, 10);
      const y = ymd.slice(0, 4), p = periodIdx(ymd);
      if (!years.has(y)) years.set(y, new Map());
      const ps = years.get(y);
      if (!ps.has(p)) ps.set(p, []);
      ps.get(p).push(s);
    }
    const yearKeys = [...years.keys()].sort().reverse();
    const hasCurrent = years.get(curYear)?.has(curPeriod);
    const statusSummary = (list) => {
      const n = {};
      for (const s of list) n[s.status] = (n[s.status] || 0) + 1;
      return Object.keys(SESSION_STATUS_LABEL).filter(k => n[k]).map(k => `${SESSION_STATUS_LABEL[k]} ${n[k]}`).join(' · ');
    };
    c.innerHTML = yearKeys.map((y, yi) => {
      const ps = years.get(y);
      const periodKeys = [...ps.keys()].sort((a, b) => b - a);
      const yCount = periodKeys.reduce((sum, p) => sum + ps.get(p).length, 0);
      const yearOpen = hasCurrent ? y === curYear : yi === 0;
      const periodsHtml = periodKeys.map((p, pi) => {
        const list = ps.get(p);
        const open = hasCurrent ? (y === curYear && p === curPeriod) : (yi === 0 && pi === 0);
        return `
        <details class="period-group"${open ? ' open' : ''}>
          <summary>
            <span class="pg-chevron"></span>
            <span class="pg-title">${periodLabel(p)}</span>
            <span class="subtle text-sm">${list.length} 場 · ${statusSummary(list)}</span>
          </summary>
          <div class="pg-body">${[...list].reverse().map(renderSessionRow).join('')}</div>
        </details>`;
      }).join('');
      return `
      <details class="year-group"${yearOpen ? ' open' : ''}>
        <summary>
          <span class="pg-chevron"></span>
          <span class="yg-title">${y} 年</span>
          <span class="subtle text-sm">${yCount} 場</span>
        </summary>
        <div class="yg-body">${periodsHtml}</div>
      </details>`;
    }).join('');

    c.querySelectorAll('details.session-row').forEach(det => {
      det.addEventListener('toggle', async () => {
        if (!det.open) return;
        // 注意：summary 內的開關按鈕也帶 data-session-id，必須用 .session-roster
        // 精準選名單容器（曾因 [data-session-id] 撈到按鈕導致名單塞錯位、永遠「載入中」）。
        const inner = det.querySelector('.session-roster');
        if (inner.dataset.loaded === '1') return;
        const sid = Number(inner.dataset.sessionId);
        try {
          await reloadRoster(sid);
        } catch (e) {
          inner.innerHTML = `<div class="text-red-500 py-2">名單載入失敗：${escapeHtml(e.message)}</div>`;
        }
      });
    });
  } catch (e) {
    c.innerHTML = `<div class="text-red-500">${escapeHtml(e.message)}</div>`;
  }
}

function renderRoster(inner, list, renewal = null) {
  if (!list.length) { inner.innerHTML = '<div class="subtle py-2">尚無人報名</div>'; inner.dataset.loaded = '1'; return; }
  inner.innerHTML = list.map(r => {
    const inactive = r.status === 'cancelled' || r.status === 'rejected';
    const cancellable = ['pending', 'confirmed', 'waitlisted'].includes(r.status);
    const needsRefund = r.status === 'confirmed' && r.order_paid_at && !r.order_refunded_at;
    // 期內最後一堂：正取／待付款的舊生可一鍵續報下一期
    const renewable = renewal?.eligible && ['confirmed', 'pending'].includes(r.status);
    const renewHtml = !renewable ? ''
      : renewal.renewedUserIds.includes(r.user_id)
        ? '<span class="badge badge-open">已續報</span>'
        : `<button type="button" class="badge badge-confirmed reg-renew" data-user-id="${r.user_id}" data-user-name="${escapeHtml(r.user_name)}" title="報名 ${renewal.periodLabel} 共 ${renewal.sessionCount} 場">續報下期</button>`;
    return `
    <div class="reg-row"${inactive ? ' style="opacity:.45"' : ''}>
      <div>
        <div class="font-medium">${escapeHtml(r.user_name)}</div>
        <div class="subtle text-xs">${escapeHtml(r.email || r.phone || '')}</div>
      </div>
      <div class="flex items-center gap-2">
        ${renewHtml}
        <span class="badge badge-${r.status}">${REG_STATUS_LABEL[r.status] || r.status}</span>
        ${r.position ? `<span class="subtle text-xs">#${r.position}</span>` : ''}
        ${cancellable ? `<button type="button" class="badge badge-cancelled reg-cancel" data-reg-id="${r.id}" data-user-name="${escapeHtml(r.user_name)}" data-needs-refund="${needsRefund ? '1' : '0'}" data-amount-due="${r.amount_due ?? ''}" data-order-discount="${r.order_discount_amount > 0 ? '1' : '0'}">取消</button>` : ''}
      </div>
    </div>`;
  }).join('');
  inner.dataset.loaded = '1';
}

async function reloadRoster(sid) {
  const inner = document.querySelector(`#drawer-content .session-roster[data-session-id="${sid}"]`);
  if (!inner) return;
  const [list, renewal] = await Promise.all([
    api(`/api/admin/sessions/${sid}/registrations`),
    api(`/api/admin/sessions/${sid}/renewal`).catch(() => null), // 續報資訊失敗不擋名單
  ]);
  if (renewal) drawerRenewal.set(sid, renewal); else drawerRenewal.delete(sid);
  renderRoster(inner, list, renewal);
}

// 續報／取消／補報會連動其他場次（下一期名單、期末那堂的「已續報」）：
// 已展開的名單直接重抓，收合的標成未載入、下次展開再抓。
function refreshOtherRosters(exceptSid) {
  document.querySelectorAll('#drawer-content .session-roster[data-loaded="1"]').forEach((inner) => {
    const sid = Number(inner.dataset.sessionId);
    if (sid === exceptSid) return;
    if (inner.closest('details').open) reloadRoster(sid).catch(() => {});
    else inner.dataset.loaded = '0';
  });
}

// 續報會動到下一期所有場次 → 一次抓範本刷新 drawer 內每場的人數摘要
async function refreshAllSessionSummaries() {
  try {
    const t = await api(`/api/admin/templates/${drawerTemplateId}`);
    for (const s of t.sessions) {
      drawerSessions.set(s.id, { start_at: s.start_at, occupied: s.occupied, max: t.max_capacity, status: s.status });
      const el = document.querySelector(`#drawer-content .session-counts[data-session-id="${s.id}"]`);
      if (el) el.textContent = `正取 ${s.confirmed_count}/${t.max_capacity} · 候補 ${s.waitlist_count}`;
    }
  } catch { /* 摘要刷新失敗不阻斷主流程 */ }
}

async function refreshSessionSummary(sid) {
  try {
    const t = await api(`/api/admin/templates/${drawerTemplateId}`);
    const s = t.sessions.find(x => x.id === sid);
    if (!s) return;
    drawerSessions.set(sid, { start_at: s.start_at, occupied: s.occupied, max: t.max_capacity, status: s.status });
    const el = document.querySelector(`#drawer-content .session-counts[data-session-id="${sid}"]`);
    if (el) el.textContent = `正取 ${s.confirmed_count}/${t.max_capacity} · 候補 ${s.waitlist_count}`;
  } catch { /* 摘要刷新失敗不阻斷主流程 */ }
}

function openBackfillPanel(sid) {
  const inner = document.querySelector(`#drawer-content .session-roster[data-session-id="${sid}"]`);
  if (!inner) return;
  const det = inner.closest('details');
  det.open = true;
  // 年／期外殼也一併展開（面板不能開在收合的卡裡）
  for (let anc = det.parentElement?.closest('details'); anc; anc = anc.parentElement?.closest('details')) anc.open = true;
  document.querySelectorAll('.backfill-panel').forEach(p => p.remove()); // 同時只開一個
  const meta = drawerSessions.get(sid) || {};
  const isPast = meta.start_at ? meta.start_at <= localNowStr() : false;
  const isFull = meta.occupied >= meta.max;
  const isCancelled = meta.status === 'cancelled';

  const panel = document.createElement('div');
  panel.className = 'backfill-panel';
  panel.dataset.sessionId = sid;
  panel.innerHTML = `
    <div class="font-semibold mb-2">補報名</div>
    <div class="bf-mode-search">
      <input type="search" class="form-input bf-search" placeholder="搜尋既有客人（姓名或電話）…" autocomplete="off">
      <div class="bf-results"></div>
      <button type="button" class="btn btn-ghost btn-sm bf-show-new">＋ 新增客人</button>
    </div>
    <div class="bf-mode-new" style="display:none;">
      <input type="text" class="form-input bf-name" placeholder="姓名（必填）">
      <input type="tel" class="form-input bf-phone" placeholder="電話（選填，之後可於會員管理補）">
      <div class="flex gap-2">
        <button type="button" class="btn btn-primary btn-sm bf-new-confirm">加入</button>
        <button type="button" class="btn btn-ghost btn-sm bf-show-search">← 改搜尋既有客人</button>
      </div>
    </div>
    <div class="bf-price-layer" style="display:none;">
      <div class="bf-price-name font-semibold"></div>
      <label class="subtle text-sm">單價（可改，0＝免費）
        <input type="number" class="form-input bf-price-input" min="0" step="1" inputmode="numeric">
      </label>
      <div class="flex gap-2">
        <button type="button" class="btn btn-primary btn-sm bf-price-ok">確認</button>
        <button type="button" class="btn btn-ghost btn-sm bf-price-cancel">取消</button>
      </div>
    </div>
    <div class="bf-chips"></div>
    <label class="bf-paid-row"><input type="checkbox" class="bf-paid"> 已收款（直接列入已核對匯款，套用整批）</label>
    <div class="bf-hint subtle text-xs"></div>
    <div class="flex gap-2 mt-2">
      <button type="button" class="btn btn-primary btn-sm bf-submit" disabled>送出補報名</button>
      <button type="button" class="btn btn-ghost btn-sm bf-close">關閉</button>
    </div>
    <div class="bf-batch-result text-xs"></div>`;
  inner.parentNode.insertBefore(panel, inner);

  const hint = panel.querySelector('.bf-hint');
  const paidCb = panel.querySelector('.bf-paid');
  const submitBtn = panel.querySelector('.bf-submit');
  if (isCancelled) { hint.textContent = '此場原判未開課：補報名成功後將恢復為「已成班」（計入薪資與上課統計）。'; }
  else if (isFull && isPast) { hint.textContent = '此場已滿且已結束，無法補報名。'; submitBtn.disabled = true; }
  else if (isFull) { hint.textContent = '此場已滿：送出後將列為候補（不收款）。'; paidCb.checked = false; paidCb.disabled = true; }
  else if (isPast) { hint.textContent = '此場已結束：補登歷史報名。'; }

  // 多選狀態：selected = [{ key, userId?, name, phone?, price }]
  const selected = [];
  let pendingCandidate = null; // 單價確認層的當前候選 { userId? , name, phone? }
  const candidateKey = (c) => c.userId != null ? `u${c.userId}` : `n|${c.name}|${c.phone || ''}`;

  const priceLayer = panel.querySelector('.bf-price-layer');
  const priceInput = panel.querySelector('.bf-price-input');
  const chipsEl = panel.querySelector('.bf-chips');
  const resultEl = panel.querySelector('.bf-batch-result');

  function renderChips() {
    chipsEl.innerHTML = selected.map((c, i) =>
      `<span class="bf-chip">${escapeHtml(c.name)} NT$${c.price}<button type="button" data-i="${i}" aria-label="移除">✕</button></span>`
    ).join('');
    chipsEl.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      selected.splice(Number(b.dataset.i), 1);
      renderChips();
    }));
    submitBtn.textContent = selected.length ? `送出補報名（${selected.length} 位）` : '送出補報名';
    if (!(isFull && isPast)) submitBtn.disabled = selected.length === 0;
  }

  function openPriceLayer(candidate) {
    pendingCandidate = candidate;
    panel.querySelector('.bf-price-name').textContent = candidate.name;
    priceInput.value = String(drawerPricePerSession);
    priceLayer.style.display = '';
    priceInput.focus();
    priceInput.select();
  }

  panel.querySelector('.bf-price-ok').addEventListener('click', () => {
    const v = Number(priceInput.value);
    if (!Number.isInteger(v) || v < 0) { toast('單價需為 0 或正整數', 'error'); return; }
    const cand = { ...pendingCandidate, price: v, key: candidateKey(pendingCandidate) };
    if (selected.some(c => c.key === cand.key)) { toast('此客人已在本批名單中', 'error'); priceLayer.style.display = 'none'; return; }
    selected.push(cand);
    pendingCandidate = null;
    priceLayer.style.display = 'none';
    panel.querySelector('.bf-search').value = '';
    panel.querySelector('.bf-name').value = '';
    panel.querySelector('.bf-phone').value = '';
    renderChips();
  });
  panel.querySelector('.bf-price-cancel').addEventListener('click', () => {
    pendingCandidate = null;
    priceLayer.style.display = 'none';
  });

  panel.querySelector('.bf-show-new').addEventListener('click', () => {
    panel.querySelector('.bf-mode-search').style.display = 'none';
    panel.querySelector('.bf-mode-new').style.display = '';
  });
  panel.querySelector('.bf-show-search').addEventListener('click', () => {
    panel.querySelector('.bf-mode-new').style.display = 'none';
    panel.querySelector('.bf-mode-search').style.display = '';
  });
  panel.querySelector('.bf-new-confirm').addEventListener('click', () => {
    const name = panel.querySelector('.bf-name').value.trim();
    const phone = panel.querySelector('.bf-phone').value.trim();
    if (!name) { toast('請填寫姓名', 'error'); return; }
    openPriceLayer({ name, phone: phone || null });
  });
  panel.querySelector('.bf-close').addEventListener('click', () => panel.remove());

  let searchTimer = null;
  const resultsEl = panel.querySelector('.bf-results');
  panel.querySelector('.bf-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    const q = ev.target.value.trim();
    if (!q) { resultsEl.innerHTML = ''; return; }
    searchTimer = setTimeout(async () => {
      try {
        const list = await api(`/api/coach/customers/search?q=${encodeURIComponent(q)}`);
        resultsEl.innerHTML = list.length
          ? list.map(u => `<button type="button" class="bf-result" data-user-id="${u.id}" data-name="${escapeHtml(u.name)}">${escapeHtml(u.name)}<span class="subtle text-xs">　${escapeHtml(u.phone || '無電話')}</span></button>`).join('')
          : '<div class="subtle text-xs" style="padding:6px 8px;">查無客人，可點「＋ 新增客人」</div>';
        resultsEl.querySelectorAll('.bf-result').forEach(btn => btn.addEventListener('click', () => {
          resultsEl.innerHTML = '';
          openPriceLayer({ userId: Number(btn.dataset.userId), name: btn.dataset.name });
        }));
      } catch { resultsEl.innerHTML = '<div class="text-red-500 text-xs">搜尋失敗</div>'; }
    }, 250);
  });

  const ERR_MSGS = { already_registered: '已報名過本場次', session_full: '此場已滿（過去場次不可候補）', paid_requires_seat: '已滿場次只能候補，不能標已收款', phone_unavailable: '此電話屬員工帳號', invalid_phone: '電話格式不正確（8–15 碼數字）', missing_name: '缺姓名', user_not_found: '找不到此客人', invalid_price: '單價需為 0 或正整數' };

  submitBtn.addEventListener('click', async () => {
    if (!selected.length) return;
    const paid = paidCb.checked;
    submitBtn.disabled = true;
    const lines = [];
    let okCount = 0;
    const remaining = [];
    for (const c of selected) {
      const body = c.userId != null
        ? { userId: c.userId, paid, price: c.price }
        : { name: c.name, phone: c.phone, paid, price: c.price };
      try {
        const r = await api(`/api/admin/sessions/${sid}/registrations`, { method: 'POST', body });
        okCount += 1;
        const label = r.status === 'waitlisted' ? '已滿→候補' : paid ? '已核對' : '待核對匯款';
        lines.push(`<div class="ok">✓ ${escapeHtml(c.name)}：${label}</div>`);
      } catch (e) {
        remaining.push(c);
        lines.push(`<div class="bad">✕ ${escapeHtml(c.name)}：${ERR_MSGS[e.data?.error] || escapeHtml(e.message)}</div>`);
      }
    }
    resultEl.innerHTML = lines.join('');
    selected.length = 0;
    selected.push(...remaining);
    renderChips();
    submitBtn.disabled = selected.length === 0;
    if (okCount > 0) {
      toast(remaining.length ? `補報名完成 ${okCount} 位、失敗 ${remaining.length} 位（見面板逐人結果）` : `補報名完成（${okCount} 位）`, remaining.length ? 'error' : 'success');
      try {
        await reloadRoster(sid);
        refreshOtherRosters(sid);
        refreshSessionSummary(sid);
        if (meta.status === 'cancelled') { // 補報即復活：就地把「未開課」徽章換成「已成班」
          meta.status = 'confirmed';
          const badge = document.querySelector(`#drawer-content .session-backfill[data-session-id="${sid}"]`)?.parentElement?.querySelector('.badge-cancelled');
          if (badge) { badge.classList.replace('badge-cancelled', 'badge-confirmed'); badge.textContent = SESSION_STATUS_LABEL.confirmed; }
        }
        loadPendingOrders(); loadConfirmedPayments();
      } catch { /* 報名已落庫；刷新失敗重開 drawer 即自癒 */ }
    } else if (remaining.length) {
      toast('補報名全部失敗，見面板逐人結果', 'error');
    }
  });
}

document.getElementById('close-drawer').addEventListener('click', () => document.getElementById('drawer').style.display = 'none');

// 點玻璃遮罩＝關閉：按下與放開都要在遮罩本身才算（從面板內拖選文字拖到遮罩放開不會關）。
function closeOnBackdrop(el, close) {
  let downOnBackdrop = false;
  el.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === el; });
  el.addEventListener('click', (e) => { if (e.target === el && downOnBackdrop) close(); });
}
// #drawer（場次名單、候補名單、報價單新增／編輯共用）：點左側遮罩同右上 ✕
closeOnBackdrop(document.getElementById('drawer'), () => { document.getElementById('drawer').style.display = 'none'; });

// 「候補人次」卡片 → 側欄列出所有仍為候補的報名（含已過場次，與卡片數字同口徑）
async function openWaitlistDrawer() {
  const c = document.getElementById('drawer-content');
  document.getElementById('drawer-title').textContent = '候補名單';
  document.getElementById('drawer-sub').style.display = 'none';
  c.innerHTML = '<div class="subtle">載入中…</div>';
  document.getElementById('drawer').style.display = 'block';
  try {
    const list = await api('/api/admin/waitlist');
    if (!list.length) { c.innerHTML = '<div class="subtle">目前沒有候補</div>'; return; }
    c.innerHTML = `<p class="subtle text-sm mb-2">未來場次在前；場次已過的候補不會再遞補。</p>` + list.map((r) => `
      <div class="reg-row"${r.session_past ? ' style="opacity:.55"' : ''}>
        <div class="min-w-0">
          <div class="font-medium">${escapeHtml(r.user_name || '（會員已刪除）')}</div>
          <div class="subtle text-xs">${escapeHtml(r.phone || r.email || '')}</div>
          <div class="text-xs mt-1" style="color:var(--ink)">${escapeHtml(r.template_name)} · ${fmtDate(r.start_at)}</div>
          <div class="subtle text-xs">登記於 ${fmtDate(`${r.registered_at.replace(' ', 'T')}Z`)}</div>
        </div>
        <div class="flex items-center gap-2">
          ${r.session_past ? '<span class="badge badge-closed">場次已過</span>' : ''}
          <span class="badge badge-waitlisted">候補 #${r.queue_no}</span>
        </div>
      </div>`).join('');
  } catch (e) {
    c.innerHTML = `<div class="text-red-500">${escapeHtml(e.message)}</div>`;
  }
}
document.getElementById('stat-waitlist-card').addEventListener('click', openWaitlistDrawer);

// 切換單一場次開放/關閉（事件委派，掛一次即可；按鈕在 <summary> 內，需阻止展開）
document.getElementById('drawer-content').addEventListener('click', async (e) => {
  const bfBtn = e.target.closest('.session-backfill');
  if (bfBtn) {
    e.preventDefault(); e.stopPropagation();
    openBackfillPanel(Number(bfBtn.dataset.sessionId));
    return;
  }
  const rnBtn = e.target.closest('.reg-renew');
  if (rnBtn) {
    e.preventDefault(); e.stopPropagation();
    if (rnBtn.disabled) return;
    const sid = Number(rnBtn.closest('.session-roster').dataset.sessionId);
    const name = rnBtn.dataset.userName;
    const userId = Number(rnBtn.dataset.userId);
    rnBtn.disabled = true;
    // 確認框用當下的數字（名單可能開了一陣子，下期額滿數會變）
    let info;
    try {
      info = await api(`/api/admin/sessions/${sid}/renewal`);
      drawerRenewal.set(sid, info);
    } catch (err) {
      toast(`續報資訊載入失敗：${err.message}`, 'error');
      rnBtn.disabled = false;
      return;
    }
    if (!info.eligible || info.renewedUserIds.includes(userId)) {
      toast(info.eligible ? '此客人下一期已有報名' : '下一期沒有可報名的場次', 'error');
      reloadRoster(sid).catch(() => {});
      return;
    }
    const payN = info.sessionCount - info.fullCount;
    const nt = (n) => `NT$${Number(n).toLocaleString('zh-TW')}`;
    const lines = [`將「${name}」續報 ${info.periodLabel}：`];
    if (payN > 0) lines.push(`${payN} 場 × ${nt(info.pricePerSession)} ＝ ${nt(payN * info.pricePerSession)}（待付款）`);
    if (info.fullCount) lines.push(payN > 0 ? `另 ${info.fullCount} 場已額滿，改排候補（不收費）` : `${info.fullCount} 場都已額滿，只排候補（不建訂單）`);
    if (payN > 0) lines.push('', `付款期限 ${fmtDate(info.expiresAt)}；逾期不會自動取消，會留在待核對等你處理。到「報名作業」核對收款即完成報名。`);
    if (!confirm(lines.join('\n'))) { rnBtn.disabled = false; return; }
    try {
      const r = await api(`/api/admin/sessions/${sid}/renewal`, { method: 'POST', body: { userId } });
      toast(r.orderId
        ? `已續報 ${r.periodLabel} ${r.payCount} 場，待核對 ${nt(r.total)}${r.waitlistCount ? `（另 ${r.waitlistCount} 場候補）` : ''}`
        : `已排 ${r.periodLabel} 候補 ${r.waitlistCount} 場（皆已額滿）`, 'success');
      try {
        await reloadRoster(sid);
        refreshOtherRosters(sid);
        refreshAllSessionSummaries();
        loadPendingOrders();
      } catch { /* 續報已落庫；刷新失敗重開 drawer 即自癒 */ }
    } catch (err) {
      const msgs = { already_renewed: '此客人下一期已有報名', not_registered: '此客人不在本堂名單', not_period_last: '只有每期最後一堂可續報', no_next_sessions: '下一期沒有可報名的場次', user_not_found: '找不到此客人' };
      toast(msgs[err.data?.error] || `續報失敗：${err.message}`, 'error');
      rnBtn.disabled = false;
      if (err.data?.error === 'already_renewed') reloadRoster(sid).catch(() => {});
    }
    return;
  }
  const cbtn = e.target.closest('.reg-cancel');
  if (cbtn) {
    e.preventDefault(); e.stopPropagation();
    if (cbtn.disabled) return;
    const regId = Number(cbtn.dataset.regId);
    const sid = Number(cbtn.closest('.session-roster').dataset.sessionId);
    const body = {};
    if (cbtn.dataset.needsRefund === '1') {
      const def = cbtn.dataset.amountDue || '0';
      const discountNote = cbtn.dataset.orderDiscount === '1' ? '\n（此單含折扣：預設值為該場定價，實收較低，可自行下修）' : '';
      const input = prompt(`此報名所屬訂單已收款。${discountNote}\n取消「${cbtn.dataset.userName}」並記錄部分退款，金額 NT$（預設為該場原價，可修改）：`, def);
      if (input === null) return;
      const amt = Number(String(input).trim());
      if (!Number.isInteger(amt) || amt < 0) { toast('退款金額需為 0 以上整數', 'error'); return; }
      body.refundAmount = amt;
    } else if (!confirm(`確定取消「${cbtn.dataset.userName}」的此場報名？`)) return;
    cbtn.disabled = true;
    try {
      await api(`/api/admin/registrations/${regId}/cancel`, { method: 'POST', body });
      toast('已取消報名', 'success');
      await reloadRoster(sid);
      refreshOtherRosters(sid);
      refreshSessionSummary(sid);
      loadPendingOrders(); loadConfirmedPayments();
    } catch (err) {
      const msgs = { registration_not_found: '找不到報名', not_cancellable: '此報名狀態不可取消', invalid_refund_amount: '退款金額需為 0～該場原價的整數' };
      toast(msgs[err.data?.error] || `取消失敗：${escapeHtml(err.message)}`, 'error');
      cbtn.disabled = false;
    }
    return;
  }
  const btn = e.target.closest('.session-toggle');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  if (btn.disabled) return;
  const sid = Number(btn.dataset.sessionId);
  const nextOpen = btn.dataset.open !== '1'; // 目前開放 → 關閉，反之亦然
  btn.disabled = true;
  try {
    const updated = await api(`/api/admin/sessions/${sid}`, { method: 'PATCH', body: { is_open: nextOpen } });
    const open = updated.is_open === 1;
    btn.dataset.open = open ? '1' : '0';
    btn.className = `badge ${open ? 'badge-open' : 'badge-closed'} session-toggle`;
    btn.textContent = open ? '開放' : '關閉';
    toast(open ? '已開放此場次' : '已關閉此場次（報名頁將隱藏，不影響現有報名）', 'success');
  } catch (err) {
    toast(`切換失敗：${escapeHtml(err.message)}`, 'error');
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('run-deadlines').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/jobs/process-deadlines', { method: 'POST' });
    document.getElementById('job-result').textContent = `處理了 ${r.processed.length} 個場次`;
    toast(`完成：${r.processed.length} 個場次`, 'success');
    loadTemplates(); loadNotifs();
  } catch (e) { toast(`失敗：${e.message}`, 'error'); }
});

let allUsers = [];
let usersWired = false;

async function loadUsers() {
  const note = document.getElementById('users-note');
  note.textContent = '長按會員可編輯資料 / 變更角色 / 封存';

  // 一次性綁定搜尋欄 + 顯示已封存切換（靜態元素，跨重繪持續存在）
  if (!usersWired) {
    document.getElementById('user-search')?.addEventListener('input', () => { _shownMap.delete('members'); renderUsersTable(); });
    document.getElementById('show-archived')?.addEventListener('change', () => { _shownMap.delete('members'); renderUsersTable(); });
    document.getElementById('line-search')?.addEventListener('input', () => { _shownMap.delete('line'); renderLineTable(); });
    document.getElementById('line-filter')?.addEventListener('change', () => { _shownMap.delete('line'); renderLineTable(); });
    usersWired = true;
  }

  try {
    allUsers = await api('/api/admin/users');
    renderUsersTable();
    renderLineTable();
  } catch (e) {
    document.getElementById('users-table').innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

function renderUsersTable() {
  const el = document.getElementById('users-table');
  if (!el) return;
  const q = (document.getElementById('user-search')?.value || '').trim().toLowerCase();
  const showArchived = !!document.getElementById('show-archived')?.checked;

  let rows = allUsers;
  if (!showArchived) rows = rows.filter(r => !r.archived_at);
  if (q) rows = rows.filter(r =>
    (r.name || '').toLowerCase().includes(q) || (r.phone || '').toLowerCase().includes(q));

  if (!rows.length) {
    el.innerHTML = `
      <div class="empty-state">
        ${ICO.users.replace('nk-ico', 'nk-empty-ico')}
        <p>${q || showArchived ? '無符合的會員' : '無會員'}</p>
      </div>`;
    return;
  }

  const { visible, rest } = limitSlice('members', rows);

  el.innerHTML = `
    <table class="data-table">
      <thead><tr>
        <th style="width:60px;">ID</th>
        <th>姓名</th>
        <th>Email / 手機</th>
        <th>登入方式</th>
        <th>角色</th>
        <th>加入時間</th>
      </tr></thead>
      <tbody>
        ${visible.map(r => renderUserRow(r)).join('')}
      </tbody>
    </table>` + moreButtonHtml('members', rest);

  bindLoadMore(el, () => renderUsersTable());
  bindUserRowLongPress(el);
}

function renderUserRow(r) {
  const isSelf = r.id === user.id;
  const archived = !!r.archived_at;
  const loginBadge = r.has_google
    ? '<span class="badge badge-confirmed" style="font-size:11px;">Google</span>'
    : '<span class="badge badge-completed" style="font-size:11px;">Email</span>';

  // 角色/標籤改在長按彈窗變更；此處顯示徽章：管理者(有標籤) > 教練 > 會員
  const roleKind = r.is_admin ? 'confirmed' : (ROLE_BADGE[r.role] || 'open');
  const roleLabel = r.is_admin ? '管理者' : (ROLE_LABEL[r.role] || r.role);
  const roleCell = `<span class="badge badge-${roleKind}">${escapeHtml(roleLabel)}</span>${isSelf ? ' <span class="subtle text-xs">(你)</span>' : ''}`;

  const archBadge = archived ? ' <span class="badge badge-cancelled" style="font-size:10px;">已封存</span>' : '';

  return `
    <tr class="user-row${archived ? ' is-archived' : ''}" data-user-id="${r.id}"${archived ? ' style="opacity:0.55;"' : ''}>
      <td data-label="ID" class="subtle cell-id">#${r.id}</td>
      <td data-label="姓名" class="cell-name"><span class="font-medium">${escapeHtml(r.name)}</span>${archBadge}</td>
      <td data-label="Email / 手機" class="subtle cell-emailphone">
        <div class="cell-email hide-mobile">${escapeHtml(r.email)}</div>
        <div class="cell-phone">${escapeHtml(r.phone)}</div>
      </td>
      <td data-label="登入方式" class="hide-mobile">${loginBadge}</td>
      <td data-label="角色">${roleCell}</td>
      <td data-label="加入時間" class="subtle hide-mobile">${fmtDate(r.created_at)}</td>
    </tr>`;
}

// 長按（手機 touch / 桌機滑鼠按住約 0.5 秒）→ 開編輯彈窗。
// 起手點若落在角色下拉等互動元件則略過，讓擁有者能正常操作下拉。
function bindUserRowLongPress(container) {
  container.querySelectorAll('tr.user-row').forEach(tr => {
    const id = Number(tr.dataset.userId);
    let timer = null;
    const start = (e) => {
      if (e.target.closest('select, a, button, input, option')) return;
      timer = setTimeout(() => { timer = null; openUserEditModal(id); }, 500);
    };
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    tr.addEventListener('touchstart', start, { passive: true });
    tr.addEventListener('touchend', cancel);
    tr.addEventListener('touchmove', cancel);
    tr.addEventListener('mousedown', start);
    tr.addEventListener('mouseup', cancel);
    tr.addEventListener('mouseleave', cancel);
  });
}

function lineRoleBadge(r) {
  const kind = r.is_admin ? 'confirmed' : (ROLE_BADGE[r.role] || 'open');
  const label = r.is_admin ? '管理者' : (ROLE_LABEL[r.role] || r.role);
  return `<span class="badge badge-${kind}">${escapeHtml(label)}</span>`;
}

function renderLineTable() {
  const el = document.getElementById('line-table');
  if (!el) return;
  const q = (document.getElementById('line-search')?.value || '').trim().toLowerCase();
  const filter = document.getElementById('line-filter')?.value || 'all';

  let rows = allUsers || [];
  if (q) rows = rows.filter(r => (r.name || '').toLowerCase().includes(q) || (r.phone || '').toLowerCase().includes(q));
  if (filter === 'bound') rows = rows.filter(r => !!r.line_user_id);
  else if (filter === 'unbound') rows = rows.filter(r => !r.line_user_id);

  if (!rows.length) {
    el.innerHTML = `
      <div class="empty-state">
        ${ICO.users.replace('nk-ico', 'nk-empty-ico')}
        <p>無符合的使用者</p>
        <p class="subtle text-sm">調整搜尋或篩選條件後再試</p>
      </div>`;
    return;
  }

  const { visible, rest } = limitSlice('line', rows);

  el.innerHTML = `
    <table class="data-table">
      <thead><tr>
        <th style="width:60px;">ID</th>
        <th>姓名</th>
        <th>角色</th>
        <th>手機</th>
        <th>LINE 綁定</th>
        <th style="width:120px;"></th>
      </tr></thead>
      <tbody>
        ${visible.map(r => {
          const archived = !!r.archived_at;
          const archBadge = archived ? ' <span class="badge badge-cancelled" style="font-size:10px;">已封存</span>' : '';
          const bound = !!r.line_user_id;
          const statusBadge = bound
            ? '<span class="badge badge-open">已綁定</span>'
            : '<span class="badge badge-completed">未綁定</span>';
          const action = bound
            ? `<button class="btn btn-danger btn-sm" data-line-unbind="${r.id}">解除綁定</button>`
            : '';
          return `<tr${archived ? ' style="opacity:0.55;"' : ''}>
            <td data-label="ID" class="subtle cell-id">#${r.id}</td>
            <td data-label="姓名" class="cell-name"><span class="font-medium">${escapeHtml(r.name)}</span>${archBadge}</td>
            <td data-label="角色">${lineRoleBadge(r)}</td>
            <td data-label="手機" class="subtle">${escapeHtml(r.phone || '')}</td>
            <td data-label="LINE 綁定">${statusBadge}</td>
            <td data-label="操作">${action}</td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>` + moreButtonHtml('line', rest);

  bindLoadMore(el, () => renderLineTable());
  el.querySelectorAll('[data-line-unbind]').forEach(btn => btn.addEventListener('click', () => doLineUnbind(Number(btn.dataset.lineUnbind))));
}

async function doLineUnbind(id) {
  const u = (allUsers || []).find(x => x.id === id);
  if (!u) return;
  if (!confirm(`確定解除「${u.name}」（${u.phone || '無電話'}）的 LINE 綁定？\n解除後請該使用者用正確號碼重新綁定。`)) return;
  try {
    await api(`/api/admin/users/${id}/line`, { method: 'DELETE' });
    u.line_user_id = null;
    toast('已解除 LINE 綁定', 'success');
    renderLineTable();
  } catch (e) {
    toast(`解除失敗：${e.data?.error || e.message}`, 'error');
  }
}

// ── LINE 通知開關（總開關 + 17 項目）──
let lnState = null;
let lnWired = false;
const lnAllItemKeys = () => (lnState?.groups || []).flatMap((g) => g.items.map((i) => i.key));

function lnSwitchHtml(on, attrs = '') {
  return `<button type="button" class="ln-switch${on ? ' on' : ''}" aria-pressed="${on}" ${attrs}>${on ? 'ON' : 'OFF'}</button>`;
}

function renderLineNotify() {
  const el = document.getElementById('ln-items');
  const master = document.getElementById('ln-master');
  const note = document.getElementById('ln-note');
  if (!el || !master || !note || !lnState) return;
  master.classList.toggle('on', lnState.master);
  master.setAttribute('aria-pressed', String(lnState.master));
  master.textContent = lnState.master ? 'ON' : 'OFF';
  note.textContent = lnState.master
    ? '關閉的項目不推 LINE，但仍會留在通知紀錄。'
    : '總開關關閉中：所有 LINE 推播暫停，以下項目設定會在開啟後生效。';
  el.classList.toggle('off', !lnState.master);
  el.innerHTML = lnState.groups.map((g) => `
    <div class="ln-group-head">${escapeHtml(g.label)}</div>
    ${g.items.map((it) => `
      <div class="ln-row">
        <div>
          <div class="ln-label">${escapeHtml(it.label)}</div>
          <div class="subtle text-sm">${escapeHtml(it.recipients)}</div>
        </div>
        ${lnSwitchHtml(it.enabled, `data-ln-item="${escapeHtml(it.key)}" aria-label="${escapeHtml(it.label)}"`)}
      </div>`).join('')}`).join('');
  el.querySelectorAll('[data-ln-item]').forEach((btn) => btn.addEventListener('click', () => {
    const key = btn.dataset.lnItem;
    const cur = lnState.groups.flatMap((g) => g.items).find((i) => i.key === key);
    if (cur) patchLineNotify({ items: { [key]: !cur.enabled } });
  }));
}

// 樂觀更新：先照 body 改本地狀態重繪，PATCH 失敗再還原
function lnApplyLocal(state, body) {
  return {
    master: body.master ?? state.master,
    groups: state.groups.map((g) => ({
      ...g,
      items: g.items.map((it) => ({ ...it, enabled: body.items && it.key in body.items ? body.items[it.key] : it.enabled })),
    })),
  };
}

async function patchLineNotify(body) {
  if (!lnState) return;
  const prev = lnState;
  lnState = lnApplyLocal(prev, body);
  renderLineNotify();
  try {
    lnState = await api('/api/admin/line-notify', { method: 'PATCH', body });
    renderLineNotify();
  } catch (e) {
    lnState = prev;
    renderLineNotify();
    toast(`儲存失敗：${e.message}`, 'error');
  }
}

async function loadLineNotify() {
  if (!lnWired) {
    document.getElementById('ln-master')?.addEventListener('click', () => { if (lnState) patchLineNotify({ master: !lnState.master }); });
    document.getElementById('ln-all-on')?.addEventListener('click', () => {
      patchLineNotify({ items: Object.fromEntries(lnAllItemKeys().map((k) => [k, true])) });
    });
    document.getElementById('ln-all-off')?.addEventListener('click', () => {
      if (!lnState) return;
      if (!confirm(`確定關閉全部 ${lnAllItemKeys().length} 個項目？`)) return;
      patchLineNotify({ items: Object.fromEntries(lnAllItemKeys().map((k) => [k, false])) });
    });
    lnWired = true;
  }
  try {
    lnState = await api('/api/admin/line-notify');
    renderLineNotify();
  } catch (e) {
    const el = document.getElementById('ln-items');
    if (el) el.innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

// ── 本月推播額度（遊戲血條：20 格、每格 5%）──
let lqState = null;
let lqWired = false;
const LQ_DOW = ['日', '一', '二', '三', '四', '五', '六'];

// 'YYYY-MM-DDTHH:MM:SS'（伺服器台灣本地字串）→ 瀏覽器本地 Date
function lqParseLocal(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(s || '');
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

function lqResetText(resetAt) {
  const d = lqParseLocal(resetAt);
  if (!d) return '';
  const diffMs = d.getTime() - Date.now();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const prefix = `重置：${d.getMonth() + 1}/${d.getDate()}（週${LQ_DOW[d.getDay()]}）${hh}:${mm}`;
  if (diffMs <= 0) return `${prefix} · 已重置，請按「重新整理」`;
  const hours = Math.floor(diffMs / 3600000);
  const countdown = diffMs < 3600000 ? '不到 1 小時' : `還有 ${Math.floor(hours / 24)} 天 ${hours % 24} 小時`;
  return `${prefix} · ${countdown}`;
}

function renderLineQuota() {
  const el = document.getElementById('lq-body');
  const fetched = document.getElementById('lq-fetched');
  if (!el || !lqState) return;
  const q = lqState;
  if (fetched) fetched.textContent = q.fetchedAt ? `更新於 ${q.fetchedAt.slice(11, 16)}` : '';
  if (!q.configured) { el.innerHTML = '<p class="subtle">LINE 尚未設定（缺 channel access token）</p>'; return; }
  if (q.error) { el.innerHTML = `<p class="text-red-500">無法取得額度：${escapeHtml(q.error)}</p>`; return; }
  const resetLine = `<div class="lq-reset subtle text-sm">${escapeHtml(lqResetText(q.resetAt))} <span style="font-size:12px;">· LINE 以日本時間每月 1 日 00:00 重置</span></div>`;
  if (q.limitType === 'none') {
    el.innerHTML = `<p>本月無上限（未設定目標則數）</p><p class="subtle text-sm">已發 約 ${q.used} 則</p>${resetLine}`;
    return;
  }
  const tone = q.pct >= 50 ? '' : (q.pct >= 20 ? ' warn' : ' danger');
  let lit = Math.round(q.pct / 5);
  if (q.remaining > 0 && lit === 0) lit = 1;   // 還有剩就至少亮一格
  if (q.remaining === 0) lit = 0;
  const segs = Array.from({ length: 20 }, (_, i) => `<div class="lq-seg${i < lit ? ' on' + tone : ''}"></div>`).join('');
  const empty = q.remaining === 0;
  el.innerHTML = `
    <div class="lq-wrap">
      <div>
        <div class="lq-kicker">剩餘</div>
        <span class="lq-num${empty ? ' danger' : ''}">${q.remaining}</span><span class="lq-den">/ ${q.limit}</span>
        ${empty ? ' <span class="badge badge-cancelled">額度用完</span>' : ''}
      </div>
      <div class="lq-bar" role="progressbar" aria-valuenow="${q.remaining}" aria-valuemin="0" aria-valuemax="${q.limit}" aria-label="本月剩餘推播額度">${segs}</div>
    </div>
    <div class="subtle text-sm" style="margin-top:8px;">已發 約 ${q.used} 則 · LINE 統計為近似值</div>
    ${resetLine}`;
}

async function loadLineQuota() {
  const btn = document.getElementById('lq-refresh');
  if (!lqWired) {
    btn?.addEventListener('click', () => loadLineQuota());
    setInterval(() => {
      if (!lqState) return;
      const resetD = lqParseLocal(lqState.resetAt);
      if (resetD && resetD.getTime() <= Date.now()) { loadLineQuota(); return; }  // 已跨過重置時刻：重打 API 取新額度，resetAt 會前進到下個月，不會再進這支
      renderLineQuota();
    }, 60 * 1000);  // 倒數每分鐘重算，不重打 API（跨過重置時刻例外重打一次）
    lqWired = true;
  }
  if (btn) { btn.disabled = true; btn.textContent = '更新中…'; }
  try {
    lqState = await api('/api/admin/line-quota');
    renderLineQuota();
  } catch (e) {
    const el = document.getElementById('lq-body');
    if (el) el.innerHTML = `<p class="text-red-500">無法取得額度：${escapeHtml(e.message)}</p>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '重新整理'; }
  }
}

function ensureUserEditOverlay() {
  let ov = document.getElementById('user-edit-overlay');
  if (ov) return ov;
  ov = document.createElement('div');
  ov.id = 'user-edit-overlay';
  ov.className = 'overlay';
  ov.style.display = 'none';
  ov.innerHTML = `
    <div class="modal-panel" style="max-width:440px;position:relative;">
      <button id="ue-close" class="text-slate-400 hover:text-slate-700 text-xl leading-none" style="position:absolute;top:16px;right:18px;">✕</button>
      <h3 class="section-title" style="margin-bottom:16px;">編輯會員</h3>
      <div id="ue-body"></div>
    </div>`;
  document.body.appendChild(ov);
  ov.addEventListener('click', (e) => { if (e.target === ov) ov.style.display = 'none'; });
  ov.querySelector('#ue-close').addEventListener('click', () => { ov.style.display = 'none'; });
  return ov;
}

function openUserEditModal(id) {
  const u = allUsers.find(x => x.id === id);
  if (!u) return;
  const ov = ensureUserEditOverlay();
  const body = ov.querySelector('#ue-body');
  const archived = !!u.archived_at;
  const v = (x) => escapeHtml(x ?? '');
  const fld = (label, inner) => `<div class="mb-2"><label class="subtle" style="font-size:13px;display:block;margin-bottom:2px;">${label}</label>${inner}</div>`;
  // 角色 = 會員/教練；管理者為教練身上的權限標籤。自己那列唯讀（cannot_change_self）。
  const isSelf = u.id === user.id;
  const roleField = (() => {
    if (isSelf) {
      const label = u.is_admin ? '管理者（教練）' : (ROLE_LABEL[u.role] || u.role);
      return fld('角色', `<input class="form-input" value="${escapeHtml(label)}（不可變更自己）" disabled style="margin-bottom:0;" />`);
    }
    const opts = ['user', 'coach'].map(r => `<option value="${r}" ${u.role === r ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('');
    return fld('角色',
      `<select id="ue-role" class="form-select" style="margin-bottom:0;">${opts}</select>
       <label style="display:flex;align-items:center;gap:6px;margin-top:8px;font-size:13px;cursor:pointer;" class="subtle">
         <input id="ue-admin" type="checkbox" ${u.is_admin ? 'checked' : ''} ${u.role === 'coach' ? '' : 'disabled'} /> 管理者（可管理會員/教練與角色；僅教練可勾）
       </label>`);
  })();
  body.innerHTML = `
    ${fld('姓名', `<input id="ue-name" class="form-input" value="${v(u.name)}" style="margin-bottom:0;" />`)}
    ${fld('手機', `<input id="ue-phone" class="form-input" value="${v(u.phone)}" inputmode="numeric" style="margin-bottom:0;" />`)}
    ${fld('Email', `<input id="ue-email" type="email" class="form-input" value="${v(u.email)}" style="margin-bottom:0;" />`)}
    ${fld('生日', `<input id="ue-birthday" type="date" class="form-input" value="${v(u.birthday)}" style="margin-bottom:0;" />`)}
    ${roleField}
    <div class="flex items-center justify-between gap-2" style="margin-top:14px;">
      <button id="ue-save" class="btn btn-primary btn-sm">儲存</button>
      ${archived
        ? '<button id="ue-restore" class="btn btn-ghost btn-sm">還原</button>'
        : '<button id="ue-archive" class="btn btn-danger btn-sm">封存此會員</button>'}
    </div>
    ${archived ? '<p class="subtle" style="font-size:12px;margin-top:10px;">此會員已封存（僅後台列表隱藏；本人前台仍可查詢，下次同電話預約會自動還原）。</p>' : ''}
    <div id="ue-packages" style="margin-top:16px;border-top:1px solid #e2e8f0;padding-top:12px;"></div>`;
  ov.style.display = 'grid';
  renderMemberPackages(id, body.querySelector('#ue-packages'));

  // 管理者標籤只在角色=教練時可勾；切回會員時自動取消勾選並禁用。
  const roleSel = body.querySelector('#ue-role');
  const adminChk = body.querySelector('#ue-admin');
  if (roleSel && adminChk) {
    roleSel.addEventListener('change', () => {
      if (roleSel.value === 'coach') { adminChk.disabled = false; }
      else { adminChk.checked = false; adminChk.disabled = true; }
    });
  }

  body.querySelector('#ue-save').addEventListener('click', async () => {
    const payload = {
      name: body.querySelector('#ue-name').value,
      phone: body.querySelector('#ue-phone').value,
      email: body.querySelector('#ue-email').value,
      birthday: body.querySelector('#ue-birthday').value,
    };
    const newRole = roleSel ? roleSel.value : null;
    const newAdmin = newRole === 'coach' && !!adminChk?.checked;
    const msgs = {
      email_taken: 'Email 已被其他會員使用',
      phone_taken: '手機已被其他會員使用',
      invalid_phone: '手機格式錯誤（8–15 碼數字）',
      missing_name: '姓名必填',
      email_required: '此帳號以 Email 登入，不可清空 Email',
      cannot_change_self: '不能變更自己的角色或權限',
      last_admin: '需至少保留一位管理者',
      invalid_role: '無效的角色',
    };
    try {
      await api(`/api/admin/users/${id}`, { method: 'PATCH', body: payload });
      if (roleSel && (newRole !== u.role || newAdmin !== !!u.is_admin)) {
        await api(`/api/admin/users/${id}/role`, { method: 'PATCH', body: { role: newRole, is_admin: newAdmin } });
      }
      toast('已更新會員資料', 'success');
      ov.style.display = 'none';
      await loadUsers();
    } catch (e) {
      toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
    }
  });

  const archiveBtn = body.querySelector('#ue-archive');
  if (archiveBtn) archiveBtn.addEventListener('click', async () => {
    if (!confirm(`確定封存「${u.name}」？封存後不會出現在會員列表（本人前台仍可查詢；下次同電話預約會自動還原）。`)) return;
    try {
      await api(`/api/admin/users/${id}/archive`, { method: 'POST' });
      toast('已封存', 'success');
      ov.style.display = 'none';
      await loadUsers();
    } catch (e) {
      const msgs = { cannot_archive_self: '不能封存自己' };
      toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
    }
  });

  const restoreBtn = body.querySelector('#ue-restore');
  if (restoreBtn) restoreBtn.addEventListener('click', async () => {
    try {
      await api(`/api/admin/users/${id}/restore`, { method: 'POST' });
      toast('已還原', 'success');
      ov.style.display = 'none';
      await loadUsers();
    } catch (e) { toast(`失敗：${e.message}`, 'error'); }
  });
}

const PKG_TYPE_LABEL = { '1on1': '一對一', '1on2': '一對二' };

let adminDiscountCodesCache = null; // [{code,discount_type,discount_value}]
async function getDiscountCodes() {
  if (adminDiscountCodesCache) return adminDiscountCodesCache;
  try { adminDiscountCodesCache = await api('/api/coach/discount-codes'); } catch { adminDiscountCodesCache = []; }
  return adminDiscountCodesCache;
}
// 折扣型態文案（列表徽章／下拉共用）
const DC_TYPE_BADGE = { percent: 'confirmed', fixed: 'waitlisted', fixed_price: 'pending' };
function discountTypeText(c) {
  if (c.discount_type === 'percent') return `減 ${c.discount_value}%`;
  if (c.discount_type === 'fixed_price') return `每堂 $${c.discount_value}`;
  return `減 $${c.discount_value}`;
}
function discountOptionText(c) {
  if (c.discount_type === 'percent') return `${c.discount_value}% 折扣`;
  if (c.discount_type === 'fixed_price') return `每堂 $${c.discount_value}`;
  return `折抵 $${c.discount_value}`;
}
function discountOptionsHtml(codes) {
  return '<option value="">不使用折扣碼</option>' +
    codes.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.code)} — ${discountOptionText(c)}</option>`).join('');
}

async function renderMemberPackages(memberId, mountEl) {
  if (!mountEl) return;
  mountEl.innerHTML = '<p class="subtle" style="font-size:12px;">載入方案中…</p>';
  // 方案與啟用中的套裝同時請求；套裝取不到一律當空的（不擋開方案、不跳錯誤）
  const plansReq = api('/api/coach/package-plans')
    .then((r) => (Array.isArray(r?.plans) ? r.plans : []), () => []);
  let pkgs = [];
  try { pkgs = await api(`/api/coach/packages?memberId=${memberId}&includeArchived=1`); }
  catch { mountEl.innerHTML = '<p class="subtle" style="font-size:12px;color:var(--err-fg);">方案載入失敗</p>'; return; }
  const plans = await plansReq;
  const usePlans = plans.length > 0;

  pkgs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id);   // 購買時間新→舊（只在這裡排；教練端下拉沿用後端順序）
  const rowHtml = pkgs.map(p => {
    const arch = !!p.archived_at;
    const badge = arch ? '<span class="badge badge-cancelled" style="font-size:10px;">已作廢</span>'
      : p.is_valid ? '<span class="badge" style="font-size:10px;background:#dcfce7;color:#166534;">有效</span>'
      : '<span class="badge" style="font-size:10px;background:#fef9c3;color:#854d0e;">已失效</span>';
    const exp = p.expires_at ? `到期 ${escapeHtml(String(p.expires_at).replace(/-/g, '/'))}` : '永久';
    const unit = p.amount != null ? Math.round(p.amount / p.total_sessions) : null;
    const money = unit != null ? `單價 NT$${unit.toLocaleString('zh-TW')}（總額 NT$${Number(p.amount).toLocaleString('zh-TW')}）` : '無單價';
    const buy = String(p.created_at || '');   // 本地時間字串 YYYY-MM-DDTHH:MM:SS，直接切片不轉時區
    if (p.source === 'online' && p.single) {
      // 線上單堂卡：一堂的方案，顯示上課時間、教練、金額與付款狀態（不出現「調整」「還原」）
      const sg = p.single;
      const stMap = {
        booked: '<span class="badge" style="font-size:10px;background:#dcfce7;color:#166534;">已預約</span>',
        done: '<span class="badge" style="font-size:10px;">已上完</span>',
        credit: '<span class="badge" style="font-size:10px;background:#fef9c3;color:#854d0e;">保留 1 堂</span>',
        cancelled: '<span class="badge badge-cancelled" style="font-size:10px;">已取消</span>',
        void: '<span class="badge badge-cancelled" style="font-size:10px;">已作廢</span>',
      };
      const stBadge = stMap[sg.state] || '';
      const when = sg.booking_id
        ? `上課 ${escapeHtml(String(sg.start_at || '').slice(0, 10).replace(/-/g, '/'))} ${escapeHtml(String(sg.start_at || '').slice(11, 16))}・${escapeHtml(sg.coach_name || '')}`
        : '預約已改到其他方案';
      const payMap = { pending: '待核對', paid: '已核對', refunded: '已退款' };
      const amt = sg.amount != null ? `NT$${Number(sg.amount).toLocaleString('zh-TW')}` : '無金額';
      const canRefund = sg.refundable_booking_id != null;
      return `<div class="pkg-row${arch ? ' is-arch' : ''}">
      <div class="pkg-buy"><span class="pkg-buy-ymd">${escapeHtml(buy.slice(0, 10).replace(/-/g, '/'))}</span><span class="pkg-buy-hm">${escapeHtml(buy.slice(11, 16))} 購買</span></div>
      <div class="pkg-body">
        <div class="pkg-head"><strong>${PKG_TYPE_LABEL[p.session_type] || escapeHtml(p.session_type)}</strong><span class="badge" style="font-size:10px;">線上單堂</span>${stBadge}</div>
        <div class="pkg-stats">${when}</div>
        <div class="pkg-meta">${amt} · ${escapeHtml(payMap[sg.pay_status] || '')}</div>
        <div class="pkg-acts">
          ${arch ? '' : `<button class="btn btn-ghost btn-sm" data-act="unitprice" data-single="1" data-id="${p.id}" data-unit="${sg.amount != null ? escapeHtml(String(sg.amount)) : ''}">改單價</button>`}
          ${canRefund ? `<button class="btn btn-ghost btn-sm" data-act="refund" data-id="${p.id}" data-booking="${escapeHtml(String(sg.refundable_booking_id))}" data-amount="${sg.amount != null ? escapeHtml(String(sg.amount)) : ''}" data-state="${escapeHtml(sg.state)}">退款</button>` : ''}
          ${sg.state === 'credit' ? `<button class="btn btn-danger btn-sm" data-act="archive" data-single="1" data-id="${p.id}">作廢</button>` : ''}
        </div>
      </div>
    </div>`;
    }
    return `<div class="pkg-row${arch ? ' is-arch' : ''}">
      <div class="pkg-buy"><span class="pkg-buy-ymd">${escapeHtml(buy.slice(0, 10).replace(/-/g, '/'))}</span><span class="pkg-buy-hm">${escapeHtml(buy.slice(11, 16))} 購買</span></div>
      <div class="pkg-body">
        <div class="pkg-head"><strong>${PKG_TYPE_LABEL[p.session_type] || escapeHtml(p.session_type)}</strong>${badge}</div>
        <div class="pkg-stats">已上完 ${p.completed_sessions}・已約 ${p.upcoming_sessions}・未登錄 ${p.remaining_sessions}／共 ${p.total_sessions} 堂</div>
        <div class="pkg-meta">${exp} · ${money}</div>
        <div class="pkg-acts">
          <button class="btn btn-ghost btn-sm" data-act="adjust" data-id="${p.id}" data-total="${escapeHtml(String(p.total_sessions))}" data-remaining="${escapeHtml(String(p.remaining_sessions))}">調整</button>
          ${arch ? '' : `<button class="btn btn-ghost btn-sm" data-act="unitprice" data-id="${p.id}" data-unit="${unit != null ? unit : ''}">改單價</button>`}
          ${arch
            ? `<button class="btn btn-ghost btn-sm" data-act="restore" data-id="${p.id}">還原</button>`
            : `<button class="btn btn-danger btn-sm" data-act="archive" data-id="${p.id}">作廢</button>`}
        </div>
      </div>
    </div>`;
  }).join('') || '<p class="subtle" style="font-size:12px;">尚無方案</p>';

  mountEl.innerHTML = `
    <div style="font-weight:600;font-size:13px;margin-bottom:6px;">方案（套餐）</div>
    <div id="pkg-list">${rowHtml}</div>
    <details style="margin-top:8px;">
      <summary style="font-size:13px;cursor:pointer;color:#0284c7;">＋ 新增方案</summary>
${usePlans ? `      <div id="pkg-picker" style="margin-top:8px;"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;">
        <input id="pkg-expiry" class="form-input" type="date" style="margin:0;" />
        <select id="pkg-discount" class="form-select" style="margin:0;"></select>
      </div>
      <input id="pkg-note" class="form-input" placeholder="備註（可空）" style="margin:6px 0 0;" />
      <button id="pkg-create" class="btn btn-primary btn-sm" style="margin-top:8px;">建立方案</button>` : `      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px;">
        <select id="pkg-type" class="form-select" style="margin:0;"><option value="1on1">一對一</option><option value="1on2">一對二</option></select>
        <input id="pkg-total" class="form-input" type="number" min="1" placeholder="堂數" style="margin:0;" />
        <input id="pkg-unit" class="form-input" type="number" min="0" placeholder="每堂單價（可空）" style="margin:0;" />
        <input id="pkg-expiry" class="form-input" type="date" style="margin:0;" />
      </div>
      <input id="pkg-note" class="form-input" placeholder="備註（可空）" style="margin:6px 0 0;" />
      <select id="pkg-discount" class="form-select" style="margin:6px 0 0;"></select>
      <div id="pkg-calc" class="subtle" style="font-size:11px;margin-top:4px;"></div>
      <button id="pkg-create" class="btn btn-primary btn-sm" style="margin-top:8px;">建立方案</button>`}
    </details>`;

  getDiscountCodes().then(codes => { const el = mountEl.querySelector('#pkg-discount'); if (el) el.innerHTML = discountOptionsHtml(codes); });

  // 選法（有啟用中的套裝）：掛進容器；折扣碼改變時重畫試算
  let picker = null;
  if (usePlans) {
    const dsel = mountEl.querySelector('#pkg-discount');
    picker = mountPlanPicker(mountEl.querySelector('#pkg-picker'), {
      plans, hasDiscount: () => !!dsel?.value, onChange: () => {},
    });
    if (dsel) dsel.onchange = () => picker.refresh();
  }

  const pkgCalc = () => {
    const t = Number(mountEl.querySelector('#pkg-total').value);
    const u = mountEl.querySelector('#pkg-unit').value;
    const el = mountEl.querySelector('#pkg-calc');
    if (!el) return;
    if (u === '' || !Number.isInteger(t) || t <= 0) { el.textContent = u === '' ? '未填單價 → 建立為「無單價」方案' : ''; return; }
    const total = Number(u) * t;
    const disc = mountEl.querySelector('#pkg-discount')?.value;
    el.textContent = `${t} 堂 × NT$${Number(u).toLocaleString('zh-TW')} ＝ 總額 NT$${total.toLocaleString('zh-TW')}${disc ? '（套用折扣碼後以折後總額入帳）' : ''}`;
  };
  if (!usePlans) {
  ['pkg-total', 'pkg-unit'].forEach(id => { const elm = mountEl.querySelector(`#${id}`); if (elm) elm.oninput = pkgCalc; });
  const pkgDsel = mountEl.querySelector('#pkg-discount'); if (pkgDsel) pkgDsel.onchange = pkgCalc;
  pkgCalc();
  }

  // 建立
  mountEl.querySelector('#pkg-create')?.addEventListener('click', async (ev) => {
    const createBtn = ev.currentTarget;
    if (usePlans) {
      const sel = picker.selection();
      if (!sel.ok) { toast(sel.message, 'error'); return; }
      createBtn.disabled = true;
      try {
        await api('/api/coach/packages', { method: 'POST', body: {
          memberId, ...packageFields(sel),
          expiresAt: mountEl.querySelector('#pkg-expiry').value || null,
          note: mountEl.querySelector('#pkg-note').value || null,
          discountCode: mountEl.querySelector('#pkg-discount')?.value || null,
        }});
        toast('方案已建立', 'success');
        renderMemberPackages(memberId, mountEl);
      } catch (e) {
        if (e.data?.error === 'plan_price_changed' || e.data?.error === 'plan_not_available') {
          toast('套裝剛更新過，請重新選擇', 'error');
          let fresh = [];
          try { const r = await api('/api/coach/package-plans'); fresh = Array.isArray(r?.plans) ? r.plans : []; } catch { fresh = []; }
          if (fresh.length) picker.setPlans(fresh);
          else { await renderMemberPackages(memberId, mountEl); const d = mountEl.querySelector('details'); if (d) d.open = true; return; }   // 沒有啟用中的套裝了 → 整個重畫成舊表單
        } else {
          const msgs = { invalid_total: '堂數不正確', invalid_amount: '金額不正確', invalid_expires_at: '到期日格式錯', invalid_session_type: '類型不正確' };
          toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
        }
      } finally { createBtn.disabled = false; }
      return;
    }
    const total = Number(mountEl.querySelector('#pkg-total').value);
    if (!Number.isInteger(total) || total <= 0) { toast('請填正確堂數', 'error'); return; }
    const unitRaw = mountEl.querySelector('#pkg-unit').value;
    if (unitRaw !== '' && (!Number.isInteger(Number(unitRaw)) || Number(unitRaw) < 0)) { toast('單價需為 0 以上整數', 'error'); return; }
    const expiry = mountEl.querySelector('#pkg-expiry').value;
    createBtn.disabled = true;
    try {
      await api('/api/coach/packages', { method: 'POST', body: {
        memberId, sessionType: mountEl.querySelector('#pkg-type').value, totalSessions: total,
        amount: unitRaw === '' ? null : Number(unitRaw) * total,
        expiresAt: expiry || null, note: mountEl.querySelector('#pkg-note').value || null,
        discountCode: mountEl.querySelector('#pkg-discount')?.value || null,
      }});
      toast('方案已建立', 'success');
      renderMemberPackages(memberId, mountEl);
    } catch (e) {
      const msgs = { invalid_total: '堂數不正確', invalid_amount: '金額不正確', invalid_expires_at: '到期日格式錯', invalid_session_type: '類型不正確' };
      toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
    } finally { createBtn.disabled = false; }
  });

  // 調整 / 作廢 / 還原
  mountEl.querySelector('#pkg-list')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    try {
      if (act === 'adjust') {
        const total = Number(btn.dataset.total);
        const cur = Number(btn.dataset.remaining);
        const input = prompt(`調整剩餘堂數（0–${total}）`, String(cur));
        if (input == null) return;
        const r = Number(input);
        if (!Number.isInteger(r) || r < 0 || r > total) { toast('堂數需為 0–' + total, 'error'); return; }
        await api(`/api/coach/packages/${id}`, { method: 'PATCH', body: { remaining: r } });
        toast('已調整剩餘堂數', 'success');
      } else if (act === 'archive') {
        const archMsg = btn.dataset.single === '1'
          ? '作廢這 1 堂？作廢＝不退款，這 1 堂失效；不會通知客人，之後也不能再對這張方案退款。要退錢請改按「退款」。'
          : '確定作廢此方案？此方案名下所有未取消的預約將一併取消（不可復原），剩餘堂數保留紀錄。';
        if (!confirm(archMsg)) return;
        const r = await api(`/api/coach/packages/${id}/archive`, { method: 'POST' });
        toast(r.cancelledBookingIds?.length ? `已作廢，連動取消 ${r.cancelledBookingIds.length} 筆預約` : '已作廢', 'success');
      } else if (act === 'refund') {
        const amtTxt = btn.dataset.amount !== '' ? `NT$${Number(btn.dataset.amount).toLocaleString('zh-TW')}` : '這堂款項';
        const cancelNote = (btn.dataset.state === 'booked' || btn.dataset.state === 'done') ? '這堂預約會一併取消、時段釋出。' : '';
        if (!confirm(`退款 ${amtTxt}？${cancelNote}會記錄退款時間並通知客人；實際退款請自行匯回。退款後這張單堂方案就結束，不能再改約。`)) return;
        await api(`/api/admin/bookings/${btn.dataset.booking}/refund`, { method: 'POST' });
        toast('已標記退款，已通知客人', 'success');
      } else if (act === 'restore') {
        await api(`/api/coach/packages/${id}/restore`, { method: 'POST' });
        toast('已還原', 'success');
      } else if (act === 'unitprice') {
        const cur = btn.dataset.unit;
        const v = prompt(`新的每堂單價（目前 ${cur !== '' ? 'NT$' + cur : '無單價'}）：`, cur);
        if (v == null || String(v).trim() === '') return;   // 取消或清空 → 中止（避免空值被 Number('')=0 靜默定價為 0 元）
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) { toast('單價需為 0 以上整數', 'error'); return; }
        const upMsg = btn.dataset.single === '1'
          ? `確定將這堂的金額改為 NT$${n}？原本的折扣會一併清除，薪資將依新金額計算。`
          : `確定將單價改為 NT$${n}？此方案所有已登錄堂（含已上完）的單價會一併修正，薪資將依新單價計算。`;
        if (!confirm(upMsg)) return;
        const r = await api(`/api/coach/packages/${id}/unit-price`, { method: 'PATCH', body: { unitPrice: n } });
        toast(`已修正單價並回寫 ${r.rewrittenBookings} 堂`, 'success');
        renderMemberPackages(memberId, mountEl);
        return;
      }
      renderMemberPackages(memberId, mountEl);
    } catch (e) {
      const msgs = {
        invalid_remaining: '剩餘堂數超出範圍', package_not_found: '找不到方案',
        online_single_readonly: '線上單堂方案不能調整堂數或還原',
        has_active_booking: '這堂還有未取消的預約，請先取消預約',
        package_closed: '這堂已經退款或已作廢',
        credit_in_use: '這堂已經改約，請對改約後的那一堂退款',
        not_paid: '這堂尚未核對收款', already_refunded: '這堂已退款過',
      };
      toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
    }
  });
}

// --- Categories ---
let categoriesCache = [];

// --- Coaches (for template form select) ---
let coachesCache = [];
async function loadCoachesForForm() {
  const sel = document.getElementById('tpl-coach-select');
  try {
    coachesCache = await api('/api/admin/coaches');
    if (sel) {
      const current = sel.value;
      sel.innerHTML = '<option value="">— 請選擇授課教練 —</option>' +
        coachesCache.map(c => `<option value="${c.id}">${escapeHtml(c.display_name)}</option>`).join('');
      if (current) sel.value = current;
    }
  } catch (e) {
    // 教練清單載入失敗不阻斷後台其他功能
    console.error('load coaches for form failed', e);
  }
}

async function loadCategories() {
  const el = document.getElementById('categories-table');
  try {
    categoriesCache = await api('/api/admin/categories');
    // Populate template form select
    const sel = document.getElementById('tpl-name-select');
    if (sel) {
      const current = sel.value;
      sel.innerHTML = '<option value="">— 從下方分類中選擇 —</option>' +
        categoriesCache.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join('');
      if (current && categoriesCache.some(c => c.name === current)) sel.value = current;
    }

    if (!categoriesCache.length) {
      el.innerHTML = '<div class="p-6 subtle text-center">尚無分類，點「＋ 新增分類」</div>';
      return;
    }

    el.innerHTML = `
      <table class="data-table">
        <thead><tr>
          <th style="width:60px;">排序</th>
          <th>名稱</th>
          <th>說明</th>
          <th style="width:160px;">操作</th>
        </tr></thead>
        <tbody>
          ${categoriesCache.map(c => `
            <tr>
              <td data-label="排序" class="subtle cell-id">#${c.sort_order}</td>
              <td data-label="名稱" class="cell-name"><span class="font-medium">${escapeHtml(c.name)}</span></td>
              <td data-label="說明" class="subtle cell-span">${escapeHtml(c.description || '—')}</td>
              <td data-label="操作" class="cell-span">
                <div class="row-actions">
                  <button class="btn btn-ghost btn-sm cat-edit" data-id="${c.id}">編輯</button>
                  <button class="btn btn-danger btn-sm cat-del" data-id="${c.id}">刪除</button>
                </div>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>`;

    el.querySelectorAll('.cat-edit').forEach(b => b.addEventListener('click', () => editCategory(Number(b.dataset.id))));
    el.querySelectorAll('.cat-del').forEach(b => b.addEventListener('click', () => deleteCategory(Number(b.dataset.id))));
  } catch (e) {
    el.innerHTML = `<div class="p-6 text-red-500">${escapeHtml(e.message)}</div>`;
  }
}

async function newCategory() {
  const name = prompt('分類名稱（例：重量訓練、TRX、HIIT）');
  if (!name || !name.trim()) return;
  const description = prompt('說明（可留空）') || '';
  try {
    await api('/api/admin/categories', { method: 'POST', body: { name: name.trim(), description } });
    toast(`已新增：${name.trim()}`, 'success');
    loadCategories();
  } catch (e) {
    const msgs = { name_exists: '此名稱已存在', missing_name: '名稱不能為空' };
    toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
  }
}

async function editCategory(id) {
  const c = categoriesCache.find(x => x.id === id);
  if (!c) return;
  const name = prompt('分類名稱', c.name);
  if (name === null) return;
  const description = prompt('說明', c.description || '') ?? c.description;
  const sort_order = prompt('排序（數字越小越前）', String(c.sort_order)) ?? c.sort_order;
  try {
    await api(`/api/admin/categories/${id}`, { method: 'PATCH', body: { name, description, sort_order } });
    toast('已更新', 'success');
    loadCategories();
  } catch (e) {
    const msgs = { name_exists: '此名稱已存在' };
    toast(msgs[e.data?.error] || `失敗：${e.message}`, 'error');
  }
}

async function deleteCategory(id) {
  const c = categoriesCache.find(x => x.id === id);
  if (!c) return;
  if (!confirm(`確定刪除分類「${c.name}」？\n\n既有課程範本不受影響，但此名稱會從下拉選單消失。`)) return;
  try {
    await api(`/api/admin/categories/${id}`, { method: 'DELETE' });
    toast('已刪除', 'success');
    loadCategories();
  } catch (e) {
    toast(`失敗：${e.message}`, 'error');
  }
}

document.getElementById('new-cat-btn').addEventListener('click', newCategory);

// --- Coach management ---
// Google 日曆 24 色盤（與後端 coachService.COACH_COLORS 一致；順序＝色卡排版）
const COACH_COLORS = [
  '#AD1457', '#D81B60', '#E67C73', '#D50000', '#F4511E', '#EF6C00', '#F09300', '#F6BF26',
  '#E4C441', '#C0CA33', '#7CB342', '#0B8043', '#33B679', '#009688', '#039BE5', '#4285F4',
  '#7986CB', '#3F51B5', '#B39DDB', '#9E69AF', '#8E24AA', '#795548', '#616161', '#A79B8E',
];
async function loadCoachMgmt() {
  const coaches = await api('/api/admin/coaches');
  const wrap = document.getElementById('coach-mgmt-list');
  wrap.innerHTML = '';
  if (coaches.length === 0) {
    wrap.innerHTML = `
      <div class="empty-state">
        ${ICO.dumbbell.replace('nk-ico', 'nk-empty-ico')}
        <p>尚無教練</p>
        <p class="subtle text-sm">請於下方建立教練帳號</p>
      </div>`;
  }
  const { visible, rest } = limitSlice('coaches', coaches);
  for (const c of visible) {
    const row = document.createElement('div');
    row.className = 'a-row';
    row.innerHTML = `
      <div class="a-row-main">
        <div class="a-row-title">
          <button data-id="${c.id}" class="coach-color-dot${c.color ? '' : ' coach-color-none'}" title="行事曆顏色"
                  style="${c.color ? `background:${escapeHtml(c.color)};` : ''}"></button>
          <span class="font-semibold">${escapeHtml(c.display_name)}</span>
          ${c.is_active ? '<span class="badge badge-open">啟用中</span>' : '<span class="badge badge-waitlisted">待啟用</span>'}
        </div>
        <div class="a-row-sub text-xs text-slate-500">${escapeHtml(c.user_email)} · ${escapeHtml(c.specialty || '')}</div>
      </div>
      <div class="a-row-actions">
        <button data-id="${c.id}" data-active="${c.is_active}" class="btn btn-ghost btn-sm toggle-active">${c.is_active ? '停用' : '啟用'}</button>
        <button data-id="${c.id}" class="btn btn-danger btn-sm demote-btn">降為一般用戶</button>
      </div>
    `;
    wrap.appendChild(row);
    const panel = document.createElement('div');
    panel.className = 'coach-color-panel hidden';
    panel.dataset.for = c.id;
    panel.innerHTML = `
      <div class="coach-color-grid">
        ${COACH_COLORS.map(col => `<button class="coach-color-opt${c.color === col ? ' is-current' : ''}" data-id="${c.id}" data-color="${col}" style="background:${col};" title="${col}">${c.color === col ? '✓' : ''}</button>`).join('')}
      </div>
      <button class="btn btn-ghost btn-sm coach-color-default" data-id="${c.id}">預設（不指定）</button>`;
    wrap.appendChild(panel);
  }
  wrap.insertAdjacentHTML('beforeend', moreButtonHtml('coaches', rest));
  bindLoadMore(wrap, () => loadCoachMgmt());
  wrap.querySelectorAll('.toggle-active').forEach(b => b.addEventListener('click', async () => {
    await api(`/api/admin/coaches/${b.dataset.id}`, { method: 'PATCH', body: { is_active: b.dataset.active === '0' || b.dataset.active === 'false' ? 1 : 0 } });
    loadCoachMgmt();
  }));
  wrap.querySelectorAll('.demote-btn').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('確定降為一般用戶？此教練會從教練管理清單移除；歷史預約保留，但不再出現在客人端。')) return;
    try {
      await api(`/api/admin/coaches/${b.dataset.id}`, { method: 'DELETE' });
      loadCoachMgmt();
    } catch (e) {
      toast(e.data?.error === 'cannot_change_self' ? '不能把自己降為一般用戶' : `失敗：${e.message}`, 'error');
    }
  }));
  wrap.querySelectorAll('.coach-color-dot').forEach(b => b.addEventListener('click', () => {
    const p = wrap.querySelector(`.coach-color-panel[data-for="${b.dataset.id}"]`);
    const wasHidden = p.classList.contains('hidden');
    wrap.querySelectorAll('.coach-color-panel').forEach(x => x.classList.add('hidden'));
    if (wasHidden) p.classList.remove('hidden');
  }));
  const setCoachColor = async (id, color) => {
    await api(`/api/admin/coaches/${id}`, { method: 'PATCH', body: { color } });
    toast('顏色已更新', 'success');
    loadCoachMgmt();
  };
  wrap.querySelectorAll('.coach-color-opt').forEach(b => b.addEventListener('click', () => setCoachColor(b.dataset.id, b.dataset.color)));
  wrap.querySelectorAll('.coach-color-default').forEach(b => b.addEventListener('click', () => setCoachColor(b.dataset.id, null)));
}

// --- Create coach account form ---
document.getElementById('create-coach-account-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const errBox = document.getElementById('create-coach-account-error');
  const btn = document.getElementById('create-coach-account-btn');
  errBox.classList.add('hidden');
  errBox.textContent = '';
  btn.disabled = true;
  const origText = btn.textContent;
  btn.textContent = '建立中…';

  const data = Object.fromEntries(new FormData(form).entries());
  try {
    await api('/api/admin/coaches/account', { method: 'POST', body: { email: data.email, password: data.password, name: data.name } });
    toast('教練帳號已建立，請於下方啟用', 'success');
    form.reset();
    loadCoachMgmt();
  } catch (err) {
    const errorMsgs = {
      email_exists: '此 Email 已被使用',
      invalid_email: 'Email 格式不正確',
      password_too_short: '密碼至少需要 8 個字元',
      missing_name: '請輸入姓名',
    };
    const code = err.data?.error;
    const msg = errorMsgs[code] || `建立失敗：${err.message}`;
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
    toast(msg, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = origText;
  }
});

// --- Pending bank-transfer orders（團課訂單 + 教練課預約 合併清單） ---
let pendingCache = [];
async function loadPendingOrders() {
  const container = document.getElementById('pending-orders-list');
  if (!container) return;
  container.innerHTML = '<div class="p-6 subtle text-center">載入中…</div>';
  try {
    const [orders, bookings] = await Promise.all([
      api('/api/admin/group-orders'),
      api('/api/admin/bookings/pending'),
    ]);
    pendingCache = [
      ...orders.map(o => ({ kind: 'order', created_at: o.created_at, o })),
      ...bookings.map(b => ({ kind: b.group ? 'booking_group' : 'booking', created_at: b.created_at, b })),
    ].sort((a, c) => (a.created_at < c.created_at ? 1 : -1)); // 新→舊
    renderPendingOrders();
  } catch (e) {
    container.innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

function renderPendingOrders() {
  const container = document.getElementById('pending-orders-list');
  if (!container) return;
  if (!pendingCache.length) {
    container.innerHTML = `
      <div class="empty-state">
        ${ICO.check.replace('nk-ico', 'nk-empty-ico')}
        <p>目前沒有待核對的匯款</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('pending', pendingCache);
  container.innerHTML = visible.map(it =>
    it.kind === 'order' ? orderCardHtml(it.o)
    : it.kind === 'booking_group' ? pendingBookingGroupCardHtml(it.b)
    : pendingBookingCardHtml(it.b)).join('') + moreButtonHtml('pending', rest);
  bindPendingHandlers(container);
  bindLoadMore(container, () => renderPendingOrders());
}

function orderCardHtml(o) {
  // 同名課程分組顯示（API 已按 課程名→日期 排序）：課名一行、底下列各場日期
  const groups = [];
  for (const s of o.sessions) {
    const last = groups[groups.length - 1];
    if (last && last.name === s.course_name) last.items.push(s);
    else groups.push({ name: s.course_name, items: [s] });
  }
  const sessionRows = groups.length
    ? groups.map(g => `
        <li class="subtle text-xs">
          <span class="font-medium" style="color:var(--ink-soft, #475569);">${escapeHtml(g.name)}</span>
          <ul class="list-none space-y-0.5" style="padding-left:14px;">
            ${g.items.map(s => `<li>${escapeHtml(fmtDate(s.start_at))}${s.status === 'waitlisted' ? ' <span style="color:#a16207;">（候補，遞補後另收款）</span>' : ''}</li>`).join('')}
          </ul>
        </li>`).join('')
    : '<li class="subtle text-xs">（無場次）</li>';
  return `
    <article class="a-row">
      <div class="a-row-main">
        <div class="a-row-title">
          <h3 class="card-title">${escapeHtml(o.customer_name)}</h3>
          <span class="badge badge-confirmed">團課</span>
          <span class="badge badge-waitlisted">待核對</span>
          ${o.overdue ? '<span class="badge badge-cancelled">已逾期</span>' : ''}
        </div>
        <div class="a-row-sub">
          <div class="meta mb-2">
            <span class="meta-item">${ICO.phone} ${escapeHtml(o.customer_phone)}</span>
            <span class="meta-item">${ICO.cash} NT$${Number(o.total_amount).toLocaleString()}</span>
            <span class="meta-item">${ICO.clock} 到期 ${escapeHtml(fmtDate(o.expires_at))}</span>
          </div>
          <ul class="list-disc list-inside space-y-0.5">${sessionRows}</ul>
        </div>
      </div>
      <div class="a-row-actions">
        <button data-id="${o.id}" class="confirm-order-btn btn btn-primary btn-sm">已收款</button>
        <button data-id="${o.id}" class="cancel-order-btn btn btn-danger btn-sm">取消訂單</button>
      </div>
    </article>`;
}

// 循環教練課：同一次送出的多堂集中一張卡（已收款/取消為整批操作）
function pendingBookingGroupCardHtml(g) {
  const label = g.session_type === '1on2' ? '1對2' : '1對1';
  const rows = g.sessions.map(s =>
    `<li class="subtle text-xs">${escapeHtml(fmtDate(s.start_at))}${s.final_amount != null ? `　$${Number(s.final_amount).toLocaleString()}` : ''}</li>`).join('');
  return `
    <article class="a-row">
      <div class="a-row-main">
        <div class="a-row-title">
          <h3 class="card-title">${escapeHtml(g.member_name)}${g.companion_name ? '＋' + escapeHtml(g.companion_name) : ''}</h3>
          <span class="badge badge-completed">教練課 ×${g.sessions.length} 堂</span>
          <span class="badge badge-waitlisted">待核對</span>
        </div>
        <div class="a-row-sub">
          <div class="meta mb-2">
            <span class="meta-item">${ICO.phone} ${escapeHtml(g.member_phone || '')}</span>
            <span class="meta-item">${ICO.cash} 合計 NT$${Number(g.total_amount).toLocaleString()}${g.discount_code ? `（折扣碼 ${escapeHtml(g.discount_code)}）` : ''}</span>
            <span class="meta-item">${ICO.dumbbell} ${escapeHtml(g.coach_display_name)}（${label}）</span>
          </div>
          <ul class="list-disc list-inside space-y-0.5">${rows}</ul>
        </div>
      </div>
      <div class="a-row-actions">
        <button data-group="${g.group_id}" class="confirm-booking-group-btn btn btn-primary btn-sm">已收款</button>
        <button data-group="${g.group_id}" class="cancel-booking-group-btn btn btn-danger btn-sm">取消預約</button>
      </div>
    </article>`;
}

function pendingBookingCardHtml(b) {
  const label = b.session_type === '1on2' ? '1對2' : '1對1';
  const amount = b.final_amount != null
    ? `NT$${Number(b.final_amount).toLocaleString()}${b.discount_code ? `（折扣碼 ${escapeHtml(b.discount_code)}）` : ''}`
    : '—';
  return `
    <article class="a-row">
      <div class="a-row-main">
        <div class="a-row-title">
          <h3 class="card-title">${escapeHtml(b.member_name)}${b.companion_name ? '＋' + escapeHtml(b.companion_name) : ''}</h3>
          <span class="badge badge-completed">教練課</span>
          <span class="badge badge-waitlisted">待核對</span>
        </div>
        <div class="a-row-sub">
          <div class="meta">
            <span class="meta-item">${ICO.phone} ${escapeHtml(b.member_phone || '')}</span>
            <span class="meta-item">${ICO.cash} ${amount}</span>
            <span class="meta-item">${ICO.dumbbell} ${escapeHtml(b.coach_display_name)}（${label}）</span>
            <span class="meta-item">${ICO.clock} ${escapeHtml(fmtDate(b.start_at))}</span>
          </div>
        </div>
      </div>
      <div class="a-row-actions">
        <button data-id="${b.id}" class="confirm-booking-btn btn btn-primary btn-sm">已收款</button>
        <button data-id="${b.id}" class="cancel-booking-btn btn btn-danger btn-sm">取消預約</button>
      </div>
    </article>`;
}

function bindPendingHandlers(container) {
  container.querySelectorAll('.confirm-order-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm(`確認已收到「${btn.closest('article').querySelector('.card-title').textContent}」的匯款？`)) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/group-orders/${btn.dataset.id}/confirm`, { method: 'POST' });
        toast('已確認收款，訂單完成', 'success');
        loadPendingOrders(); loadConfirmedPayments();
      } catch (e) {
        const msgs = { order_not_found: '找不到訂單', order_cancelled: '訂單已取消' };
        toast(msgs[e.data?.error] || `確認失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('.cancel-order-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm('確定取消此訂單？已佔的名額會釋出並通知候補者。')) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/group-orders/${btn.dataset.id}/cancel`, { method: 'POST' });
        toast('已取消訂單', 'success');
        loadPendingOrders();
      } catch (e) {
        const msgs = { order_not_found: '找不到訂單', order_already_paid: '訂單已付款' };
        toast(msgs[e.data?.error] || `取消失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('.confirm-booking-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (!confirm(`確認已收到「${btn.closest('article').querySelector('.card-title').textContent}」的教練課款項？`)) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/bookings/${btn.dataset.id}/confirm-payment`, { method: 'POST' });
        toast('已確認收款，預約成立並已通知會員', 'success');
        loadPendingOrders(); loadConfirmedPayments();
      } catch (e) {
        const msgs = { booking_not_found: '找不到預約', booking_cancelled: '預約已取消', already_paid: '此筆已核對過' };
        toast(msgs[e.data?.error] || `確認失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('.confirm-booking-group-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = btn.closest('article').querySelector('.card-title').textContent;
      if (!confirm(`確認已收到「${name}」整批教練課款項？（卡片上所有堂數一次核對）`)) return;
      btn.disabled = true;
      try {
        const r = await api(`/api/admin/bookings/group/${btn.dataset.group}/confirm-payment`, { method: 'POST' });
        toast(`已確認收款 ${r.confirmed} 堂，已通知會員`, 'success');
        loadPendingOrders(); loadConfirmedPayments();
      } catch (e) {
        const msgs = { already_paid: '此批已全數核對過' };
        toast(msgs[e.data?.error] || `確認失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('.cancel-booking-group-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = btn.closest('article').querySelector('.card-title').textContent;
      const reason = prompt(`取消「${name}」整批教練課預約？\n會釋出所有時段並以 LINE/系統通知顧客與教練。\n取消原因（可留空）：`);
      if (reason === null) return;
      btn.disabled = true;
      try {
        const r = await api(`/api/admin/bookings/group/${btn.dataset.group}/cancel`, { method: 'POST', body: { reason: reason.trim() } });
        toast(`已取消 ${r.cancelled.length} 堂並通知顧客`, 'success');
        loadPendingOrders(); loadConfirmedPayments();
      } catch (e) {
        const msgs = { no_pending_bookings: '此批沒有可取消的未收款預約' };
        toast(msgs[e.data?.error] || `取消失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
  container.querySelectorAll('.cancel-booking-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const name = btn.closest('article').querySelector('.card-title').textContent;
      // prompt 即守門：按「取消」(null) 中止；原因可留空（不會附在通知裡）
      const reason = prompt(`取消「${name}」的教練課預約？\n會釋出時段並以 LINE/系統通知顧客與教練。\n取消原因（可留空）：`);
      if (reason === null) return;
      btn.disabled = true;
      try {
        await api(`/api/admin/bookings/${btn.dataset.id}/cancel`, { method: 'POST', body: { reason: reason.trim() } });
        toast('已取消預約並通知顧客', 'success');
        loadPendingOrders(); loadConfirmedPayments();
      } catch (e) {
        const msgs = { booking_not_found: '找不到預約', already_cancelled: '此預約已取消' };
        toast(msgs[e.data?.error] || `取消失敗：${e.message}`, 'error');
        btn.disabled = false;
      }
    });
  });
}

// --- 已核對匯款（唯讀）---
let confirmedCache = [];
async function loadConfirmedPayments() {
  const container = document.getElementById('confirmed-payments-list');
  if (!container) return;
  container.innerHTML = '<div class="p-6 subtle text-center">載入中…</div>';
  try {
    confirmedCache = await api('/api/admin/payments/confirmed');
    renderConfirmedPayments();
  } catch (e) {
    container.innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

function renderConfirmedPayments() {
  const container = document.getElementById('confirmed-payments-list');
  if (!container) return;
  if (!confirmedCache.length) {
    container.innerHTML = `
      <div class="empty-state">
        ${ICO.check.replace('nk-ico', 'nk-empty-ico')}
        <p>尚無已核對的款項</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('confirmed', confirmedCache);
  container.innerHTML = visible.map(x => {
    const isBooking = x.type === 'booking';
    const isBookingGroup = x.type === 'booking_group';
    const typeBadge = isBookingGroup
      ? `<span class="badge badge-completed">教練課 ×${x.count} 堂${x.session_type === '1on2' ? '（1對2）' : ''}</span>`
      : isBooking
        ? `<span class="badge badge-completed">教練課${x.session_type === '1on2' ? '（1對2）' : ''}</span>`
        : '<span class="badge badge-confirmed">團課</span>';
    const refundBadge = x.refunded_at
      ? '<span class="badge badge-cancelled">已退款</span>'
      : (x.partial_refund ? '<span class="badge badge-cancelled">部分退款</span>' : '');
    const detail = isBooking ? fmtDate(x.detail) : x.detail;
    return `
      <article class="a-row confirmed-payment-row" data-type="${x.type}" data-id="${x.id}"
               data-name="${escapeHtml(x.customer_name)}" data-amount="${x.amount ?? ''}"
               data-refunded="${x.refunded_at ? '1' : '0'}">
        <div class="a-row-main">
          <div class="a-row-title"${x.refunded_at ? ' style="opacity:.55"' : ''}>
            <strong>${escapeHtml(x.customer_name)}${x.companion_name ? '＋' + escapeHtml(x.companion_name) : ''}</strong>
            ${typeBadge}${refundBadge}
            <span class="subtle text-sm">${escapeHtml(detail || '')}</span>
            <span class="subtle text-sm" style="display:inline-flex;align-items:center;gap:5px;">${ICO.cash.replace('class="nk-ico"', 'style="width:14px;height:14px;flex:none;"')} ${x.amount != null ? 'NT$' + Number(x.amount).toLocaleString() : '—'}${x.refund_sum > 0 && !x.refunded_at ? ' · 已退 NT$' + Number(x.refund_sum).toLocaleString() : ''}</span>
          </div>
        </div>
        <div class="a-row-actions">
          <span class="subtle text-xs">核對 ${escapeHtml(fmtDate(x.paid_at))} · 經手 ${escapeHtml(x.paid_by_name || '—')}</span>
        </div>
      </article>`;
  }).join('') + moreButtonHtml('confirmed', rest);
  bindConfirmedPaymentLongPress(container);
  bindLoadMore(container, () => renderConfirmedPayments());
}

// 長按已核對款項卡片（手機 touch / 桌機滑鼠按住 0.5 秒）→ 取消預約並退款。
// 教練課：取消預約、釋出時段、刪日曆事件；團課：整單取消、釋名額並遞補候補
// （遞補者會出現在上方「待核對匯款」）。金流由店家線下退回，系統記錄退款時間與經手人。
function bindConfirmedPaymentLongPress(container) {
  container.querySelectorAll('.confirmed-payment-row').forEach(card => {
    let timer = null;
    const start = () => {
      timer = setTimeout(() => {
        timer = null;
        if (card.dataset.refunded === '1') { toast('此筆已退款過', 'error'); return; }
        const t = card.dataset.type;
        const label = t === 'booking' ? '教練課預約' : t === 'booking_group' ? '整批教練課預約' : '團課訂單';
        const amt = card.dataset.amount ? `NT$${Number(card.dataset.amount).toLocaleString()}` : '款項';
        const extra = t === 'group_order' ? '\n名額將釋出，候補者會遞補為新的待核對訂單。' : '\n時段將釋出。';
        if (!confirm(`取消「${card.dataset.name}」的${label}並退款 ${amt}？${extra}\n（會以 LINE/系統通知顧客；實際退款請自行匯回）`)) return;
        const url = t === 'booking' ? `/api/admin/bookings/${card.dataset.id}/refund`
          : t === 'booking_group' ? `/api/admin/bookings/group/${card.dataset.id}/refund`
          : `/api/admin/group-orders/${card.dataset.id}/refund`;
        api(url, { method: 'POST' })
          .then((r) => {
            const sk = r?.skipped?.length || 0;
            toast(sk ? `已退款 ${r.refunded ?? 0} 堂；另有 ${sk} 堂已改約或已結束，未處理` : '已取消並標記退款，已通知顧客', 'success');
            loadPendingOrders(); loadConfirmedPayments();
          })
          .catch(e => {
            const msgs = { not_paid: '此筆尚未核對收款', already_refunded: '此筆已退款過', booking_not_found: '找不到預約', order_not_found: '找不到訂單',
              package_closed: '這堂已經退款或已作廢', credit_in_use: '這堂已經改約，請對改約後的那一堂退款' };
            if (t === 'booking_group') msgs.already_refunded = '沒有可退款的堂數（已退款過，或已改約／已結束）';   // 整批全被略過時後端回 already_refunded
            toast(msgs[e.data?.error] || `退款失敗：${e.message}`, 'error');
          });
      }, 500);
    };
    const cancelT = () => { if (timer) { clearTimeout(timer); timer = null; } };
    card.addEventListener('touchstart', start, { passive: true });
    card.addEventListener('touchend', cancelT);
    card.addEventListener('touchmove', cancelT);
    card.addEventListener('mousedown', start);
    card.addEventListener('mouseup', cancelT);
    card.addEventListener('mouseleave', cancelT);
  });
}

document.getElementById('btn-reload-orders')?.addEventListener('click', () => { loadPendingOrders(); loadConfirmedPayments(); });

// --- Settings: 1v1 price + 匯款帳號 + 官方 LINE 連結 ---
async function loadOneOnOnePrice() {
  try {
    const r = await api('/api/admin/settings');
    const priceInput = document.getElementById('one-on-one-price');
    if (priceInput) priceInput.value = r.one_on_one_price;
    const price2Input = document.getElementById('one-on-two-price');
    if (price2Input) price2Input.value = r.one_on_two_price;
    const bankInput = document.getElementById('bank-info');
    if (bankInput) bankInput.value = r.bank_info ?? '';
    const lineInput = document.getElementById('line-official-url');
    if (lineInput) lineInput.value = r.line_official_url ?? '';
    const lineIdInput = document.getElementById('line-official-id');
    if (lineIdInput) lineIdInput.value = r.line_official_id ?? '';
    const gcalInput = document.getElementById('gcal-calendar-id');
    if (gcalInput) gcalInput.value = r.gcal_calendar_id ?? '';
    const capInput = document.getElementById('booking-hourly-capacity');
    if (capInput) capInput.value = r.booking_hourly_capacity ?? 3;
    const expiryInput = document.getElementById('group-order-expiry-hours');
    if (expiryInput) expiryInput.value = r.group_order_expiry_hours ?? 72;
    for (const k of ['company_name', 'company_tax_id', 'company_phone', 'company_email', 'company_address']) {
      const el = document.getElementById(k.replaceAll('_', '-'));
      if (el) el.value = r[k] ?? '';
    }
  } catch (e) {
    toast(`載入營運設定失敗：${escapeHtml(e.message)}`, 'error');
  }
}

document.getElementById('save-one-on-one-price')?.addEventListener('click', async () => {
  const input = document.getElementById('one-on-one-price');
  const price = Number(input?.value);
  if (!Number.isInteger(price) || price < 1) {
    toast('請輸入有效的金額（正整數）', 'error');
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: { one_on_one_price: price } });
    toast(`1對1 單堂價已更新為 NT$${price}`, 'success');
  } catch (e) {
    toast(`儲存失敗：${escapeHtml(e.message)}`, 'error');
  }
});

document.getElementById('save-one-on-two-price')?.addEventListener('click', async () => {
  const input = document.getElementById('one-on-two-price');
  const price = Number(input?.value);
  if (!Number.isInteger(price) || price < 1) {
    toast('請輸入有效的金額（正整數）', 'error');
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: { one_on_two_price: price } });
    toast(`1對2 單堂價已更新為 NT$${price}`, 'success');
  } catch (e) {
    toast(`儲存失敗：${escapeHtml(e.message)}`, 'error');
  }
});

document.getElementById('save-bank-line')?.addEventListener('click', async () => {
  const bank_info = (document.getElementById('bank-info')?.value || '').trim();
  const line_official_url = (document.getElementById('line-official-url')?.value || '').trim();
  const line_official_id = (document.getElementById('line-official-id')?.value || '').trim();
  const expiryHours = Number(document.getElementById('group-order-expiry-hours')?.value);
  if (!bank_info) {
    toast('請輸入匯款帳號', 'error');
    return;
  }
  if (line_official_url && !/^https?:\/\//i.test(line_official_url)) {
    toast('LINE 連結需為 http(s):// 開頭的網址', 'error');
    return;
  }
  if (!Number.isInteger(expiryHours) || expiryHours < 1 || expiryHours > 720) {
    toast('付款期限需為 1–720 的整數（小時）', 'error');
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: { bank_info, line_official_url, line_official_id, group_order_expiry_hours: expiryHours } });
    toast('收款與 LINE 設定已更新', 'success');
  } catch (e) {
    toast(`儲存失敗：${escapeHtml(e.message)}`, 'error');
  }
});

document.getElementById('save-company-info')?.addEventListener('click', async () => {
  const body = {};
  for (const k of ['company_name', 'company_tax_id', 'company_phone', 'company_email', 'company_address']) {
    body[k] = (document.getElementById(k.replaceAll('_', '-'))?.value || '').trim();
  }
  try { await api('/api/admin/settings', { method: 'PATCH', body }); toast('公司資訊已儲存', 'success'); }
  catch (e) { toast(`儲存失敗：${e.message}`, 'error'); }
});

// --- Settings: Google 日曆 ID + 每小時容量 + Gmail 寄信授權 ---
document.getElementById('save-gcal-settings')?.addEventListener('click', async () => {
  const gcal_calendar_id = (document.getElementById('gcal-calendar-id')?.value || '').trim();
  const cap = Number(document.getElementById('booking-hourly-capacity')?.value);
  if (!Number.isInteger(cap) || cap < 1 || cap > 99) {
    toast('容量需為 1–99 的整數', 'error');
    return;
  }
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: { gcal_calendar_id, booking_hourly_capacity: cap } });
    toast('Google 日曆與容量設定已更新', 'success');
  } catch (e) {
    toast(`儲存失敗：${escapeHtml(e.message)}`, 'error');
  }
});

document.getElementById('gmail-auth-btn')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/gmail-auth/start', { method: 'POST' });
    window.location.href = r.url;
  } catch (e) {
    toast(`無法發起授權：${escapeHtml(e.message)}`, 'error');
  }
});

// --- Discount codes ---
let discountCodesCache = [];

async function loadDiscountCodes() {
  const container = document.getElementById('discount-codes-list');
  if (!container) return;
  container.innerHTML = '<div class="p-6 subtle text-center">載入中…</div>';
  try {
    discountCodesCache = await api('/api/admin/discount-codes');
    renderDiscountCodes();
  } catch (e) {
    container.innerHTML = `<div class="p-6 text-red-500 text-center">${escapeHtml(e.message)}</div>`;
  }
}

function renderDiscountCodes() {
  const container = document.getElementById('discount-codes-list');
  if (!container) return;
  const codes = discountCodesCache;
  if (!codes.length) {
    container.innerHTML = `
      <div class="empty-state">
        ${ICO.tag.replace('nk-ico', 'nk-empty-ico')}
        <p>尚無折扣碼</p>
        <p class="subtle text-sm">使用上方表單建立第一個折扣碼</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('discounts', codes);
  container.innerHTML = visible.map(c => {
    const typeLabel = discountTypeText(c);
    const usageText = c.max_uses != null ? `${c.used_count}/${c.max_uses}` : `已用 ${c.used_count}`;
    const limits = [];
    if (c.valid_from || c.valid_until) {
      limits.push(`有效期：${escapeHtml(c.valid_from || '—')} ~ ${escapeHtml(c.valid_until || '—')}`);
    }
    limits.push(`使用量：${usageText}`);
    if (c.per_phone_limit != null) limits.push(`每人上限 ${c.per_phone_limit} 次`);
    if (c.min_amount != null) limits.push(`最低 NT$${c.min_amount}`);
    return `
      <article class="a-row" data-code-id="${c.id}">
        <div class="a-row-main">
          <div class="a-row-title">
            <h3 class="card-title font-mono">${escapeHtml(c.code)}</h3>
            <span class="badge badge-${DC_TYPE_BADGE[c.discount_type] || 'completed'}">${escapeHtml(typeLabel)}</span>
            <span class="badge badge-${c.active ? 'open' : 'completed'}">${c.active ? '啟用中' : '已停用'}</span>
          </div>
          <div class="a-row-sub">
            <div class="meta flex-wrap">
              ${limits.map(l => `<span class="meta-item">${escapeHtml(l)}</span>`).join('')}
            </div>
            ${c.note ? `<p class="subtle text-xs mt-1">${escapeHtml(c.note)}</p>` : ''}
          </div>
        </div>
        <div class="a-row-actions">
          <button
            data-id="${c.id}"
            data-active="${c.active}"
            class="dc-toggle-btn btn btn-ghost btn-sm"
          >${c.active ? '停用' : '啟用'}</button>
          <button data-id="${c.id}" class="dc-edit-btn btn btn-ghost btn-sm">編輯</button>
          <button data-id="${c.id}" class="dc-del-btn btn btn-danger btn-sm">刪除</button>
        </div>
      </article>`;
  }).join('') + moreButtonHtml('discounts', rest);
  bindLoadMore(container, () => renderDiscountCodes());

  // toggle active/inactive
  container.querySelectorAll('.dc-toggle-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.id);
      const newActive = btn.dataset.active === '1' || btn.dataset.active === 'true' ? 0 : 1;
      const code = btn.closest('article');
      // collect current values from the rendered card to send full payload
      const codeData = codes.find(c => c.id === id);
      if (!codeData) return;
      try {
        await api(`/api/admin/discount-codes/${id}`, {
          method: 'PATCH',
          body: {
            discount_type: codeData.discount_type,
            discount_value: codeData.discount_value,
            active: newActive,
            valid_from: codeData.valid_from ?? '',
            valid_until: codeData.valid_until ?? '',
            max_uses: codeData.max_uses ?? '',
            per_phone_limit: codeData.per_phone_limit ?? '',
            min_amount: codeData.min_amount ?? '',
            note: codeData.note ?? '',
          },
        });
        toast(`折扣碼已${newActive ? '啟用' : '停用'}`, 'success');
        loadDiscountCodes();
      } catch (e) {
        toast(`操作失敗：${escapeHtml(e.message)}`, 'error');
      }
    });
  });

  // edit: populate form
  container.querySelectorAll('.dc-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = Number(btn.dataset.id);
      const codeData = codes.find(c => c.id === id);
      if (!codeData) return;
      document.getElementById('discount-code-edit-id').value = id;
      document.getElementById('dc-code').value = codeData.code;
      document.getElementById('dc-code').readOnly = true;
      document.getElementById('dc-type').value = codeData.discount_type;
      syncDcValueHint();
      document.getElementById('dc-value').value = codeData.discount_value;
      document.getElementById('dc-valid-from').value = codeData.valid_from ?? '';
      document.getElementById('dc-valid-until').value = codeData.valid_until ?? '';
      document.getElementById('dc-max-uses').value = codeData.max_uses ?? '';
      document.getElementById('dc-per-phone').value = codeData.per_phone_limit ?? '';
      document.getElementById('dc-min-amount').value = codeData.min_amount ?? '';
      document.getElementById('dc-note').value = codeData.note ?? '';
      document.getElementById('dc-submit-btn').textContent = '儲存修改';
      document.getElementById('dc-cancel-btn').classList.remove('hidden');
      document.getElementById('discount-code-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  // delete
  container.querySelectorAll('.dc-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = Number(btn.dataset.id);
      const codeData = codes.find(c => c.id === id);
      if (!codeData) return;
      if (!confirm(`確定刪除折扣碼「${codeData.code}」？此操作無法復原。`)) return;
      try {
        await api(`/api/admin/discount-codes/${id}`, { method: 'DELETE' });
        toast('已刪除折扣碼', 'success');
        loadDiscountCodes();
      } catch (e) {
        if (e.data?.error === 'has_redemptions') {
          toast('此折扣碼已被使用，請改停用', 'error');
        } else {
          toast(`刪除失敗：${escapeHtml(e.message)}`, 'error');
        }
      }
    });
  });
}

// 折扣值欄位提示與 placeholder 依型態切換
const DC_VALUE_HINT = { percent: ['（%，1–100）', '10'], fixed: ['（$，扣除金額）', '100'], fixed_price: ['（$，每堂固定價）', '1200'] };
function syncDcValueHint() {
  const type = document.getElementById('dc-type')?.value;
  const [hint, ph] = DC_VALUE_HINT[type] || DC_VALUE_HINT.percent;
  const hintEl = document.getElementById('dc-value-hint');
  const valEl = document.getElementById('dc-value');
  if (hintEl) hintEl.textContent = hint;
  if (valEl) valEl.placeholder = ph;
}
document.getElementById('dc-type')?.addEventListener('change', syncDcValueHint);
syncDcValueHint();

// reset discount code form to create mode
function resetDiscountCodeForm() {
  document.getElementById('discount-code-edit-id').value = '';
  document.getElementById('discount-code-form').reset();
  syncDcValueHint();
  document.getElementById('dc-code').readOnly = false;
  document.getElementById('dc-submit-btn').textContent = '建立折扣碼';
  document.getElementById('dc-cancel-btn').classList.add('hidden');
  const errBox = document.getElementById('discount-code-form-error');
  errBox.classList.add('hidden');
  errBox.textContent = '';
}

document.getElementById('dc-cancel-btn')?.addEventListener('click', resetDiscountCodeForm);

document.getElementById('discount-code-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const errBox = document.getElementById('discount-code-form-error');
  errBox.classList.add('hidden');
  errBox.textContent = '';

  const editId = document.getElementById('discount-code-edit-id').value;
  const nz = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

  const payload = {
    discount_type: document.getElementById('dc-type').value,
    discount_value: Number(document.getElementById('dc-value').value),
    active: 1,
    valid_from: document.getElementById('dc-valid-from').value || null,
    valid_until: document.getElementById('dc-valid-until').value || null,
    max_uses: nz(document.getElementById('dc-max-uses').value),
    per_phone_limit: nz(document.getElementById('dc-per-phone').value),
    min_amount: nz(document.getElementById('dc-min-amount').value),
    note: document.getElementById('dc-note').value || null,
  };

  const submitBtn = document.getElementById('dc-submit-btn');
  submitBtn.disabled = true;
  const origText = submitBtn.textContent;
  submitBtn.textContent = '處理中…';

  try {
    if (editId) {
      await api(`/api/admin/discount-codes/${editId}`, { method: 'PATCH', body: payload });
      toast('折扣碼已更新', 'success');
    } else {
      payload.code = document.getElementById('dc-code').value;
      await api('/api/admin/discount-codes', { method: 'POST', body: payload });
      toast('折扣碼已建立', 'success');
    }
    resetDiscountCodeForm();
    loadDiscountCodes();
  } catch (err) {
    const errorMsgs = {
      code_exists: '此折扣碼已存在',
      invalid_value: '折扣值無效（百分比需 1–100，定額／固定金額需大於 0）',
      invalid_type: '折扣型態無效',
      invalid_limit: '限制數值無效',
      missing_code: '折扣碼不能為空',
    };
    const msg = errorMsgs[err.data?.error] || `失敗：${escapeHtml(err.message)}`;
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
    toast(msg, 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = origText;
  }
});

// ─── 薪資計算頁籤 ───────────────────────────────────────────
let prPeriod = null;   // 'YYYY-MM'；null=後端預設本期
let prData = null;
let prDefaultPeriod = null;
const prNT = (n) => 'NT$' + Number(n || 0).toLocaleString('zh-TW');
const prDT = (s) => `${s.slice(5, 10).replace('-', '/')} ${s.slice(11, 16)}`;   // 'MM/DD HH:MM'
const prHoursNum = (n) => Math.round((n || 0) * 100) / 100;

function prShift(period, delta) {
  const [y, m] = period.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function loadPayroll() {
  const box = document.getElementById('pr-table');
  box.innerHTML = '<div class="p-4 subtle">計算中…</div>';
  try {
    const q = prPeriod ? `?period=${encodeURIComponent(prPeriod)}` : '';
    prData = await api(`/api/admin/payroll${q}`);
    prPeriod = prData.period;
    if (!prDefaultPeriod && !q) prDefaultPeriod = prData.period;
    renderPayroll();
  } catch (e) {
    box.innerHTML = `<div class="p-4 text-sm" style="color:#b91c1c;">載入失敗：${escapeHtml(e.message)}</div>`;
  }
}

function renderPayroll() {
  const d = prData;
  const [py, pm] = d.period.split('-');
  document.getElementById('pr-period-label').textContent =
    `${py} 年 ${Number(pm)} 月期（${d.range.start.replace(/-/g, '/')} – ${d.range.end.replace(/-/g, '/')}）`;
  const s = d.settings;
  document.getElementById('pr-settings-summary').textContent =
    `一對一：${s.threshold} 堂（含）以內抽 ${s.pctLow}%，超過 ${s.threshold} 堂全部堂數抽 ${s.pctHigh}%；團體課固定抽 ${s.groupPct}%（不併入級距）。`;
  document.getElementById('pr-threshold').value = s.threshold;
  document.getElementById('pr-pct-low').value = s.pctLow;
  document.getElementById('pr-pct-high').value = s.pctHigh;
  document.getElementById('pr-group-pct').value = s.groupPct;

  const box = document.getElementById('pr-table');
  if (!d.coaches.length) {
    box.innerHTML = '<div class="empty-state"><p>本期沒有教練資料</p></div>';
    return;
  }
  const t = d.totals;
  box.innerHTML = `
    <table class="w-full text-sm data-table">
      <thead><tr>
        <th class="text-left p-3">教練</th>
        <th class="text-right p-3">1對1堂數</th>
        <th class="text-right p-3">1對1實收</th>
        <th class="text-right p-3">適用％</th>
        <th class="text-right p-3">1對1薪資</th>
        <th class="text-right p-3">團課人次</th>
        <th class="text-right p-3">團課實收</th>
        <th class="text-right p-3">團課薪資</th>
        <th class="text-right p-3">駐場時數</th>
        <th class="text-right p-3">駐場時薪</th>
        <th class="text-right p-3">駐場薪資</th>
        <th class="text-right p-3">應發合計</th>
      </tr></thead>
      <tbody>
        ${d.coaches.map((c, i) => {
          const o = c.oneOnOne;
          const badges =
            (c.isActive ? '' : '<span class="pr-info-badge">已停用</span>') +
            (o.unpriced ? `<span class="pr-warn-badge">${o.unpriced} 堂無單價</span>` : '') +
            (o.future ? `<span class="pr-info-badge">${o.future} 堂未上課</span>` : '') +
            (c.shift.hours > 0 && c.shift.rate == null ? '<span class="pr-warn-badge">駐場無時薪</span>' : '');
          return `
          <tr class="pr-row" data-idx="${i}">
            <td class="p-3 cell-name"><span class="font-medium">${escapeHtml(c.displayName)}</span>${badges}</td>
            <td class="p-3 text-right pr-c-sess">${o.sessions}</td>
            <td class="p-3 text-right pr-c-rev subtle">${prNT(o.revenue)}</td>
            <td class="p-3 text-right pr-c-pct">${o.pct}%</td>
            <td class="p-3 text-right pr-c-sal">${prNT(o.salary)}</td>
            <td class="p-3 text-right pr-c-ghead">${c.group.headcount}</td>
            <td class="p-3 text-right pr-c-grev subtle">${prNT(c.group.revenue)}</td>
            <td class="p-3 text-right pr-c-gsal">${prNT(c.group.salary)}</td>
            <td class="p-3 text-right pr-c-shifth">${c.shift.hours ? prHoursNum(c.shift.hours) + ' 小時' : '—'}</td>
            <td class="p-3 text-right pr-c-shiftr subtle">${c.shift.rate != null ? prNT(c.shift.rate) : '—'}</td>
            <td class="p-3 text-right pr-c-shifts">${prNT(c.shift.salary)}</td>
            <td class="p-3 text-right pr-c-total pr-total-cell">${prNT(c.total)}</td>
          </tr>`;
        }).join('')}
        <tr class="pr-grand">
          <td class="p-3 cell-name"><span class="font-medium">全店總計</span></td>
          <td class="p-3 text-right pr-c-sess">${t.oneOnOneSessions}</td>
          <td class="p-3 text-right pr-c-rev">${prNT(t.oneOnOneRevenue)}</td>
          <td class="p-3 text-right pr-c-pct">—</td>
          <td class="p-3 text-right pr-c-sal">${prNT(t.oneOnOneSalary)}</td>
          <td class="p-3 text-right pr-c-ghead">${t.groupHeadcount}</td>
          <td class="p-3 text-right pr-c-grev">${prNT(t.groupRevenue)}</td>
          <td class="p-3 text-right pr-c-gsal">${prNT(t.groupSalary)}</td>
          <td class="p-3 text-right pr-c-shifth">${prHoursNum(t.shiftHours)} 小時</td>
          <td class="p-3 text-right pr-c-shiftr">—</td>
          <td class="p-3 text-right pr-c-shifts">${prNT(t.shiftSalary)}</td>
          <td class="p-3 text-right pr-c-total pr-total-cell">${prNT(t.total)}</td>
        </tr>
      </tbody>
    </table>`;

  box.querySelectorAll('tr.pr-row').forEach((tr) => tr.addEventListener('click', () => prToggleDetail(tr)));
}

const SRC_LABEL = { package: '方案', walkin: '散客' };
const TYPE_LABEL = { '1on1': '1對1', '1on2': '1對2' };

function prToggleDetail(tr) {
  const next = tr.nextElementSibling;
  if (next && next.classList.contains('pr-detail-row')) { next.remove(); return; }
  tr.closest('tbody').querySelectorAll('.pr-detail-row').forEach((r) => r.remove());
  const c = prData.coaches[Number(tr.dataset.idx)];
  const o = c.oneOnOne;
  const oneRows = o.details.map((x) => `
    <tr><td>${prDT(x.startAt)}${x.future ? '<span class="pr-info-badge">未上課</span>' : ''}</td>
        <td>${escapeHtml(x.memberName)}</td>
        <td>${TYPE_LABEL[x.sessionType] || x.sessionType}·${SRC_LABEL[x.source]}</td>
        <td class="text-right">${x.unpriced ? '<span class="pr-warn-badge">無單價</span>' : prNT(x.amount)}</td></tr>`).join('');
  const grpRows = c.group.details.map((x) => `
    <tr><td>${prDT(x.startAt)}</td>
        <td>${escapeHtml(x.courseName)}</td>
        <td>${x.headcount} 人</td>
        <td class="text-right">${prNT(x.revenue)}${x.discount > 0 ? `<span class="subtle text-sm">（含折扣 −${prNT(x.discount)}）</span>` : ''}</td></tr>`).join('');
  const shRows = c.shift.details.map((x) => `
    <tr><td>${x.workDate.slice(5).replace('-', '/')}　${x.startTime}–${x.endTime}</td>
        <td>${prHoursNum(x.hours)} 小時</td>
        <td>${x.source === 'manual' ? '補登' : '掃碼'}${x.checkedInAt ? '・' + x.checkedInAt.slice(11, 16) + ' 到場' : ''}${x.distanceM != null ? '・距 ' + x.distanceM + 'm' : ''}${x.note ? '・' + escapeHtml(x.note) : ''}</td>
        <td class="text-right"><button class="btn btn-ghost btn-sm pr-void-btn" data-aid="${x.attendanceId}">註銷</button></td></tr>`).join('');
  const row = document.createElement('tr');
  row.className = 'pr-detail-row';
  row.innerHTML = `<td colspan="12" class="cell-span"><div class="pr-detail-block">
      <h4>一對一明細（${o.sessions} 堂・實收 ${prNT(o.revenue)}）</h4>
      ${oneRows ? `<table><tbody>${oneRows}</tbody></table>` : '<div class="subtle text-sm">本期無一對一堂數</div>'}
      <h4>團體課明細（${c.group.headcount} 人次・實收 ${prNT(c.group.revenue)}${c.group.discount > 0 ? `・含折扣 −${prNT(c.group.discount)}` : ''}）</h4>
      ${grpRows ? `<table><tbody>${grpRows}</tbody></table>` : '<div class="subtle text-sm">本期無授課團課場次</div>'}
      <h4>駐場明細（${prHoursNum(c.shift.hours)} 小時${c.shift.rate != null ? '・時薪 ' + prNT(c.shift.rate) : ''}）</h4>
      ${shRows ? `<table><tbody>${shRows}</tbody></table>` : '<div class="subtle text-sm">本期無駐場出席</div>'}
    </div></td>`;
  tr.after(row);
  row.querySelectorAll('.pr-void-btn').forEach((btn) => btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (btn.dataset.arm !== '1') {
      btn.dataset.arm = '1'; btn.textContent = '確認註銷？';
      setTimeout(() => { btn.dataset.arm = ''; btn.textContent = '註銷'; }, 3000);
      return;
    }
    try { await api(`/api/admin/attendance/${btn.dataset.aid}/void`, { method: 'POST' }); toast('已註銷', 'success'); loadPayroll(); }
    catch (err) { toast('註銷失敗：' + (err.data?.error || err.message), 'error'); }
  }));
}

function prExportCsv() {
  if (!prData) return;
  const rows = [['教練', '1對1堂數', '1對1實收', '適用%', '1對1薪資', '團課人次', '團課實收', '團課薪資', '駐場時數', '駐場時薪', '駐場薪資', '應發合計']];
  for (const c of prData.coaches) {
    rows.push([c.displayName, c.oneOnOne.sessions, c.oneOnOne.revenue, c.oneOnOne.pct + '%',
      c.oneOnOne.salary, c.group.headcount, c.group.revenue, c.group.salary,
      prHoursNum(c.shift.hours), c.shift.rate ?? '', c.shift.salary, c.total]);
  }
  const t = prData.totals;
  rows.push(['全店總計', t.oneOnOneSessions, t.oneOnOneRevenue, '', t.oneOnOneSalary, t.groupHeadcount, t.groupRevenue, t.groupSalary,
    prHoursNum(t.shiftHours), '', t.shiftSalary, t.total]);
  const csv = '﻿' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\r\n');   // BOM：Excel 中文相容
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `薪資_${prData.period}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

document.getElementById('pr-prev').addEventListener('click', () => { if (!prPeriod) return; prPeriod = prShift(prPeriod, -1); loadPayroll(); });
document.getElementById('pr-next').addEventListener('click', () => { if (!prPeriod) return; prPeriod = prShift(prPeriod, 1); loadPayroll(); });
document.getElementById('pr-current').addEventListener('click', () => { prPeriod = prDefaultPeriod; loadPayroll(); });
document.getElementById('pr-export').addEventListener('click', prExportCsv);
document.getElementById('pr-settings-toggle').addEventListener('click', () => {
  document.getElementById('pr-settings-form').classList.toggle('hidden');
});
document.getElementById('pr-settings-cancel').addEventListener('click', () => {
  document.getElementById('pr-settings-form').classList.add('hidden');
  if (prData) renderPayroll();   // 還原輸入值
});
document.getElementById('pr-settings-save').addEventListener('click', async () => {
  const body = {
    payroll_tier_threshold: Number(document.getElementById('pr-threshold').value),
    payroll_pct_low: Number(document.getElementById('pr-pct-low').value),
    payroll_pct_high: Number(document.getElementById('pr-pct-high').value),
    payroll_group_pct: Number(document.getElementById('pr-group-pct').value),
  };
  try {
    await api('/api/admin/settings', { method: 'PATCH', body });
    toast('抽成設定已儲存');
    document.getElementById('pr-settings-form').classList.add('hidden');
    loadPayroll();
  } catch (e) {
    toast(`儲存失敗：${e.message}`);
  }
});

// ─── 駐場出勤（打卡參數 / 教練時薪與班表 / 補登） ───────────
const SH_WEEK = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
let shCoaches = [];
let shShifts = [];
let shSlots = [];
const shToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

async function loadShiftAdmin() {
  try {
    const [settings, coaches, slots, shifts] = await Promise.all([
      api('/api/admin/settings'), api('/api/admin/coaches'), api('/api/admin/slots'), api('/api/admin/shifts'),
    ]);
    document.getElementById('sh-lat').value = settings.checkin_lat;
    document.getElementById('sh-lng').value = settings.checkin_lng;
    document.getElementById('sh-radius').value = settings.checkin_radius_m;
    document.getElementById('sh-window').value = settings.checkin_window_before_min;
    shCoaches = coaches; shSlots = slots; shShifts = shifts;
    renderShSlots();
    renderShRates();
    renderShManualCoachOptions();
    renderShManualShiftOptions();
  } catch (e) { toast('駐場資料載入失敗：' + e.message, 'error'); }
}

// 'HH:MM' 起訖 → 時數標籤（整數不帶小數、其餘一位小數）
function shDurLabel(start, end) {
  const m = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const h = (m(end) - m(start)) / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1)} 小時`;
}

let shSelectedSlotId = null;   // 週表目前展開的時段（點藥丸切換；刪除或消失時自動收合）

function renderShSlots() {
  if (shSelectedSlotId != null && !shSlots.some((s) => s.id === shSelectedSlotId)) shSelectedSlotId = null;

  // 週一～週日排列（沿用登錄週曆的週一起始慣例）
  const week = document.getElementById('sh-week');
  week.innerHTML = [1, 2, 3, 4, 5, 6, 0].map((dow) => {
    const daySlots = shSlots.filter((s) => s.day_of_week === dow);
    const pills = daySlots.map((s) => {
      const names = s.coaches.map((c) => escapeHtml(c.displayName)).join('、');
      return `<button type="button" class="sh-pill${s.coaches.length ? '' : ' empty'}${s.id === shSelectedSlotId ? ' active' : ''}" data-sid="${s.id}">
        <span class="t">${s.start_time}–${s.end_time}</span><span class="n">${names || '尚未指派'}</span>
      </button>`;
    }).join('');
    return `<div class="sh-week-day${daySlots.length ? ' has' : ''}">
      <div class="sh-week-dow">${SH_WEEK[dow].replace('週', '')}</div>
      <div class="sh-week-slots">${pills || '<span class="sh-week-none">—</span>'}</div>
    </div>`;
  }).join('');

  const box = document.getElementById('sh-slot-detail');
  const s = shSlots.find((x) => x.id === shSelectedSlotId);
  if (!s) { box.innerHTML = ''; return; }
  const chips = s.coaches.map((c) => `
    <span class="sh-chip" data-coach="${c.coachId}">${escapeHtml(c.displayName)}<button type="button" class="sh-chip-x">✕</button></span>`).join('');
  const addable = shCoaches.filter((c) => c.is_active && !s.coaches.some((x) => x.coachId === c.id));
  box.innerHTML = `
    <div class="sh-slot sh-detail" data-sid="${s.id}">
      <div class="sh-detail-head">
        <span class="sh-detail-title">${SH_WEEK[s.day_of_week]} ${s.start_time}–${s.end_time}<span class="subtle" style="font-size:12px;font-weight:600;margin-left:8px;">${shDurLabel(s.start_time, s.end_time)}</span></span>
        <span class="sh-detail-eff">自 ${s.effective_from.replace(/-/g, '/')}${s.effective_to ? '，至 ' + s.effective_to.replace(/-/g, '/') : '，持續有效'}</span>
      </div>
      <div class="sh-slot-coaches">${chips || '<span class="sh-chip-empty">尚未指派教練</span>'}</div>
      <div class="sh-slot-foot">
        <select class="form-input sh-slot-coach">
          <option value="">＋ 加入教練</option>
          ${addable.map((c) => `<option value="${c.id}">${escapeHtml(c.display_name)}</option>`).join('')}
        </select>
        <div class="sh-slot-ops">
          <input type="date" class="form-input sh-slot-to" value="${s.effective_to || ''}" title="結束日（含當日；留空＝持續有效）">
          <button type="button" class="btn btn-ghost btn-sm sh-slot-save">儲存</button>
          <button type="button" class="btn btn-ghost btn-sm sh-slot-del">刪除</button>
        </div>
      </div>
    </div>`;
}

function renderShRates() {
  const box = document.getElementById('sh-rates');
  box.innerHTML = shCoaches.filter((c) => c.is_active).map((c) => `
    <div class="sh-rate-row" data-cid="${c.id}">
      <span class="sh-rate-name">${escapeHtml(c.display_name)}</span>
      <div class="sh-rate-input"><input type="number" min="0" class="form-input sh-rate" value="${c.hourly_rate ?? ''}" placeholder="未設"></div>
      <button type="button" class="btn btn-ghost btn-sm sh-rate-save">儲存</button>
    </div>`).join('') || '<div class="subtle text-sm">尚無啟用教練</div>';
}

// 「＋ 加入教練」下拉選定即指派（chip ✕ 可隨時移除，毋須再一顆加入鈕）
document.getElementById('sh-slots').addEventListener('change', async (e) => {
  if (!e.target.classList.contains('sh-slot-coach')) return;
  const card = e.target.closest('.sh-slot');
  const coachId = e.target.value;
  if (!card || !coachId) return;
  try {
    await api(`/api/admin/slots/${card.dataset.sid}/coaches`, { method: 'POST', body: { coach_id: Number(coachId) } });
    toast('已加入教練', 'success'); loadShiftAdmin();
  } catch (err) {
    const msgs = { coach_already_in_slot: '該教練已在此時段', slot_not_found: '時段不存在（可能已被刪除，請重整）' };
    toast(msgs[err.data?.error] || '操作失敗：' + (err.data?.error || err.message), 'error');
    e.target.value = '';
  }
});

document.getElementById('sh-slots').addEventListener('click', async (e) => {
  // 點週表藥丸 → 展開/收合詳情面板
  const pill = e.target.closest('.sh-pill');
  if (pill) {
    const sid = Number(pill.dataset.sid);
    shSelectedSlotId = shSelectedSlotId === sid ? null : sid;
    renderShSlots();
    return;
  }
  const card = e.target.closest('.sh-slot');
  if (!card) return;
  const sid = Number(card.dataset.sid);
  try {
    if (e.target.classList.contains('sh-chip-x')) {
      const chip = e.target.closest('.sh-chip');
      if (e.target.dataset.arm !== '1') {
        e.target.dataset.arm = '1'; e.target.textContent = '確認?';
        setTimeout(() => { e.target.dataset.arm = ''; e.target.textContent = '✕'; }, 3000);
        return;
      }
      await api(`/api/admin/slots/${sid}/coaches/${chip.dataset.coach}`, { method: 'DELETE' });
      toast('已移除教練（歷史出席不受影響）', 'success'); loadShiftAdmin();
    } else if (e.target.classList.contains('sh-slot-save')) {
      await api(`/api/admin/slots/${sid}`, { method: 'PATCH', body: { effective_to: card.querySelector('.sh-slot-to').value || null } });
      toast('時段已更新', 'success'); loadShiftAdmin();
    } else if (e.target.classList.contains('sh-slot-del')) {
      if (e.target.dataset.arm !== '1') {
        e.target.dataset.arm = '1'; e.target.textContent = '確認刪除？';
        setTimeout(() => { e.target.dataset.arm = ''; e.target.textContent = '刪除'; }, 3000);
        return;
      }
      await api(`/api/admin/slots/${sid}`, { method: 'DELETE' });
      toast('時段已刪除（誤建用；正常結束請填結束日）', 'success'); loadShiftAdmin();
    }
  } catch (err) {
    const msgs = { invalid_time_range: '起訖時間無效', invalid_effective_range: '生效日期無效',
      slot_not_found: '時段不存在（可能已被刪除，請重整）', coach_not_in_slot: '該教練已不在此時段' };
    toast(msgs[err.data?.error] || '操作失敗：' + (err.data?.error || err.message), 'error');
  }
});

document.getElementById('sh-rates').addEventListener('click', async (e) => {
  if (!e.target.classList.contains('sh-rate-save')) return;
  const row = e.target.closest('.sh-rate-row');
  try {
    const raw = row.querySelector('.sh-rate').value.trim();
    await api(`/api/admin/coaches/${row.dataset.cid}/hourly-rate`, { method: 'PATCH', body: { hourly_rate: raw === '' ? null : Number(raw) } });
    toast('時薪已更新', 'success'); loadShiftAdmin(); loadPayroll();
  } catch (err) {
    const msgs = { invalid_hourly_rate: '時薪需為 0–100000 的整數' };
    toast(msgs[err.data?.error] || '操作失敗：' + (err.data?.error || err.message), 'error');
  }
});

document.getElementById('sh-slot-add').addEventListener('click', async () => {
  try {
    const created = await api('/api/admin/slots', { method: 'POST', body: {
      day_of_week: Number(document.getElementById('sh-slot-new-dow').value),
      start_time: document.getElementById('sh-slot-new-start').value,
      end_time: document.getElementById('sh-slot-new-end').value,
      effective_from: document.getElementById('sh-slot-new-from').value,
    } });
    shSelectedSlotId = created.id;   // 建立後直接展開詳情，接著加教練
    toast('時段已建立', 'success'); loadShiftAdmin();
  } catch (err) {
    const msgs = { invalid_time_range: '起訖時間無效', invalid_effective_range: '生效日期無效', invalid_day_of_week: '星期無效' };
    toast(msgs[err.data?.error] || '建立失敗：' + (err.data?.error || err.message), 'error');
  }
});

// 新增時段表單初始化（星期選項＋生效日預設今天）
document.getElementById('sh-slot-new-dow').innerHTML = SH_WEEK.map((w, i) => `<option value="${i}">${w}</option>`).join('');
document.getElementById('sh-slot-new-from').value = shToday();

function renderShManualCoachOptions() {
  document.getElementById('sh-m-coach').innerHTML =
    shCoaches.filter((c) => c.is_active).map((c) => `<option value="${c.id}">${escapeHtml(c.display_name)}</option>`).join('');
}
function renderShManualShiftOptions() {
  const cid = Number(document.getElementById('sh-m-coach').value);
  const date = document.getElementById('sh-m-date').value;
  let opts = '<option value="">自訂起訖</option>';
  if (cid && date) {
    const dow = new Date(date + 'T00:00:00').getDay();
    opts += shShifts
      .filter((s) => s.coach_id === cid && s.day_of_week === dow && s.effective_from <= date && (!s.effective_to || s.effective_to >= date))
      .map((s) => `<option value="${s.id}">${s.start_time}–${s.end_time}</option>`).join('');
  }
  document.getElementById('sh-m-shift').innerHTML = opts;
}
document.getElementById('sh-m-coach').addEventListener('change', renderShManualShiftOptions);
document.getElementById('sh-m-date').addEventListener('change', renderShManualShiftOptions);

document.getElementById('sh-m-save').addEventListener('click', async () => {
  const shiftId = document.getElementById('sh-m-shift').value;
  const body = {
    coach_id: Number(document.getElementById('sh-m-coach').value),
    work_date: document.getElementById('sh-m-date').value,
    note: document.getElementById('sh-m-note').value.trim() || null,
  };
  if (shiftId) body.shift_id = Number(shiftId);
  else {
    body.start_time = document.getElementById('sh-m-start').value;
    body.end_time = document.getElementById('sh-m-end').value;
  }
  try {
    await api('/api/admin/attendance', { method: 'POST', body });
    toast('已補登', 'success');
    document.getElementById('sh-m-note').value = '';
    loadPayroll();
  } catch (err) {
    const msgs = { duplicate_attendance: '該時段已有出席紀錄', invalid_time_range: '起訖時間無效', invalid_work_date: '日期無效', shift_not_found: '找不到該班表' };
    toast(msgs[err.data?.error] || '補登失敗：' + (err.data?.error || err.message), 'error');
  }
});

document.getElementById('sh-settings-save').addEventListener('click', async () => {
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: {
      checkin_lat: document.getElementById('sh-lat').value.trim(),
      checkin_lng: document.getElementById('sh-lng').value.trim(),
      checkin_radius_m: Number(document.getElementById('sh-radius').value),
      checkin_window_before_min: Number(document.getElementById('sh-window').value),
    } });
    toast('打卡參數已儲存', 'success');
  } catch (err) { toast('儲存失敗：' + (err.data?.error || err.message), 'error'); }
});

document.getElementById('sh-toggle').addEventListener('click', () => {
  const body = document.getElementById('sh-body');
  body.classList.toggle('hidden');
  document.getElementById('sh-toggle').textContent = body.classList.contains('hidden') ? '展開' : '收合';
  if (!body.classList.contains('hidden')) { loadShiftAdmin(); shRenderQr(); }
});

// ── 館址定位（三入口：目前位置 GPS／Nominatim 地址搜尋／貼上座標）──
// 帶入後欄位保持可手動修正（雙向）。OSM 台灣門牌資料稀疏，地址搜尋通常到街道層級；
// 精準錨點建議人在館內按「使用目前位置」（與打卡手機同為 GPS 實測，系統性誤差最小）。
const SH_COORD_RE = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,，]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

function shApplyCoords(lat, lng, label) {
  document.getElementById('sh-lat').value = Number(lat).toFixed(6);
  document.getElementById('sh-lng').value = Number(lng).toFixed(6);
  document.getElementById('sh-addr-results').innerHTML =
    `<span class="subtle">${escapeHtml(label)}（可於上方欄位微調，記得按「儲存參數」）</span>`;
  toast('已帶入經緯度，記得按「儲存參數」', 'success');
}

async function shSearchAddress() {
  const q = document.getElementById('sh-addr').value.trim();
  const box = document.getElementById('sh-addr-results');
  if (!q) { box.textContent = ''; return; }

  // 貼上「緯度, 經度」（Google Maps 右鍵複製格式）直接帶入，不打地理編碼
  const m = q.match(SH_COORD_RE);
  if (m) {
    const lat = Number(m[1]), lng = Number(m[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { shApplyCoords(lat, lng, `已帶入座標 ${lat}, ${lng}`); return; }
    box.textContent = '座標超出範圍（緯度 ±90、經度 ±180），請確認貼上的內容。';
    return;
  }

  box.textContent = '搜尋中…';
  try {
    const res = await fetch('https://nominatim.openstreetmap.org/search?' + new URLSearchParams({
      q, format: 'jsonv2', limit: '5', 'accept-language': 'zh-TW', countrycodes: 'tw',
    }));
    const items = res.ok ? await res.json() : null;
    if (!Array.isArray(items) || !items.length) {
      box.textContent = '找不到這個地址（地圖資料通常只到街道層級）。建議人在館內按「使用目前位置」、貼上 Google Maps 複製的座標，或手動輸入經緯度。';
      return;
    }
    box.innerHTML = items.map((r) =>
      `<button type="button" class="sh-addr-pick" data-lat="${Number(r.lat)}" data-lng="${Number(r.lon)}"
        style="display:block;width:100%;text-align:left;padding:6px 10px;border:1px solid #e2e8f0;border-radius:8px;margin-top:4px;background:#fff;cursor:pointer;">
        ${escapeHtml(r.display_name)}</button>`).join('');
    box.querySelectorAll('.sh-addr-pick').forEach((btn) => btn.addEventListener('click', () => {
      shApplyCoords(btn.dataset.lat, btn.dataset.lng, `已帶入：${btn.textContent.trim()}`);
    }));
  } catch {
    box.textContent = '搜尋失敗（網路或服務暫時無法使用），請改用「使用目前位置」或直接輸入經緯度。';
  }
}
document.getElementById('sh-addr-search').addEventListener('click', shSearchAddress);
document.getElementById('sh-addr').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); shSearchAddress(); }
});

// 人在館內取當下 GPS 當館址座標——與教練打卡同一種量測，錨點最準
document.getElementById('sh-addr-locate').addEventListener('click', () => {
  const box = document.getElementById('sh-addr-results');
  if (!navigator.geolocation) { box.textContent = '此瀏覽器不支援定位功能，請改用地址搜尋或手動輸入。'; return; }
  box.textContent = '取得目前位置中…';
  navigator.geolocation.getCurrentPosition((pos) => {
    shApplyCoords(pos.coords.latitude, pos.coords.longitude,
      `已帶入目前位置（定位精度約 ${Math.round(pos.coords.accuracy)} 公尺）`);
  }, () => {
    box.textContent = '無法取得定位：請允許瀏覽器「位置」權限後重試，或改用地址搜尋／手動輸入。';
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 });
});

// ── 打卡 QR code（指向本站 /checkin；vendor/qrcode.js 產生，離線可用）──
function shMakeQrTag(cellSize, margin) {
  const qr = qrcode(0, 'M');   // type 0 = 依內容自動選版本
  qr.addData(location.origin + '/checkin');
  qr.make();
  return qr.createImgTag(cellSize, margin);
}
function shRenderQr() {
  const el = document.getElementById('sh-qr');
  if (el.dataset.rendered === '1') return;
  document.getElementById('sh-qr-url').textContent = location.origin + '/checkin';
  el.innerHTML = shMakeQrTag(5, 8);
  el.dataset.rendered = '1';
}
document.getElementById('sh-qr-print').addEventListener('click', () => {
  const w = window.open('', '_blank');
  if (!w) { toast('瀏覽器擋下了列印視窗，請允許彈出視窗', 'error'); return; }
  w.document.write(`<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8"><title>到場打卡 QR code</title></head>
<body style="display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:95vh;font-family:sans-serif;">
<h1 style="margin:0 0 12px;">到場打卡</h1>
${shMakeQrTag(12, 16)}
<p style="font-size:14px;color:#555;">${location.origin}/checkin</p>
<script>window.onload = () => window.print();<\/script>
</body></html>`);
  w.document.close();
});

// ===== Google 行事曆同步警示列（頁面最上方；沒有失敗時整條隱藏） =====
const gsaBox = document.getElementById('gcal-sync-alert');
let gsaData = null;
let gsaOpen = false;
async function loadGcalSyncAlert() {
  try {
    gsaData = await api('/api/admin/gcal-sync-failures');
    gsaBox.innerHTML = alertHtml(gsaData, { open: gsaOpen });
    gsaBox.hidden = !gsaData.count;
  } catch (e) {
    // 只是狀態列：讀取失敗不跳 toast、不擋後台其他功能
    console.error('gcal-sync-failures', e);
    gsaBox.hidden = true;
  }
}
gsaBox.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'gsa-toggle') {
    gsaOpen = !gsaOpen;
    // 原地切換（不重畫）：重畫會把送出中的按鈕換成可再按的新按鈕，也會讓螢幕閱讀器重念整段
    const body = document.getElementById('gsa-body');
    if (body) body.hidden = !gsaOpen;
    btn.textContent = gsaOpen ? '收起' : '看原因';
    btn.setAttribute('aria-expanded', gsaOpen ? 'true' : 'false');
  } else if (btn.id === 'gsa-retry') {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '送出中…';
    try {
      const { retried } = await api('/api/admin/gcal-sync-failures/retry', { method: 'POST' });
      toast(`已重新排入 ${retried} 筆，幾分鐘後重新整理看結果`, 'success');
      gsaOpen = false;
      await loadGcalSyncAlert();
      document.getElementById('gsa-toggle')?.focus(); // 原按鈕已被重畫換掉
    } catch (err) {
      toast('重新同步失敗，請稍後再試', 'error');
      btn.disabled = false;
      btn.textContent = label;
    }
  }
});

loadCategories();
loadCoachesForForm();
loadTemplates();
loadUsers();
loadLineNotify();
loadLineQuota();
loadNotifs();
loadCoachMgmt();
loadBackupSummary();
loadGcalSyncAlert();
bindBackupHandlers();
loadPendingOrders();
loadConfirmedPayments();
loadDiscountCodes();
loadOneOnOnePrice();
loadPayroll();
loadQuotes();
loadPackagePlans();

// ===== 報價單 =====
let quotesCache = [];
const QUOTE_DEAL_LABEL = { won: '已成交', lost: '未成交' };

function localTodayStr() {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function quoteStatus(q) {
  if (q.voided_at) return { label: '已作廢', badge: 'cancelled' };
  if (q.valid_until < localTodayStr()) return { label: '已過期', badge: 'completed' };
  return { label: '有效', badge: 'confirmed' };
}

async function loadQuotes() {
  try { quotesCache = await api('/api/admin/quotes'); renderQuotes(); }
  catch (e) { toast(`載入報價單失敗：${e.message}`, 'error'); }
}

function renderQuotes() {
  const container = document.getElementById('quotes-list');
  const kw = (document.getElementById('quote-search')?.value || '').trim().toLowerCase();
  const rows = kw
    ? quotesCache.filter((q) => q.quote_no.toLowerCase().includes(kw) || q.customer_title.toLowerCase().includes(kw))
    : quotesCache;
  if (!rows.length) {
    container.innerHTML = `
      <div class="empty-state">
        ${ICO.cash.replace('nk-ico', 'nk-empty-ico')}
        <p>${kw ? '沒有符合的報價單' : '尚無報價單'}</p>
        <p class="subtle text-sm">${kw ? '換個關鍵字試試' : '點「＋ 新增報價單」開第一張'}</p>
      </div>`;
    return;
  }
  const { visible, rest } = limitSlice('quotes', rows);
  container.innerHTML = visible.map((q) => {
    const st = quoteStatus(q);
    return `
    <article class="a-row">
      <div class="a-row-main">
        <div class="a-row-title">
          <h3 class="card-title">${escapeHtml(q.customer_title)}</h3>
          <span class="badge badge-${st.badge}">${st.label}</span>
          ${q.deal_status ? `<span class="badge badge-${q.deal_status === 'won' ? 'confirmed' : 'cancelled'}">${QUOTE_DEAL_LABEL[q.deal_status]}</span>` : ''}
        </div>
        <div class="a-row-sub">
          <div class="meta">
            <span class="meta-item tnum" style="font-family:'Archivo','Noto Sans TC',sans-serif;">${escapeHtml(q.quote_no)}</span>
            <span class="meta-item">${ICO.cash} NT$ ${Number(q.total).toLocaleString()}</span>
            <span class="meta-item">${ICO.calendar} ${escapeHtml(q.quote_date)}</span>
            <span class="meta-item">效期至 ${escapeHtml(q.valid_until)}</span>
          </div>
        </div>
      </div>
      <div class="a-row-actions">
        <button class="btn btn-dark btn-sm" data-qact="preview" data-qid="${q.id}">預覽</button>
        <button class="btn btn-ghost btn-sm" data-qact="copylink" data-qid="${q.id}">複製連結</button>
        ${q.voided_at ? '' : `
        <button class="btn btn-ghost btn-sm" data-qact="edit" data-qid="${q.id}">編輯</button>
        <button class="btn btn-ghost btn-sm" data-qact="deal-won" data-qid="${q.id}">${q.deal_status === 'won' ? '取消成交標記' : '標記成交'}</button>
        <button class="btn btn-ghost btn-sm" data-qact="deal-lost" data-qid="${q.id}">${q.deal_status === 'lost' ? '取消未成交標記' : '標記未成交'}</button>`}
        <button class="btn btn-ghost btn-sm" data-qact="duplicate" data-qid="${q.id}">複製新單</button>
        ${q.voided_at ? '' : `<button class="btn btn-danger btn-sm" data-qact="void" data-qid="${q.id}">作廢</button>`}
      </div>
    </article>`;
  }).join('') + moreButtonHtml('quotes', rest);
  bindLoadMore(container, () => renderQuotes());
  container.querySelectorAll('[data-qact]').forEach((b) =>
    b.addEventListener('click', () => onQuoteAction(b.dataset.qact, Number(b.dataset.qid))));
}

async function onQuoteAction(act, id) {
  const q = quotesCache.find((x) => x.id === id);
  if (!q) return;
  if (act === 'preview') { openQuotePreview(q); return; }
  if (act === 'copylink') {
    const url = `${location.origin}/q/${q.token}`;
    try { await navigator.clipboard.writeText(url); toast('連結已複製', 'success'); }
    catch { prompt('複製連結', url); }
    return;
  }
  if (act === 'edit' || act === 'duplicate') {
    try {
      const full = await api(`/api/admin/quotes/${id}`);
      openQuoteDrawer(act === 'edit' ? 'edit' : 'create', full);
    } catch (e) { toast(`載入失敗：${e.message}`, 'error'); }
    return;
  }
  if (act === 'void') {
    if (!confirm(`作廢 ${q.quote_no}？作廢後不可編輯，公開頁會顯示「已作廢」。`)) return;
    try { await api(`/api/admin/quotes/${id}/void`, { method: 'POST' }); toast('已作廢', 'success'); loadQuotes(); }
    catch (e) { toast(`作廢失敗：${e.message}`, 'error'); }
    return;
  }
  if (act === 'deal-won' || act === 'deal-lost') {
    const target = act === 'deal-won' ? 'won' : 'lost';
    const next = q.deal_status === target ? null : target;   // 再點一次＝清除標記
    try { await api(`/api/admin/quotes/${id}/deal`, { method: 'POST', body: { deal_status: next } }); loadQuotes(); }
    catch (e) { toast(`標記失敗：${e.message}`, 'error'); }
  }
}

// 報價單預覽：手機（窄螢幕，或橫放的矮螢幕）照舊開新分頁；平板／電腦開懸浮視窗（玻璃遮罩，點遮罩／Esc／✕ 關閉）
const QP_NEW_TAB_MQ = '(max-width: 767px), (max-height: 500px)';
function openQuotePreview(q) {
  const url = `/q/${q.token}`;
  if (matchMedia(QP_NEW_TAB_MQ).matches) { window.open(url, '_blank'); return; }
  const frame = document.getElementById('qp-frame');
  document.getElementById('qp-title').textContent = `報價單預覽 · ${q.quote_no}`;
  frame.title = `報價單 ${q.quote_no} 預覽`;
  frame.src = url;
  document.getElementById('quote-preview').style.display = 'grid';
  document.addEventListener('keydown', qpOnKey);
  document.getElementById('qp-close').focus();
}
function closeQuotePreview() {
  document.getElementById('quote-preview').style.display = 'none';
  document.getElementById('qp-frame').src = 'about:blank';   // 停止載入、釋放內容
  document.removeEventListener('keydown', qpOnKey);
}
function qpOnKey(e) { if (e.key === 'Escape') closeQuotePreview(); }
document.getElementById('qp-close').addEventListener('click', closeQuotePreview);
closeOnBackdrop(document.getElementById('quote-preview'), closeQuotePreview);
// 焦點在 iframe 內時按鍵不會冒泡到後台頁 → 同源頁載入後也掛 Esc
document.getElementById('qp-frame').addEventListener('load', (e) => {
  try { e.target.contentWindow.addEventListener('keydown', qpOnKey); } catch {}
});

// 建單/編輯 drawer：mode 'create'（可帶入來源單＝複製新單，日期重設）| 'edit'（帶原單含日期）
function openQuoteDrawer(mode, quote) {
  const isEdit = mode === 'edit';
  const q = quote || null;
  const p = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  const d30 = new Date(now.getTime() + 30 * 86400000);
  const plus30Str = `${d30.getFullYear()}-${p(d30.getMonth() + 1)}-${p(d30.getDate())}`;
  const qd = isEdit ? q.quote_date : todayStr;
  const vu = isEdit ? q.valid_until : plus30Str;

  document.getElementById('drawer-title').textContent = isEdit ? `編輯 ${q.quote_no}` : '新增報價單';
  document.getElementById('drawer-content').innerHTML = `
    <div class="mb-3"><label class="form-label">客戶抬頭 *</label>
      <input id="qd-title" class="form-input" style="width:100%;" value="${q ? escapeHtml(q.customer_title) : ''}"></div>
    <div class="flex gap-3 flex-wrap mb-3">
      <div><label class="form-label">客戶統編</label><input id="qd-taxid" class="form-input" value="${q ? escapeHtml(q.customer_tax_id || '') : ''}"></div>
      <div><label class="form-label">聯絡人</label><input id="qd-contact" class="form-input" value="${q ? escapeHtml(q.contact_name || '') : ''}"></div>
      <div><label class="form-label">電話</label><input id="qd-phone" class="form-input" value="${q ? escapeHtml(q.contact_phone || '') : ''}"></div>
    </div>
    <div class="mb-2"><label class="form-label">品項 *（品名／規格／數量／單位／未稅單價）</label>
      <div id="qd-items"></div>
      <button type="button" id="qd-add-item" class="btn btn-ghost btn-sm">＋ 加一列</button></div>
    <div class="flex gap-3 flex-wrap mb-3">
      <div><label class="form-label">報價日期</label><input id="qd-date" type="date" class="form-input" value="${escapeHtml(qd)}"></div>
      <div><label class="form-label">有效期限</label><input id="qd-valid" type="date" class="form-input" value="${escapeHtml(vu)}"></div>
    </div>
    <div class="mb-3"><label class="form-label">付款條件</label>
      <input id="qd-payment" class="form-input" style="width:100%;" placeholder="例：簽約後 7 日內電匯 50%，課程結束付清尾款" value="${q ? escapeHtml(q.payment_terms || '') : ''}"></div>
    <div class="mb-3"><label class="form-label">交貨期</label>
      <input id="qd-delivery" class="form-input" style="width:100%;" placeholder="例：雙方確認後 14 日內開課" value="${q ? escapeHtml(q.delivery_terms || '') : ''}"></div>
    <div class="mb-3"><label class="form-label">備註</label>
      <textarea id="qd-notes" class="form-input" style="width:100%;" rows="2">${q ? escapeHtml(q.notes || '') : ''}</textarea></div>
    <div class="flex items-center gap-4 flex-wrap mb-3" id="qd-totals" style="font-variant-numeric:tabular-nums;"></div>
    <button id="qd-save" class="btn btn-primary">${isEdit ? '儲存變更' : '建立報價單'}</button>`;

  const itemsBox = document.getElementById('qd-items');
  function recalc() {
    let subtotal = 0;
    itemsBox.querySelectorAll('.qd-item-row').forEach((row) => {
      const qty = Number(row.querySelector('.qd-i-qty').value);
      const price = Number(row.querySelector('.qd-i-price').value);
      const ok = Number.isFinite(qty) && qty > 0 && Number.isInteger(price) && price >= 0;
      const amount = ok ? Math.round(qty * price) : 0;
      row.querySelector('.qd-i-amount').textContent = ok ? `NT$ ${amount.toLocaleString()}` : '—';
      subtotal += amount;
    });
    const tax = Math.round(subtotal * 0.05);
    document.getElementById('qd-totals').innerHTML =
      `<span class="subtle">合計（未稅）NT$ ${subtotal.toLocaleString()}</span>
       <span class="subtle">營業稅 5% NT$ ${tax.toLocaleString()}</span>
       <span style="font-family:'Archivo','Noto Sans TC',sans-serif;font-weight:800;">含稅總計 NT$ ${(subtotal + tax).toLocaleString()}</span>`;
  }
  function addRow(it) {
    const row = document.createElement('div');
    row.className = 'qd-item-row flex gap-2 flex-wrap mb-2';
    row.innerHTML = `
      <input class="form-input qd-i-name" placeholder="品名 *" style="flex:2;min-width:130px;" value="${it ? escapeHtml(it.name) : ''}">
      <input class="form-input qd-i-spec" placeholder="規格" style="flex:2;min-width:110px;" value="${it ? escapeHtml(it.spec || '') : ''}">
      <input class="form-input qd-i-qty" type="number" min="0" step="0.5" placeholder="數量" style="width:80px;" value="${it ? escapeHtml(String(it.qty)) : 1}">
      <input class="form-input qd-i-unit" placeholder="單位" style="width:70px;" value="${it ? escapeHtml(it.unit || '') : ''}">
      <input class="form-input qd-i-price" type="number" min="0" step="1" placeholder="單價(未稅)" style="width:110px;" value="${it != null && it.unit_price != null ? escapeHtml(String(it.unit_price)) : ''}">
      <span class="qd-i-amount subtle" style="align-self:center;min-width:90px;text-align:right;"></span>
      <button type="button" class="btn btn-ghost btn-sm qd-i-del">✕</button>`;
    row.querySelector('.qd-i-del').addEventListener('click', () => { row.remove(); recalc(); });
    row.querySelectorAll('input').forEach((el) => el.addEventListener('input', recalc));
    itemsBox.appendChild(row);
  }
  (q?.items?.length ? q.items : [null]).forEach(addRow);
  recalc();
  document.getElementById('qd-add-item').addEventListener('click', () => addRow(null));

  document.getElementById('qd-save').addEventListener('click', async () => {
    const btn = document.getElementById('qd-save');
    btn.disabled = true;
    try {
      const body = {
        customer_title: document.getElementById('qd-title').value.trim(),
        customer_tax_id: document.getElementById('qd-taxid').value.trim(),
        contact_name: document.getElementById('qd-contact').value.trim(),
        contact_phone: document.getElementById('qd-phone').value.trim(),
        quote_date: document.getElementById('qd-date').value,
        valid_until: document.getElementById('qd-valid').value,
        payment_terms: document.getElementById('qd-payment').value.trim(),
        delivery_terms: document.getElementById('qd-delivery').value.trim(),
        notes: document.getElementById('qd-notes').value.trim(),
        items: [...itemsBox.querySelectorAll('.qd-item-row')].map((row) => ({
          name: row.querySelector('.qd-i-name').value.trim(),
          spec: row.querySelector('.qd-i-spec').value.trim(),
          qty: Number(row.querySelector('.qd-i-qty').value),
          unit: row.querySelector('.qd-i-unit').value.trim(),
          unit_price: Number(row.querySelector('.qd-i-price').value),
        })),
      };
      if (isEdit) await api(`/api/admin/quotes/${q.id}`, { method: 'PUT', body });
      else await api('/api/admin/quotes', { method: 'POST', body });
      toast(isEdit ? '報價單已更新' : '報價單已建立', 'success');
      document.getElementById('drawer').style.display = 'none';
      loadQuotes();
    } catch (e) { toast(`儲存失敗：${e.message}`, 'error'); }
    finally { btn.disabled = false; }
  });

  document.getElementById('drawer-sub').style.display = 'none';
  document.getElementById('drawer').style.display = 'block';
}

document.getElementById('quote-new').addEventListener('click', () => openQuoteDrawer('create'));
document.getElementById('quote-search').addEventListener('input', () => { _shownMap.delete('quotes'); renderQuotes(); });

// ===== 方案頁籤：套裝方案（一列一個套裝；同堂數可以有好幾個價）=====
let planList = [];       // 伺服器最後一次回的全部套裝（含停用）
let planToggling = false;

const closePlanDrawer = () => { document.getElementById('drawer').style.display = 'none'; };

async function loadPackagePlans() {
  try {
    const d = await api('/api/admin/package-plans');
    planList = Array.isArray(d?.plans) ? d.plans : [];
    renderPackagePlans();
  } catch (e) {
    toast(`載入套裝方案失敗：${e.message}`, 'error');
    if (planList.length) return;   // 已經有資料：保留畫面，不換成失敗狀態
    document.getElementById('plans-summary-row').hidden = true;
    document.getElementById('plans-list').innerHTML = '<div class="empty-state"><p>載入失敗，請稍後再試</p></div>';
  }
}

function renderPackagePlans() {
  document.getElementById('plans-summary').textContent = summaryText(planList);
  document.getElementById('plans-summary-row').hidden = !planList.length;   // 後半句說明寫在版面上，手機寬度會收起
  const box = document.getElementById('plans-list');
  if (!planList.length) {
    box.innerHTML = '<div class="empty-state"><p>還沒有套裝方案。按「＋ 新增套裝」建立第一個。</p></div>';
    return;
  }
  const row = (p) => {
    const t = planRowParts(p);
    const who = escapeHtml(t.name ? `${t.title} ${t.name}` : t.title);
    return `<div class="pk-row${p.isActive ? '' : ' pk-off'}" data-plan-id="${p.id}">
      <div class="pk-main"><span class="pk-title">${escapeHtml(t.title)}</span>${t.name ? `<span class="pk-tag">${escapeHtml(t.name)}</span>` : ''}<span class="pk-st">${t.status}</span></div>
      <div class="pk-num-cell pk-unit"><span class="pk-cap">每堂</span><span class="pk-num">${t.unit}</span></div>
      <div class="pk-num-cell pk-total"><span class="pk-cap">總價</span><span class="pk-num">${t.total}</span></div>
      <div class="pk-formula">${t.formula}</div>
      <div class="pk-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-plan-edit="${p.id}" aria-label="編輯 ${who}">編輯</button>
        <button type="button" class="btn btn-ghost btn-sm" data-plan-toggle="${p.id}" aria-label="${t.toggleLabel} ${who}">${t.toggleLabel}</button>
      </div>
    </div>`;
  };
  box.innerHTML = `<div class="pk-box">${groupPlans(planList).map((g) => `<div class="pk-group">${g.label}</div>${g.plans.map(row).join('')}`).join('')}</div>`;
}

async function togglePlanActive(id, btn) {
  const p = planList.find((x) => x.id === id);
  if (!p || planToggling) return;
  planToggling = true;
  btn.disabled = true;
  try {
    await api(`/api/admin/package-plans/${id}`, { method: 'PATCH', body: { isActive: !p.isActive } });
    toast(p.isActive ? '已停用，不會再出現在「新增方案」的選單' : '已啟用', 'success');
  } catch (e) {
    toast(planErrorMessage(e.data?.error) || `失敗：${e.message}`, 'error');
  } finally {
    planToggling = false;
    btn.disabled = false;       // 重讀也失敗（斷線）時畫面不會重畫，按鈕不能卡住
    await loadPackagePlans();   // 成功或失敗都以伺服器為準重畫
  }
}

// 新增（plan 傳 null）與編輯共用同一個側欄；編輯多一顆「刪除」
function openPlanDrawer(plan) {
  const isEdit = !!plan;
  const form = formFromPlan(plan);
  const content = document.getElementById('drawer-content');
  document.getElementById('drawer-title').textContent = isEdit ? '編輯套裝方案' : '新增套裝方案';
  document.getElementById('drawer-sub').style.display = 'none';
  content.innerHTML = `
    <form id="pkf-form" novalidate>
      <div class="form-label" id="pkf-type-label">類型</div>
      <div class="pkf-types" role="radiogroup" aria-labelledby="pkf-type-label">
        <button type="button" class="pp-opt" role="radio" data-pkf-type="1on1">一對一</button>
        <button type="button" class="pp-opt" role="radio" data-pkf-type="1on2">一對二</button>
      </div>
      <div class="pkf-grid">
        <label class="pkf-field"><span class="form-label">堂數</span>
          <input id="pkf-total" class="form-input pkf-num" type="text" inputmode="numeric" autocomplete="off" value="${escapeHtml(form.total)}"></label>
        <label class="pkf-field"><span class="form-label">每堂單價</span>
          <span class="pkf-money"><span class="pkf-cur">NT$</span><input id="pkf-unit" class="pkf-num" type="text" inputmode="numeric" autocomplete="off" value="${escapeHtml(form.unit)}"></span></label>
      </div>
      <p id="pkf-calc" class="pkf-calc" aria-live="polite"></p>
      <label class="pkf-field" style="margin-top:16px;"><span class="form-label">名稱（可空）</span>
        <input id="pkf-name" class="form-input" type="text" maxlength="20" autocomplete="off" value="${escapeHtml(form.name)}"></label>
      <p class="pkf-hint">同一種堂數有好幾個價格時，用名稱分辨，例如「舊生價」「體驗價」。</p>
      <label class="pkf-check"><input id="pkf-active" type="checkbox"${form.isActive ? ' checked' : ''}><span>啟用（出現在「新增方案」的選單裡）</span></label>
      <p class="pkf-note">改價、停用或刪除只影響之後新開的方案，已經開給會員的不會變。</p>
      <div class="pkf-actions">
        <button id="pkf-save" type="submit" class="btn btn-primary">儲存</button>
        <button id="pkf-cancel" type="button" class="btn btn-ghost">取消</button>
        ${isEdit ? '<span class="pkf-spacer"></span><button id="pkf-delete" type="button" class="btn pkf-del">刪除</button>' : ''}
      </div>
    </form>`;

  const el = (id) => document.getElementById(id);
  const inputs = { total: el('pkf-total'), unit: el('pkf-unit'), name: el('pkf-name') };
  let sessionType = form.sessionType;
  const read = () => ({ sessionType, total: inputs.total.value, unit: inputs.unit.value, name: inputs.name.value, isActive: el('pkf-active').checked });
  const paint = () => {
    content.querySelectorAll('[data-pkf-type]').forEach((b) => b.setAttribute('aria-checked', b.dataset.pkfType === sessionType ? 'true' : 'false'));
    el('pkf-calc').textContent = formCalcText(read());
  };
  const setInvalid = (field, on) => {
    const input = inputs[field];
    if (on) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
    if (field === 'unit') input.closest('.pkf-money').classList.toggle('pkf-bad', on);
  };
  content.querySelectorAll('[data-pkf-type]').forEach((b) => b.addEventListener('click', () => { sessionType = b.dataset.pkfType; paint(); }));
  for (const field of Object.keys(inputs)) inputs[field].addEventListener('input', () => { setInvalid(field, false); paint(); });
  el('pkf-cancel').addEventListener('click', closePlanDrawer);

  let busy = false;
  const formEl = el('pkf-form');
  // 請求回來時側欄可能已經換成別的內容（另一個套裝、報價單、場次名單）：只關自己這一個，清單一律重讀
  const closeAndReload = () => { if (formEl.isConnected) closePlanDrawer(); loadPackagePlans(); };

  formEl.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy) return;
    const r = planFromForm(read());
    if (!r.ok) {
      toast(r.message, 'error');
      setInvalid(r.field, true);
      inputs[r.field].focus();
      return;
    }
    busy = true;
    formEl.querySelector('#pkf-save').disabled = true;
    try {
      if (isEdit) await api(`/api/admin/package-plans/${plan.id}`, { method: 'PATCH', body: r.plan });
      else await api('/api/admin/package-plans', { method: 'POST', body: r.plan });
      toast(isEdit ? '套裝已更新' : '套裝已新增', 'success');
      closeAndReload();
    } catch (e) {
      const code = e.data?.error;
      toast(planErrorMessage(code) || `儲存失敗：${e.message}`, 'error');
      if (code === 'plan_not_found') closeAndReload();   // 已經被別人刪掉
    } finally {
      busy = false;
      formEl.querySelector('#pkf-save').disabled = false;
    }
  });

  if (isEdit) el('pkf-delete').addEventListener('click', async () => {
    if (busy) return;
    const t = planRowParts(plan);
    const who = t.name ? `${t.title}・${t.name}` : t.title;
    if (!confirm(`確定刪除「${who}」（每堂 ${t.unit}）？\n刪除後不會再出現在「新增方案」的選單；已經開給會員的方案不受影響。`)) return;
    busy = true;
    try {
      await api(`/api/admin/package-plans/${plan.id}`, { method: 'DELETE' });
      toast('套裝已刪除', 'success');
      closeAndReload();
    } catch (e) {
      const code = e.data?.error;
      toast(planErrorMessage(code) || `刪除失敗：${e.message}`, 'error');
      if (code === 'plan_not_found') closeAndReload();
    } finally {
      busy = false;
    }
  });

  paint();
  document.getElementById('drawer').style.display = 'block';
  // 焦點移進側欄：新增直接從堂數開始打；編輯停在類型按鈕（不放輸入框，手機才不會一打開就跳鍵盤）
  if (isEdit) content.querySelector('[data-pkf-type][aria-checked="true"]')?.focus();
  else inputs.total.focus();
}

document.getElementById('plan-new').addEventListener('click', () => openPlanDrawer(null));
document.getElementById('plans-list').addEventListener('click', (ev) => {
  const editBtn = ev.target.closest('[data-plan-edit]');
  if (editBtn) {
    const p = planList.find((x) => x.id === Number(editBtn.dataset.planEdit));
    if (p) openPlanDrawer(p);
    return;
  }
  const toggleBtn = ev.target.closest('[data-plan-toggle]');
  if (toggleBtn) togglePlanActive(Number(toggleBtn.dataset.planToggle), toggleBtn);
});

// 後台分頁切換：點頁籤只顯示對應 panel（各區塊資料已於上方一次載入）。
document.querySelectorAll('#admin-tabs .tab').forEach((t) => {
  t.addEventListener('click', () => {
    const id = t.dataset.atab;
    document.querySelectorAll('#admin-tabs .tab').forEach((x) => x.classList.toggle('tab-active', x === t));
    document.querySelectorAll('[id^="apanel-"]').forEach((p) => p.classList.toggle('hidden', p.id !== `apanel-${id}`));
    if (id === 'plans') loadPackagePlans();
    window.scrollTo({ top: 0 });
  });
});

// 系統操作「?」說明彈窗。按鈕平常也會自動跑(截止=每小時整點)，按鈕只是立刻跑一次。
const HELP_CONTENT = {
  deadlines: {
    title: '立即處理截止',
    html: `
      <p class="subtle mb-3">給「報名截止」的<strong>團體課程場次</strong>做成班判定。系統<strong>每小時整點</strong>也會自動跑；此按鈕只是立刻跑一次。</p>
      <ol style="padding-left:18px;list-style:decimal;line-height:1.8;">
        <li>找出「報名中」且<strong>報名截止時間已到</strong>的場次。</li>
        <li>已確認人數 <strong>≥ 最低成班人數</strong> → <strong>成班</strong>，通知該堂教練「成班」（學員報名成功時已通知，不再重複）。</li>
        <li>人數不足 → <strong>未開課（取消）</strong>，所有報名改未錄取、退回折扣碼使用次數，通知學員與教練「未開課」。</li>
      </ol>
      <p class="subtle" style="font-size:12px;margin-top:10px;">註：當天請假者不計入成班人數；僅適用團體課程，與 1對1 預約無關。</p>`,
  },
};
function openHelp(key) {
  const c = HELP_CONTENT[key];
  if (!c) return;
  let ov = document.getElementById('help-overlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'help-overlay';
    ov.className = 'overlay';
    ov.style.display = 'none';
    ov.innerHTML = `
      <div class="modal-panel" style="max-width:460px;position:relative;">
        <button id="help-close" class="text-slate-400 hover:text-slate-700 text-xl leading-none" style="position:absolute;top:14px;right:16px;">✕</button>
        <h3 class="section-title" id="help-title" style="margin-bottom:12px;"></h3>
        <div id="help-body" class="text-sm"></div>
      </div>`;
    document.body.appendChild(ov);
    ov.addEventListener('click', (e) => { if (e.target === ov) ov.style.display = 'none'; });
    ov.querySelector('#help-close').addEventListener('click', () => { ov.style.display = 'none'; });
  }
  ov.querySelector('#help-title').textContent = c.title;
  ov.querySelector('#help-body').innerHTML = c.html;
  ov.style.display = 'grid';
}
document.querySelectorAll('.help-btn').forEach((b) => b.addEventListener('click', () => openHelp(b.dataset.help)));

