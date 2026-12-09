// 會員存檔觸發 Google 事件文字更新、失敗清單與重送 API。
// server 需帶 LINE_MOCK=1 GCAL_MOCK=1 GMAIL_MOCK=1，且與本測試共用同一個 DB_PATH。
import assert from 'node:assert/strict';
import { db, nowLocal } from '../src/db/connection.js';
import { getSetting, setSetting } from '../src/services/discountService.js';
import { eventIdForBooking } from '../src/services/gcalSync.js';
import { hashPassword } from '../src/services/auth.js';

const BASE = process.env.BASE || 'http://localhost:3000';
async function req(method, path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.99.9.8' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }

console.log('[gcal-text-sync-api test] start');
const origCalId = getSetting('gcal_calendar_id') || '';
const cleanup = () => db.exec(`
  DELETE FROM gcal_text_queue WHERE booking_id IN (SELECT id FROM bookings WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gtsa-%')));
  DELETE FROM auth_sessions WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gtsa-%');
  DELETE FROM bookings WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gtsa-%'));
  DELETE FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gtsa-%');
  DELETE FROM users WHERE email LIKE 'gtsa-%';
`);
cleanup();
db.exec('DELETE FROM gcal_text_queue');
setSetting('gcal_calendar_id', 'gtsa-cal@group.calendar.google.com');

const cUid = Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('GTSA C','gtsa-c@x.com','coach')").run().lastInsertRowid);
const cId = Number(db.prepare("INSERT INTO coaches (user_id, display_name, is_active) VALUES (?, 'GTSA教練', 1)").run(cUid).lastInsertRowid);
const dUid = Number(db.prepare("INSERT INTO users (name,email,role,is_admin,password_hash) VALUES ('GTSA D','gtsa-d@x.com','coach',0,?)").run(hashPassword('coachpass123')).lastInsertRowid);
db.prepare("INSERT INTO coaches (user_id, display_name, is_active) VALUES (?, 'GTSA-D', 1)").run(dUid);
const mId = Number(db.prepare("INSERT INTO users (name,email,role,phone) VALUES ('GTSA會員','gtsa-m@x.com','user','0911333001')").run().lastInsertRowid);
const nId = Number(db.prepare("INSERT INTO users (name,email,role,phone) VALUES ('GTSA同行','gtsa-n@x.com','user','0911333002')").run().lastInsertRowid);
const uToken = 'gtsa-user-session-token';
db.prepare("INSERT INTO auth_sessions (token, user_id, expires_at) VALUES (?,?,?)").run(uToken, mId, '2099-01-01T00:00:00');

const insB = db.prepare("INSERT INTO bookings (coach_id, member_id, member2_id, start_at, end_at, status, session_type, original_amount) VALUES (?,?,?,?,?, 'confirmed','1on1', 1500)");
const mkB = (member, member2, day) => {
  const id = Number(insB.run(cId, member, member2, `2033-04-${day}T10:00:00`, `2033-04-${day}T11:00:00`).lastInsertRowid);
  db.prepare('UPDATE bookings SET gcal_event_id = ? WHERE id = ?').run(eventIdForBooking(id), id);
  return id;
};
const bk1 = mkB(mId, null, '01');
const bk2 = mkB(nId, mId, '02');

const seedFailed = (id) => db.prepare(
  "INSERT OR REPLACE INTO gcal_text_queue (booking_id, source, attempts, rev, last_error, last_status, last_tried_at, queued_at) VALUES (?, 'sweep', 3, 1, 'HTTP 403: gtsa', 403, ?, ?)"
).run(id, nowLocal(), nowLocal());
const qrow = (id) => db.prepare('SELECT * FROM gcal_text_queue WHERE booking_id = ?').get(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitGone(id, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (!qrow(id)) return true; await sleep(100); } return false; }

const login = await req('POST', '/api/auth/login', { body: { email: 'admin@chinup.local', password: 'admin1234' } });
const token = login.data?.token;
const dToken = (await req('POST', '/api/auth/login', { body: { email: 'gtsa-d@x.com', password: 'coachpass123' } })).data?.token;
expect('登入都成功', () => { assert.ok(token); assert.ok(dToken); });

// 1) 權限
for (const [m, p] of [['GET', '/api/admin/gcal-sync-failures'], ['POST', '/api/admin/gcal-sync-failures/retry']]) {
  const r1 = await req(m, p); const r2 = await req(m, p, { token: uToken }); const r3 = await req(m, p, { token: dToken });
  expect(`${m} ${p}：未登入 401、客人 403、非管理者教練 403`, () => {
    assert.deepEqual([r1.status, r2.status, r3.status], [401, 403, 403]);
  });
}

// 2) 失敗清單
seedFailed(bk1); seedFailed(bk2);
const list = await req('GET', '/api/admin/gcal-sync-failures', { token });
expect('失敗清單：分組與項目內容', () => {
  assert.equal(list.status, 200);
  assert.equal(list.data.count, 2);
  assert.equal(list.data.groups.length, 1);
  const g = list.data.groups[0];
  assert.equal(g.kind, 'forbidden'); assert.equal(g.raw, 'HTTP 403: gtsa'); assert.equal(g.count, 2);
  assert.deepEqual(g.items[0], { bookingId: bk1, startAt: db.prepare('SELECT start_at FROM bookings WHERE id = ?').get(bk1).start_at, coachName: 'GTSA教練', memberName: 'GTSA會員', companionName: null });
  assert.equal(g.items[1].companionName, 'GTSA會員'); assert.equal(g.items[1].memberName, 'GTSA同行');
});

// 3) 只改生日、姓名手機一樣
const e3 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { name: 'GTSA會員', phone: '0911333001', birthday: '1990-01-01' } });
await sleep(600);
expect('存一樣的姓名手機、只改生日 → 不排入', () => {
  assert.equal(e3.status, 200);
  assert.equal(qrow(bk1)?.attempts, 3); assert.equal(qrow(bk2)?.attempts, 3);
});

