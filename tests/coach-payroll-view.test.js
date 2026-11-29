// 教練後台「薪資預估」的畫面文字（public/coach-payroll-view.js，純函式，不需要瀏覽器）。
import assert from 'node:assert/strict';
const cv = await import('../public/coach-payroll-view.js');

function expect(label, fn) { try { fn(); console.log(`  ✓ ${label}`); } catch (e) { console.log(`  ✗ ${label}`); console.error(e); process.exitCode = 1; } }
console.log('[coach-payroll-view test] start');

const clone = (o) => JSON.parse(JSON.stringify(o));
const base = {
  period: '2026-12',
  range: { start: '2026-11-06', end: '2026-12-05' },
  currentPeriod: '2026-12',
  ended: false,
  settings: { threshold: 40, pctLow: 50, pctHigh: 60, groupPct: 50 },
  coach: {
    oneOnOne: { sessions: 38, revenue: 57000, unpriced: 0, future: 8, pct: 50, salary: 28500, details: [] },
    group: { headcount: 12, revenue: 6000, discount: 0, pct: 50, salary: 3000, details: [{}, {}, {}, {}] },
    shift: { hours: 6, rate: 200, salary: 1200, details: [] },
    total: 32700,
  },
  tier: { applies: true, reached: false, target: 41, done: 30, booked: 8, remaining: 3, nextPct: 60, gain: 5700 },
};
const zeroRevenue = clone(base);
zeroRevenue.coach.oneOnOne = { ...zeroRevenue.coach.oneOnOne, sessions: 0, revenue: 0 };
zeroRevenue.tier = { ...base.tier, done: 0, booked: 0, remaining: 41, gain: 0 };
const reached = clone(base);
reached.coach.oneOnOne.sessions = 42;
reached.tier = { applies: true, reached: true, target: 41, done: 37, booked: 5, remaining: 0, nextPct: 60, gain: 0 };
const endedLow = clone(base);
endedLow.ended = true;
endedLow.tier.booked = 0;
const nextPeriod = clone(base);
nextPeriod.period = '2027-01';
const noTier = clone(base);
noTier.tier = { applies: false, reached: false, target: 41, done: 0, booked: 0, remaining: 0, nextPct: 60, gain: 0 };
const zeroReached = clone(base);
zeroReached.settings.threshold = 0;
zeroReached.coach.oneOnOne.sessions = 0;
zeroReached.tier = { applies: true, reached: true, target: 1, done: 0, booked: 0, remaining: 0, nextPct: 60, gain: 0 };

