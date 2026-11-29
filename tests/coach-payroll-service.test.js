// 單一教練薪資與門檻進度 service：tierProgress／computeCoachPayroll。
import assert from 'node:assert/strict';
const { db } = await import('../src/db/connection.js');
const { setSetting, getSetting } = await import('../src/services/discountService.js');
const { computePayroll, computeCoachPayroll, tierProgress } = await import('../src/services/payrollService.js');

function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[coach-payroll-service test] start');

const KEYS = ['payroll_tier_threshold', 'payroll_pct_low', 'payroll_pct_high', 'payroll_group_pct'];
const saved = Object.fromEntries(KEYS.map((k) => [k, getSetting(k)]));
[40, 50, 60, 50].forEach((v, i) => setSetting(KEYS[i], String(v)));

const cleanup = () => db.exec(`
  DELETE FROM bookings WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpes-%'));
  DELETE FROM shift_attendance WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpes-%'));
  DELETE FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpes-%');
  DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpes-%');
  DELETE FROM users WHERE email LIKE 'cpes-%';
`);
cleanup();

const NOW = '2032-01-20T12:00:00';
const cuid = (email) => Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('教練帳',?,'coach')").run(email).lastInsertRowid);
const mkCoach = (email, name, active, rate = null) => {
  const u = cuid(email);
  return { u, id: Number(db.prepare('INSERT INTO coaches (user_id, display_name, is_active, hourly_rate) VALUES (?,?,?,?)').run(u, name, active, rate).lastInsertRowid) };
};
const cA = mkCoach('cpes-a@x.com', 'CPES教練A', 1, 200);
const A = cA.id;
const B = mkCoach('cpes-b@x.com', 'CPES教練B', 1).id;
const Z = mkCoach('cpes-z@x.com', 'CPES教練Z', 0).id;
const M = Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('CPES會員','cpes-m@x.com','user')").run().lastInsertRowid);
const addBooking = (startAt, orig = 1000, disc = null) =>
  db.prepare(`INSERT INTO bookings (coach_id, member_id, start_at, end_at, status, session_type, original_amount, discount_amount)
              VALUES (?,?,?,?, 'confirmed','1on1',?,?)`)
    .run(A, M, startAt, startAt.slice(0, 11) + String(Number(startAt.slice(11, 13)) + 1).padStart(2, '0') + startAt.slice(13), orig, disc);
addBooking('2032-01-10T10:00:00');
addBooking('2032-01-12T10:00:00', 1000, 100);
addBooking('2032-01-15T10:00:00');
addBooking('2032-01-18T10:00:00', null);
addBooking('2032-01-25T10:00:00');
addBooking('2032-02-03T10:00:00');
db.prepare(`INSERT INTO shift_attendance (coach_id, shift_id, work_date, start_time, end_time, hours, source, distance_m, note, created_by)
  VALUES (?, NULL, '2032-01-11', '18:00', '20:00', 2, 'manual', 35, '測試備註', ?)`).run(A, cA.u);

const P = { threshold: 40, pctLow: 50, pctHigh: 60 };
expect('tierProgress：沒過門檻', () => assert.deepEqual(
  tierProgress({ sessions: 38, future: 8, revenue: 57000, salary: 28500 }, P),
  { applies: true, reached: false, target: 41, done: 30, booked: 8, remaining: 3, nextPct: 60, gain: 5700 }));
