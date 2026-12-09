// 後台 Google 行事曆同步警示列：畫面文字的純函式（不碰 DOM，node 可測）。
const WD = ['日', '一', '二', '三', '四', '五', '六'];

/** 錯誤分類 → 白話原因與處理方式。 */
export const REASONS = {
  network:    { title: '連不上 Google',             hint: '多半是暫時的，稍後按「重新同步」。' },
  auth:       { title: 'Google 金鑰無效或過期',      hint: '服務帳號金鑰要重新設定。' },
  forbidden:  { title: '沒有這個日曆的編輯權限',     hint: '日曆要共用給服務帳號，並允許「進行變更」。' },
  rate_limit: { title: 'Google 流量限制',           hint: '短時間送太多，稍後按「重新同步」。' },
  server:     { title: 'Google 伺服器錯誤',         hint: '稍後按「重新同步」。' },
  time_mismatch: { title: 'Google 上的時間和系統不一樣', hint: '為了不動到預約，先不更新。把兩邊的時間對齊後，再按「重新同步」。' },
  other:      { title: '其他錯誤',                  hint: '把下面那行原始訊息給工程人員。' },
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');

/** 'YYYY-MM-DDTHH:MM:SS'（台北牆鐘）→ '12/03（四）14:00' */
export function fmtWhen(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || '');
  if (!m) return '';
  const wd = WD[new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay()];
  return `${m[2]}/${m[3]}（${wd}）${m[4]}:${m[5]}`;
}
/** → '12/09 10:15' */
export function fmtTried(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso || '');
  return m ? `${m[2]}/${m[3]} ${m[4]}:${m[5]}` : '';
}

export function titleHtml(count) {
  return `<span>Google 行事曆有 <b>${Number(count)}</b> 筆預約沒更新成功</span>`;
}

export function groupHtml(g) {
  const r = REASONS[g.kind] || REASONS.other;
  const rows = (g.items || []).map((it) => `
      <li class="gsa-li">
        <span class="gsa-when">${esc(fmtWhen(it.startAt))}</span>
        <span class="gsa-who">${esc(it.coachName)} × ${esc(it.memberName)}${it.companionName ? '＋' + esc(it.companionName) : ''}</span>
      </li>`).join('');
  const more = g.count - (g.items || []).length;
  return `
    <section class="gsa-group">
      <div class="gsa-reason">${esc(r.title)} <span>${Number(g.count)} 筆</span></div>
      <div class="gsa-hint">${esc(r.hint)}</div>
      ${g.raw ? `<div class="gsa-raw">${esc(g.raw)}</div>` : ''}
      <ul class="gsa-list">${rows}</ul>
      <div class="gsa-foot">
        <span>${more > 0 ? `另有 ${more} 筆` : ''}</span>
        <span>最後嘗試 ${esc(fmtTried(g.lastTriedAt))}</span>
      </div>
    </section>`;
}

/** 整條警示列的 HTML；count 為 0 回空字串（呼叫端把容器藏起來）。 */
export function alertHtml(data, { open = false } = {}) {
  if (!data || !data.count) return '';
  return `
    <div class="gsa-head">
      <div class="gsa-title" id="gsa-title">${titleHtml(data.count)}</div>
      <div class="gsa-actions">
        <button type="button" class="gsa-btn" id="gsa-toggle" aria-expanded="${open}" aria-controls="gsa-body">${open ? '收起' : '看原因'}</button>
        <button type="button" class="gsa-btn gsa-btn-go" id="gsa-retry">重新同步</button>
      </div>
    </div>
    <div class="gsa-body" id="gsa-body"${open ? '' : ' hidden'}>${(data.groups || []).map(groupHtml).join('')}</div>`;
}
