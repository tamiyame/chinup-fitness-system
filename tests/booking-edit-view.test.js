// 「編輯預約」視窗的動作清單（純函式）：一個動作一行，會展開的帶 aria-expanded。
import assert from 'node:assert/strict';
import { bookingMenuHtml } from '../public/booking-edit-view.js';
import { seriesConfirmHtml } from '../public/series-reschedule-view.js';
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[booking-edit-view test] start');
// 每一行 → [id, 文字, 會不會展開, 是不是取消類]
const rows = (h) => [...h.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, a, t]) => [/id="([^"]+)"/.exec(a)[1], t.replace(/<[^>]*>/g, ''), a.includes('aria-expanded="false"'), a.includes('bke-item-danger')]);
const TIME = ['bke-resched-btn', '改時段', true, false], WHO = ['bke-reassign-btn', '改客人/方案', true, false], ONE = ['bke-cancel-btn', '取消預約', false, true], ALL = ['bke-cancel-group-btn', '取消全部預約', false, true];

expect('單筆一對一：三行', () => assert.deepEqual(rows(bookingMenuHtml({ sessionType: '1on1', hasCompanion: false, recurring: false })), [TIME, WHO, ONE]));
expect('連續預約：多「取消全部預約」，排最後', () => assert.deepEqual(rows(bookingMenuHtml({ sessionType: '1on1', hasCompanion: false, recurring: true })), [TIME, WHO, ONE, ALL]));
expect('一對二還沒設同行：只有「設定同行」', () => assert.deepEqual(rows(bookingMenuHtml({ sessionType: '1on2', hasCompanion: false, recurring: false })), [TIME, WHO, ['bke-mate-btn', '設定同行', true, false], ONE]));
expect('一對二已有同行：多「移除同行」，直接執行、不展開', () => assert.deepEqual(rows(bookingMenuHtml({ sessionType: '1on2', hasCompanion: true, recurring: true })), [TIME, WHO, ['bke-mate-btn', '設定同行', true, false], ['bke-mate-clear-btn', '移除同行', false, false], ONE, ALL]));
expect('一對一就算資料裡有同行也不出現同行那兩行', () => assert.ok(!bookingMenuHtml({ sessionType: '1on1', hasCompanion: true, recurring: false }).includes('同行')));
expect('展開區只有一個，一開始是收起來的', () => {
  const h = bookingMenuHtml({ sessionType: '1on1', hasCompanion: false, recurring: true });
  assert.equal(h.split('id="bke-panel"').length, 2); assert.match(h, /id="bke-panel"[^>]* hidden/);
});
expect('視窗裡的按鈕只用這一套樣式，不混用 .btn-primary／.btn-secondary／.btn-danger', () => {
  const h = bookingMenuHtml({ sessionType: '1on2', hasCompanion: true, recurring: true }) + seriesConfirmHtml({ memberName: '林小安', moves: [{ from: '2027-04-13T14:00:00', to: '2027-04-15T16:00:00' }], stays: [] });
  assert.doesNotMatch(h, /btn-(primary|secondary|danger)/);
  assert.ok([...h.matchAll(/<button([^>]*)>/g)].every(([, a]) => /class="bke-(item|btn)[ "]/.test(a)));
});
console.log('[booking-edit-view test] done');