expect('tierView：沒過門檻', () => {
  const v = cv.tierView(base);
  assert.equal(cv.plain(v.text), '再 3 堂，本期一對一全部改用 60%。照目前的實收算，會多 NT$5,700。');
  assert.deepEqual(v.text.filter((s) => s.b).map((s) => s.t), ['3 堂', '60%', 'NT$5,700']);
  assert.deepEqual(v.text.find((s) => s.up), { t: '3 堂', b: true, up: true });
  assert.deepEqual(v.legend, [{ kind: 'done', label: '已上', value: 30 }, { kind: 'booked', label: '已排', value: 8 }, { kind: 'left', label: '還差', value: 3 }]);
  assert.equal(v.goal, '滿 41 堂升 60%');
  assert.deepEqual([v.doneWidth, v.bookedWidth], [73.17, 19.51]);
});
expect('tierView：實收 0 不寫多領多少', () => assert.equal(cv.plain(cv.tierView(zeroRevenue).text), '再 41 堂，本期一對一全部改用 60%。'));
expect('tierView：過了門檻', () => {
  const v = cv.tierView(reached);
  assert.equal(cv.plain(v.text), '本期一對一共 42 堂，超過 40 堂，全部適用 60%。');
  assert.deepEqual(v.text.filter((s) => s.b).map((s) => s.t), ['60%']);
  assert.equal(v.goal, ''); assert.equal(v.legend.length, 2);
  assert.equal(Math.round(v.doneWidth + v.bookedWidth), 100);
});
expect('tierView：已結束沒過門檻', () => {
  const v = cv.tierView(endedLow);
  assert.equal(cv.plain(v.text), '這一期一對一共 38 堂，適用 50%（滿 41 堂才是 60%）。');
  assert.deepEqual(v.text.filter((s) => s.b).map((s) => s.t), ['50%']);
  assert.equal(v.goal, ''); assert.deepEqual(v.legend.map((l) => l.label), ['已上']);
  const withBooked = clone(endedLow); withBooked.tier.booked = 2;
  assert.deepEqual(cv.tierView(withBooked).legend.map((l) => l.label), ['已上', '已排']);
});
expect('tierView：已結束且過了門檻', () => {
  const x = clone(reached);
  x.ended = true;
  x.period = '2026-11';
  const v = cv.tierView(x);
  assert.equal(cv.plain(v.text), '這一期一對一共 42 堂，超過 40 堂，全部適用 60%。');
  assert.equal(v.goal, '');
  assert.equal(v.legend.some((l) => l.kind === 'left'), false);
});
expect('tierView：不是本期的未來期別用「這一期」', () => assert.match(cv.plain(cv.tierView(nextPeriod).text), /^再 \d+ 堂，這一期一對一全部改用 60%。/));
expect('tierView：沒有升階可言 → null', () => assert.equal(cv.tierView(noTier), null));
expect('tierView：0 堂且已過門檻（門檻設很低）寬度不是 NaN、不超過 100', () => {
  const v = cv.tierView(zeroReached);
  for (const w of [v.doneWidth, v.bookedWidth]) { assert.ok(Number.isFinite(w)); assert.ok(w <= 100); }
  assert.deepEqual([v.doneWidth, v.bookedWidth], [0, 0]);
});
expect('heroView：三種標題與附註', () => {
  const note = '已上完和已排定的都算在內；取消或改期，金額會跟著變動。';
  assert.deepEqual(cv.heroView(base), { label: '本期預估應發', amount: '32,700', note });
  assert.deepEqual(cv.heroView(nextPeriod), { label: '預估應發', amount: '32,700', note });
  assert.deepEqual(cv.heroView(endedLow), { label: '應發合計', amount: '32,700', note: '' });
});
expect('rowsView：三列固定、文字', () => {
  const r = cv.rowsView(base);
  assert.deepEqual(r.map((x) => [x.key, x.name, cv.plain(x.meta), x.amount]), [
    ['oneOnOne', '一對一', '38 堂・實收 NT$57,000・適用 50%', 'NT$28,500'],
    ['group', '團課', '4 場 12 人次・實收 NT$6,000・固定 50%', 'NT$3,000'],
    ['shift', '駐場', '6 小時・時薪 NT$200', 'NT$1,200'],
  ]);
  assert.deepEqual(r[0].meta.filter((s) => s.b).map((s) => s.t), ['38', 'NT$57,000', '50%']);
  assert.deepEqual(r[1].meta.filter((s) => s.b).map((s) => s.t), ['4', '12', 'NT$6,000', '50%']);
  assert.deepEqual(r[2].meta.filter((s) => s.b).map((s) => s.t), ['6', 'NT$200']);
  assert.deepEqual(r.map((x) => x.warn), [null, null, null]);
  assert.deepEqual(r.map((x) => x.count), [0, 4, 0]);
});
expect('rowsView：無單價、時薪未設定、全 0', () => {
  const a = clone(base);
  a.coach.oneOnOne.unpriced = 2;
  a.coach.shift.rate = null;
  const r = cv.rowsView(a);
  assert.equal(r[0].warn, '2 堂無單價');
  assert.equal(cv.plain(r[2].meta), '6 小時');
  assert.equal(r[2].warn, '時薪未設定');
  const z = clone(base);
  z.coach.oneOnOne = { sessions: 0, revenue: 0, unpriced: 0, future: 0, pct: 50, salary: 0, details: [] };
  z.coach.group = { headcount: 0, revenue: 0, discount: 0, pct: 50, salary: 0, details: [] };
  z.coach.shift = { hours: 0, rate: null, salary: 0, details: [] };
  const rz = cv.rowsView(z);
  assert.deepEqual(rz.map((x) => x.amount), ['NT$0', 'NT$0', 'NT$0']);
  assert.deepEqual(rz.map((x) => x.count), [0, 0, 0]);
  assert.equal(cv.plain(rz[2].meta), '0 小時');
  assert.equal(rz[2].warn, null);
});
expect('detailItems：一對一、團課、駐場各一筆的欄位', () => {
  const d = clone(base);
  d.coach.oneOnOne.details = [
    { bookingId: 1, startAt: '2026-11-12T09:00:00', memberName: '示範會員A', sessionType: '1on1', source: 'package', amount: 1500, unpriced: false, future: false },
    { bookingId: 2, startAt: '2026-12-01T18:30:00', memberName: '示範會員B', sessionType: '1on2', source: 'walkin', amount: 0, unpriced: true, future: true },
  ];
  d.coach.group.details = [
    { sessionId: 5, startAt: '2026-11-20T19:00:00', courseName: '示範團課', headcount: 4, revenue: 1800, discount: 200 },
    { sessionId: 6, startAt: '2026-11-21T19:00:00', courseName: '示範團課', headcount: 3, revenue: 1500, discount: 0 },
  ];
  d.coach.shift.details = [
    { workDate: '2026-11-12', startTime: '18:00', endTime: '20:00', hours: 2, source: 'manual' },
    { workDate: '2026-11-13', startTime: '09:00', endTime: '10:30', hours: 1.5, source: 'checkin' },
  ];
  const o = cv.detailItems(d, 'oneOnOne');
  assert.deepEqual(o[0], { when: '11/12', dow: '四', time: '09:00', title: '示範會員A', tag: '1對1', sub: '方案', status: { label: '已上', booked: false }, amount: 'NT$1,500' });
  assert.deepEqual(o[1], { when: '12/01', dow: '二', time: '18:30', title: '示範會員B', tag: '1對2', sub: '散客', status: { label: '已排', booked: true }, amount: '無單價' });
  const g = cv.detailItems(d, 'group');
  assert.equal(g[0].title, '示範團課');
  assert.equal(g[0].sub, '4 人・含折扣 −NT$200');
  assert.equal(g[1].sub, '3 人');
  assert.equal(g[0].status, null);
  assert.equal(g[0].when, '11/20'); assert.equal(g[0].time, '19:00'); assert.equal(g[0].amount, 'NT$1,800');
  const s = cv.detailItems(d, 'shift');
  assert.deepEqual(s[0], { when: '11/12', dow: '四', time: '18:00–20:00', title: '2 小時', tag: '', sub: '補登', status: null, amount: '' });
  assert.equal(s[1].title, '1.5 小時'); assert.equal(s[1].sub, '掃碼');
  assert.equal(cv.rowsView(d)[0].count, 2);
});
expect('shiftPeriod：跨年', () => { assert.equal(cv.shiftPeriod('2026-12', 1), '2027-01'); assert.equal(cv.shiftPeriod('2027-01', -1), '2026-12'); assert.equal(cv.shiftPeriod('2026-06', 0), '2026-06'); });
expect('periodLabel／moreLabel', () => {
  assert.deepEqual(cv.periodLabel(base), { name: '2026 年 12 月期', range: '2026/11/06 – 2026/12/05', isCurrent: true });
  assert.equal(cv.periodLabel(nextPeriod).isCurrent, false);
  assert.equal(cv.moreLabel('oneOnOne', 38), '顯示全部 38 堂');
  assert.equal(cv.moreLabel('group', 4), '顯示全部 4 場');
  assert.equal(cv.moreLabel('shift', 3), '顯示全部 3 筆');
  assert.equal(cv.DETAIL_PAGE, 20);
  assert.equal(cv.FOOT_NOTE, '薪資週期為上月 6 號至當月 5 號。團課和駐場不算進一對一的堂數門檻。');
});
expect('nt／時數取兩位小數', () => {
  assert.equal(cv.nt(32700), 'NT$32,700');
  const d = clone(base); d.coach.shift.hours = 2.3333;
  assert.equal(cv.plain(cv.rowsView(d)[2].meta), '2.33 小時・時薪 NT$200');
});