expect('tierProgress：剛好等於門檻還不算過', () => {
  const t = tierProgress({ sessions: 40, future: 0, revenue: 40000, salary: 20000 }, P);
  assert.equal(t.reached, false); assert.equal(t.remaining, 1);
});
expect('tierProgress：過了門檻 → remaining 0、gain 0', () => {
  const t = tierProgress({ sessions: 42, future: 5, revenue: 42000, salary: 25200 }, P);
  assert.deepEqual([t.reached, t.remaining, t.gain, t.done, t.booked], [true, 0, 0, 37, 5]);
});
expect('tierProgress：兩個 % 一樣或高的比較低 → applies false、gain 0', () => {
  assert.equal(tierProgress({ sessions: 5, future: 0, revenue: 5000, salary: 2500 }, { threshold: 40, pctLow: 50, pctHigh: 50 }).applies, false);
  const t = tierProgress({ sessions: 5, future: 0, revenue: 5000, salary: 3000 }, { threshold: 40, pctLow: 60, pctHigh: 50 });
  assert.deepEqual([t.applies, t.gain], [false, 0]);
});
expect('tierProgress：門檻 0 → 目標 1；0 堂時還差 1', () => {
  const t = tierProgress({ sessions: 0, future: 0, revenue: 0, salary: 0 }, { threshold: 0, pctLow: 50, pctHigh: 60 });
  assert.deepEqual([t.target, t.remaining, t.gain, t.reached], [1, 1, 0, false]);
});
expect('computeCoachPayroll：與 computePayroll 同一位教練逐欄相同（駐場明細除外）', () => {
  const mine = computeCoachPayroll({ coachId: A, period: '2032-02' });
  const row = computePayroll({ period: '2032-02' }).coaches.find((c) => c.coachId === A);
  assert.deepEqual(mine.coach.oneOnOne, row.oneOnOne);
  assert.deepEqual(mine.coach.group, row.group);
  assert.deepEqual([mine.coach.shift.hours, mine.coach.shift.rate, mine.coach.shift.salary], [row.shift.hours, row.shift.rate, row.shift.salary]);
  assert.equal(mine.coach.total, row.total);
  assert.deepEqual(mine.settings, { threshold: 40, pctLow: 50, pctHigh: 60, groupPct: 50 });
  assert.deepEqual(mine.range, { start: '2032-01-06', end: '2032-02-05' });
});
expect('computeCoachPayroll：數字與已上／已排（照 NOW 分）', () => {
  const r = computeCoachPayroll({ coachId: A, period: '2032-02', now: NOW });
  assert.deepEqual([r.coach.oneOnOne.sessions, r.coach.oneOnOne.revenue, r.coach.oneOnOne.unpriced, r.coach.oneOnOne.future], [6, 4900, 1, 2]);
  assert.deepEqual([r.coach.oneOnOne.pct, r.coach.oneOnOne.salary, r.coach.shift.salary, r.coach.total], [50, 2450, 400, 2850]);
  assert.deepEqual(r.tier, { applies: true, reached: false, target: 41, done: 4, booked: 2, remaining: 35, nextPct: 60, gain: 490 });
  assert.deepEqual(r.coach.oneOnOne.details.map((d) => d.future), [false, false, false, false, true, true]);
});
expect('computeCoachPayroll：沒資料的啟用教練與停用教練都回全 0', () => {
  for (const id of [B, Z]) {
    const r = computeCoachPayroll({ coachId: id, period: '2032-02', now: NOW });
    assert.deepEqual([r.coach.coachId, r.coach.oneOnOne.sessions, r.coach.group.headcount, r.coach.shift.hours, r.coach.total], [id, 0, 0, 0, 0]);
    assert.deepEqual([r.coach.oneOnOne.details, r.coach.group.details, r.coach.shift.details], [[], [], []]);
    assert.equal(r.tier.remaining, 41);
  }
});
expect('computePayroll：停用又沒資料的教練仍不列出（原行為不變）', () => {
  assert.equal(computePayroll({ period: '2032-02' }).coaches.some((c) => c.coachId === Z), false);
});
expect('computeCoachPayroll：currentPeriod／ended', () => {
  assert.equal(computeCoachPayroll({ coachId: A, period: '2032-02', now: '2032-01-20T12:00:00' }).ended, false);
  assert.equal(computeCoachPayroll({ coachId: A, period: '2032-02', now: '2032-02-05T23:00:00' }).ended, false);
  assert.equal(computeCoachPayroll({ coachId: A, period: '2032-02', now: '2032-02-06T00:00:00' }).ended, true);
  assert.equal(computeCoachPayroll({ coachId: A, period: '2032-02', now: '2032-01-20T12:00:00' }).currentPeriod, '2032-02');
});
expect('computeCoachPayroll：駐場明細只有五個欄位', () => {
  const d = computeCoachPayroll({ coachId: A, period: '2032-02', now: NOW }).coach.shift.details;
  assert.equal(d.length, 1);
  assert.deepEqual(Object.keys(d[0]).sort(), ['endTime', 'hours', 'source', 'startTime', 'workDate']);
  assert.deepEqual(d[0], { workDate: '2032-01-11', startTime: '18:00', endTime: '20:00', hours: 2, source: 'manual' });
});
expect('computeCoachPayroll：教練不存在 → coach_not_found；期別錯 → invalid_period', () => {
  assert.throws(() => computeCoachPayroll({ coachId: 999999, period: '2032-02' }), /coach_not_found/);
  assert.throws(() => computeCoachPayroll({ coachId: A, period: '2032-13' }), /invalid_period/);
});
expect('回傳裡沒有別的教練與全店合計', () => {
  const r = computeCoachPayroll({ coachId: A, period: '2032-02', now: NOW });
  assert.equal('coaches' in r, false); assert.equal('totals' in r, false);
});

cleanup();
for (const k of KEYS) setSetting(k, saved[k] ?? '');
