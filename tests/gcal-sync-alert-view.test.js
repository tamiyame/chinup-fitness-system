// 後台 Google 同步警示列：畫面文字的純函式。
import assert from 'node:assert/strict';
import { REASONS, fmtWhen, fmtTried, titleHtml, groupHtml, alertHtml } from '../public/gcal-sync-alert-view.js';
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[gcal-sync-alert-view test] start');

const g = (o = {}) => ({ kind: 'forbidden', raw: 'HTTP 403: The caller does not have permission', count: 3, lastTriedAt: '2026-12-09T10:15:00',
  items: [
    { bookingId: 1, startAt: '2026-12-03T14:00:00', coachName: '教練甲', memberName: '林小安', companionName: null },
    { bookingId: 2, startAt: '2026-12-10T14:00:00', coachName: '教練甲', memberName: '林小安', companionName: null },
    { bookingId: 3, startAt: '2026-12-17T14:00:00', coachName: '教練甲', memberName: '林小安', companionName: '陳小禾' },
  ], ...o });

expect('沒有失敗 → 空字串', () => { assert.equal(alertHtml({ count: 0, groups: [] }), ''); assert.equal(alertHtml(null), ''); });
expect('日期格式', () => {
  assert.equal(fmtWhen('2026-12-03T14:00:00'), '12/03（四）14:00');
  assert.equal(fmtWhen('2027-01-01T09:30:00'), '01/01（五）09:30');
  assert.equal(fmtTried('2026-12-09T10:15:00'), '12/09 10:15');
  assert.equal(fmtWhen(''), ''); assert.equal(fmtTried(null), '');
});
expect('六種原因的白話文字', () => {
  assert.deepEqual(Object.keys(REASONS).sort(), ['auth', 'forbidden', 'network', 'other', 'rate_limit', 'server', 'time_mismatch']);
  assert.equal(REASONS.network.title, '連不上 Google');
  assert.equal(REASONS.auth.title, 'Google 金鑰無效或過期');
  assert.equal(REASONS.forbidden.title, '沒有這個日曆的編輯權限');
  assert.equal(REASONS.forbidden.hint, '日曆要共用給服務帳號，並允許「進行變更」。');
  assert.equal(REASONS.rate_limit.title, 'Google 流量限制');
  assert.equal(REASONS.server.title, 'Google 伺服器錯誤');
  assert.equal(REASONS.time_mismatch.title, 'Google 上的時間和系統不一樣');
  assert.equal(REASONS.time_mismatch.hint, '為了不動到預約，先不更新。把兩邊的時間對齊後，再按「重新同步」。');
  assert.equal(REASONS.other.title, '其他錯誤');
});
expect('標題帶筆數', () => assert.equal(titleHtml(3), '<span>Google 行事曆有 <b>3</b> 筆預約沒更新成功</span>'));
expect('收合：按鈕寫「看原因」、內容藏起來', () => {
  const h = alertHtml({ count: 3, groups: [g()] });
  assert.ok(h.includes('id="gsa-toggle" aria-expanded="false"')); assert.ok(h.includes('>看原因<'));
  assert.ok(h.includes('id="gsa-body" hidden')); assert.ok(h.includes('id="gsa-retry">重新同步<'));
});
expect('展開：按鈕寫「收起」、內容出現', () => {
  const h = alertHtml({ count: 3, groups: [g()] }, { open: true });
  assert.ok(h.includes('aria-expanded="true"')); assert.ok(h.includes('>收起<')); assert.ok(!h.includes('id="gsa-body" hidden'));
});
expect('一組的內容：原因、筆數、處理方式、原始錯誤、預約、最後嘗試', () => {
  const h = groupHtml(g());
  for (const s of ['沒有這個日曆的編輯權限', '<span>3 筆</span>', '日曆要共用給服務帳號，並允許「進行變更」。',
    'HTTP 403: The caller does not have permission', '12/03（四）14:00', '教練甲 × 林小安', '教練甲 × 林小安＋陳小禾', '最後嘗試 12/09 10:15']) assert.ok(h.includes(s), s);
  assert.equal(h.split('class="gsa-li"').length - 1, 3);
  assert.ok(!h.includes('另有'));
});
expect('超過列出的筆數 → 另有 N 筆', () => assert.ok(groupHtml(g({ count: 62 })).includes('另有 59 筆')));
expect('不認得的分類 → 當成其他錯誤', () => assert.ok(groupHtml(g({ kind: 'whatever' })).includes('其他錯誤')));
expect('沒有原始錯誤 → 不出現那一行', () => assert.ok(!groupHtml(g({ raw: null })).includes('gsa-raw')));
expect('姓名與錯誤訊息要跳脫', () => {
  const h = groupHtml(g({ raw: '<img src=x onerror=1>', items: [{ bookingId: 9, startAt: '2026-12-03T14:00:00', coachName: '<i>甲</i>', memberName: '<b>安</b>', companionName: '"禾"' }], count: 1 }));
  assert.ok(!h.includes('<img')); assert.ok(!h.includes('<b>安</b>')); assert.ok(!h.includes('<i>甲</i>'));
  assert.ok(h.includes('&lt;b&gt;安&lt;/b&gt;')); assert.ok(h.includes('&quot;禾&quot;'));
});
console.log('[gcal-sync-alert-view test] done');
