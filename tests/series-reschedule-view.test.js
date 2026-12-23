// 連續預約改期：確認清單與完成提示的純函式。
import assert from 'node:assert/strict';
import { seriesConfirmHtml, seriesDoneText } from '../public/series-reschedule-view.js';
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[series-reschedule-view test] start');
const text = (h) => h.replace(/<[^>]*>/g, '\n').split('\n').map((s) => s.trim()).filter(Boolean);
const moves = [
  { id: 1, from: '2027-04-13T14:00:00', to: '2027-04-15T16:00:00' },
  { id: 2, from: '2027-04-20T14:00:00', to: '2027-04-22T16:00:00' },
];
const stays = [
  { id: 3, from: '2027-05-04T14:00:00', to: '2027-05-06T16:00:00', reason: 'conflict' },
  { id: 4, from: '2027-05-11T14:00:00', to: '2027-05-13T16:00:00', reason: 'past' },
  { id: 5, from: '2027-05-18T16:00:00', to: '2027-05-18T16:00:00', reason: 'same' },
];

expect('會改與不會改的都列出來，附原因', () => {
  assert.deepEqual(text(seriesConfirmHtml({ memberName: '林小安', moves, stays })), [
    '林小安的連續預約，2 堂會改期：',
    '04/13（二）14:00 → 04/15（四）16:00', '04/20（二）14:00 → 04/22（四）16:00',
    '3 堂不會改（維持原時間）：',
    '05/04（二）14:00：05/06 16:00 已有預約', '05/11（二）14:00：05/13 16:00 已經過了', '05/18（二）16:00：本來就是這個時間',
    '確定全部改期', '返回',
  ]);
});
expect('全部都能改 → 不出現「不會改」那段', () => {
  const h = seriesConfirmHtml({ memberName: '林小安', moves, stays: [] });
  assert.ok(!h.includes('不會改')); assert.ok(h.includes('id="bke-series-go"')); assert.ok(h.includes('id="bke-series-back"'));
});
expect('一堂都不能改 → 說明沒有可以改的，只有「返回」', () => {
  const h = seriesConfirmHtml({ memberName: '林小安', moves: [], stays: [stays[0]] });
  assert.deepEqual(text(h), ['林小安的連續預約，沒有可以改期的堂次', '1 堂不會改（維持原時間）：', '05/04（二）14:00：05/06 16:00 已有預約', '返回']);
  assert.ok(!h.includes('bke-series-go'));
});
expect('姓名有特殊字元會跳脫', () => {
  const h = seriesConfirmHtml({ memberName: '<b>安</b>', moves, stays: [] });
  assert.ok(h.includes('&lt;b&gt;安&lt;/b&gt;')); assert.ok(!h.includes('<b>安'));
});
expect('完成提示寫實際數字', () => {
  assert.equal(seriesDoneText({ moved: [1, 2], stays: [] }), '已改期 2 堂');
  assert.equal(seriesDoneText({ moved: [1, 2], stays: [stays[0]] }), '已改期 2 堂，1 堂維持原時間');
});
console.log('[series-reschedule-view test] done');
