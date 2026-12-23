// 教練後台「編輯預約」視窗的動作清單（純函式，不碰 DOM，node 可測）。
// 一個動作一行；會展開的那幾行帶 aria-expanded，點了之後 #bke-panel 移到那一行下面。
const row = (id, text, { open = false, danger = false } = {}) =>
  `<button type="button" id="${id}" class="bke-item${danger ? ' bke-item-danger' : ''}"${open ? ' aria-expanded="false" aria-controls="bke-panel"' : ''}>${text}${open ? '<i class="bke-chev" aria-hidden="true"></i>' : ''}</button>`;

export function bookingMenuHtml({ sessionType, hasCompanion, recurring }) {
  const duo = sessionType === '1on2';
  return `<div class="bke-menu">
      ${row('bke-resched-btn', '改時段', { open: true })}
      <div id="bke-panel" class="bke-panel" hidden></div>
      ${row('bke-reassign-btn', '改客人/方案', { open: true })}
      ${duo ? row('bke-mate-btn', '設定同行', { open: true }) : ''}
      ${duo && hasCompanion ? row('bke-mate-clear-btn', '移除同行') : ''}
      ${row('bke-cancel-btn', '取消預約', { danger: true })}
      ${recurring ? row('bke-cancel-group-btn', '取消全部預約', { danger: true }) : ''}
    </div>`;
}
