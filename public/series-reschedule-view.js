// 教練後台「連續預約改期」：確認清單與完成提示（純函式，不碰 DOM，node 可測）。
import { fmtWhen, fmtTried as fmtShort } from './gcal-sync-alert-view.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const stayText = (s) => ({
  conflict: `${fmtShort(s.to)} 已有預約`,
  past: `${fmtShort(s.to)} 已經過了`,
  same: '本來就是這個時間',
}[s.reason] || '');

/** 預覽結果 → 確認清單。沒有可以改的就不給「確定全部改期」。 */
export function seriesConfirmHtml({ memberName, moves, stays }) {
  const list = (items, cls = '') => `<ul class="bke-series${cls}">${items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>`;
  return `
    <div id="bke-series-title" class="bke-sub" tabindex="-1">${esc(memberName)}的連續預約，${moves.length ? `${moves.length} 堂會改期：` : '沒有可以改期的堂次'}</div>
    ${moves.length ? list(moves.map((m) => `${fmtWhen(m.from)} → ${fmtWhen(m.to)}`)) : ''}
    ${stays.length ? `<div class="bke-sub">${stays.length} 堂不會改（維持原時間）：</div>${list(stays.map((s) => `${fmtWhen(s.from)}：${stayText(s)}`), ' bke-series-stay')}` : ''}
    <div class="bke-grid">
      ${moves.length ? '<button type="button" id="bke-series-go" class="bke-btn bke-btn-pri">確定全部改期</button>' : ''}
      <button type="button" id="bke-series-back" class="bke-btn">返回</button>
    </div>`;
}

export function seriesDoneText({ moved, stays }) {
  return `已改期 ${moved.length} 堂${stays.length ? `，${stays.length} 堂維持原時間` : ''}`;
}
