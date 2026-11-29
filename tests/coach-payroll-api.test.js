// 教練端薪資預估 API：權限、代選教練、期別驗證、與後台逐欄一致、駐場明細不含距離備註。
// server 需帶 LINE_MOCK=1 GCAL_MOCK=1 GMAIL_MOCK=1。
import assert from 'node:assert/strict';
import { db } from '../src/db/connection.js';
import { hashPassword } from '../src/services/auth.js';
const BASE = process.env.BASE || 'http://localhost:3000';
async function req(method, path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.99.9.9' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }

console.log('[coach-payroll-api test] start');
const cleanup = () => db.exec(`
  DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpea-%');
  DELETE FROM bookings WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpea-%'));
  DELETE FROM shift_attendance WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpea-%'));
  DELETE FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'cpea-%');
  DELETE FROM users WHERE email LIKE 'cpea-%';
`);
cleanup();
const cUid = Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('CPEA C','cpea-c@x.com','coach')").run().lastInsertRowid);
const cId = Number(db.prepare("INSERT INTO coaches (user_id, display_name, is_active, hourly_rate) VALUES (?, 'CPEA-C', 1, 400)").run(cUid).lastInsertRowid);
const dUid = Number(db.prepare("INSERT INTO users (name,email,role,is_admin,password_hash) VALUES ('CPEA D','cpea-d@x.com','coach',0,?)").run(hashPassword('coachpass123')).lastInsertRowid);
const dId = Number(db.prepare("INSERT INTO coaches (user_id, display_name, is_active) VALUES (?, 'CPEA-D', 1)").run(dUid).lastInsertRowid);
const uUid = Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('CPEA U','cpea-u@x.com','user')").run().lastInsertRowid);
const insB = db.prepare("INSERT INTO bookings (coach_id, member_id, start_at, end_at, status, session_type, original_amount) VALUES (?,?,?,?, 'confirmed','1on1', 1500)");
insB.run(cId, uUid, '2033-01-10T10:00:00', '2033-01-10T11:00:00');
insB.run(cId, uUid, '2033-01-12T10:00:00', '2033-01-12T11:00:00');
db.prepare("INSERT INTO bookings (coach_id, member_id, start_at, end_at, status, session_type, original_amount) VALUES (?,?,?,?, 'confirmed','1on1', 1000)").run(dId, uUid, '2033-01-10T14:00:00', '2033-01-10T15:00:00');
db.prepare("INSERT INTO shift_attendance (coach_id, work_date, start_time, end_time, hours, source, distance_m, note) VALUES (?, '2033-01-11','18:00','20:00', 2, 'manual', 35, '測試備註')").run(cId);

const login = await req('POST', '/api/auth/login', { body: { email: 'admin@chinup.local', password: 'admin1234' } });
const token = login.data?.token;
const dToken = (await req('POST', '/api/auth/login', { body: { email: 'cpea-d@x.com', password: 'coachpass123' } })).data?.token;
// role='user' 無法登入（user_login_disabled），直接寫一筆 session 模擬客人身分。
const uToken = 'cpea-user-session-token';
db.prepare("INSERT INTO auth_sessions (token, user_id, expires_at) VALUES (?,?,?)").run(uToken, uUid, new Date(Date.now() + 3600_000).toISOString());
expect('登入都成功', () => { assert.ok(token); assert.ok(dToken); assert.ok(uToken); });

const noTok = await req('GET', '/api/coach/me/payroll?period=2033-02');
const asUser = await req('GET', '/api/coach/me/payroll?period=2033-02', { token: uToken });
const c = await req('GET', `/api/coach/me/payroll?period=2033-02&coachId=${cId}`, { token });
const d = await req('GET', '/api/coach/me/payroll?period=2033-02', { token: dToken });
const dAsC = await req('GET', `/api/coach/me/payroll?period=2033-02&coachId=${cId}`, { token: dToken });
const bad = await req('GET', '/api/coach/me/payroll?period=2033-02&coachId=99999999', { token });
const badP = await req('GET', `/api/coach/me/payroll?period=2033-13&coachId=${cId}`, { token });
const def = await req('GET', `/api/coach/me/payroll?coachId=${cId}`, { token });
const adm = await req('GET', '/api/admin/payroll?period=2033-02', { token });

expect('未登入 → 401', () => assert.equal(noTok.status, 401));
expect('客人身分 → 403 coach_only', () => { assert.equal(asUser.status, 403); assert.equal(asUser.data.error, 'coach_only'); });
expect('駐場明細沒有距離和備註', () => {
  assert.equal(c.data.coach.shift.details.length, 1);
  assert.deepEqual(Object.keys(c.data.coach.shift.details[0]).sort(), ['endTime', 'hours', 'source', 'startTime', 'workDate']);
});
expect('教練 D 拿到自己的', () => { assert.equal(d.status, 200); assert.equal(d.data.coach.coachId, dId); assert.equal(d.data.coach.oneOnOne.sessions, 1); });
expect('D 帶 C 的 coachId 仍是自己的', () => assert.equal(dAsC.data.coach.coachId, dId));
expect('管理者帶 coachId 拿到 C', () => { assert.equal(c.data.coach.coachId, cId); assert.equal(c.data.coach.oneOnOne.sessions, 2); });
expect('管理者帶不存在的 coachId → 404 coach_not_found', () => { assert.equal(bad.status, 404); assert.equal(bad.data.error, 'coach_not_found'); });
expect('period 格式錯 → 400 invalid_period', () => { assert.equal(badP.status, 400); assert.equal(badP.data.error, 'invalid_period'); });
expect('沒帶 period → 今天所屬的期別', () => assert.equal(def.data.period, def.data.currentPeriod));
expect('回傳沒有 coaches、totals', () => { assert.equal('coaches' in c.data, false); assert.equal('totals' in c.data, false); });
expect('與後台同一位教練同一期逐欄相同', () => {
  const a = adm.data.coaches.find((x) => x.coachId === cId);
  assert.ok(a);
  const m = c.data.coach;
  for (const k of ['sessions', 'revenue', 'pct', 'salary']) assert.equal(m.oneOnOne[k], a.oneOnOne[k], k);
  assert.equal(m.group.salary, a.group.salary);
  assert.equal(m.shift.salary, a.shift.salary);
  assert.equal(m.total, a.total);
});
expect('有 tier 區塊', () => { for (const k of ['applies','reached','target','done','booked','remaining','nextPct','gain']) assert.ok(k in c.data.tier); });

cleanup();
console.log('[coach-payroll-api test] done');