// 4) 只改 email
const e4 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { email: 'gtsa-m2@x.com' } });
await sleep(600);
expect('只改 email → 不排入', () => {
  assert.equal(e4.status, 200);
  assert.equal(qrow(bk1)?.attempts, 3); assert.equal(qrow(bk2)?.attempts, 3);
});

// 5) 改姓名
const e5 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { name: 'GTSA會員改' } });
const g1 = await waitGone(bk1); const g2 = await waitGone(bk2);
expect('改姓名 → 主客人與同行的預約都被排入並處理', () => {
  assert.equal(e5.status, 200); assert.equal(e5.data.name, 'GTSA會員改');
  assert.equal(g1, true); assert.equal(g2, true);
});

// 6) 只改手機
seedFailed(bk1); seedFailed(bk2);
const e6 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { phone: '0911333009' } });
const h1 = await waitGone(bk1); const h2 = await waitGone(bk2);
expect('只改手機 → 兩筆都被排入並處理', () => { assert.equal(e6.status, 200); assert.equal(h1, true); assert.equal(h2, true); });

// 7) 前後空白、內容一樣
seedFailed(bk1); seedFailed(bk2);
const e7 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { name: '  GTSA會員改  ' } });
await sleep(600);
expect('姓名只差前後空白 → 不排入', () => {
  assert.equal(e7.status, 200);
  assert.equal(qrow(bk1)?.attempts, 3); assert.equal(qrow(bk2)?.attempts, 3);
});

// 8) 日曆同步關閉
setSetting('gcal_calendar_id', '');
seedFailed(bk1);
const e8 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { name: 'GTSA會員三' } });
await sleep(600);
expect('日曆同步關閉：存檔成功、不排入', () => {
  assert.equal(e8.status, 200); assert.equal(e8.data.name, 'GTSA會員三');
  assert.equal(qrow(bk1)?.attempts, 3);
});
setSetting('gcal_calendar_id', 'gtsa-cal@group.calendar.google.com');

// 9) 重送
db.exec('DELETE FROM gcal_text_queue');
seedFailed(bk1);
const rt = await req('POST', '/api/admin/gcal-sync-failures/retry', { token });
const rg = await waitGone(bk1);
const after = await req('GET', '/api/admin/gcal-sync-failures', { token });
expect('重送：retried=1、處理後清單清空', () => {
  assert.equal(rt.status, 200); assert.equal(rt.data.retried, 1);
  assert.equal(rg, true); assert.equal(after.data.count, 0);
});

// 10) 既有驗證不變
seedFailed(bk1);
const e10 = await req('PATCH', `/api/admin/users/${mId}`, { token, body: { phone: '0911333002' } });
await sleep(600);
expect('手機被別人用 → 409 phone_taken 且不排入', () => {
  assert.equal(e10.status, 409); assert.equal(e10.data.error, 'phone_taken');
  assert.equal(qrow(bk1)?.attempts, 3);
});

cleanup();
setSetting('gcal_calendar_id', origCalId);
console.log('[gcal-text-sync-api test] done');
