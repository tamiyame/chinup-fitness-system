// gcalTextSync：改會員資料後更新 Google 事件文字（排入、單筆處理、錯誤分類）。
import assert from 'node:assert/strict';
process.env.GCAL_MOCK = '1';
const { db, nowLocal } = await import('../src/db/connection.js');
const { getSetting, setSetting } = await import('../src/services/discountService.js');
const { __mockCalls, __mockGetQueue, __mockPatchQueue, getEvent, patchEvent } = await import('../src/services/gcalClient.js');
const { eventIdForBooking, buildEventBody } = await import('../src/services/gcalSync.js');
const T = await import('../src/services/gcalTextSync.js');

function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
async function expectA(label, fn){ try{await fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[gcal-text-sync test] start');
const origCalId = getSetting('gcal_calendar_id') || '';
const origFlag = getSetting('gcal_text_backfill_done');
const CAL = 'gts-cal@group.calendar.google.com';
const cleanup = () => db.exec(`
  DELETE FROM gcal_text_queue;
  DELETE FROM bookings WHERE coach_id IN (SELECT id FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gts-%'));
  DELETE FROM coaches WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'gts-%');
  DELETE FROM users WHERE email LIKE 'gts-%';
`);
cleanup();
setSetting('gcal_calendar_id', CAL);
const reset = () => { __mockCalls.length = 0; __mockGetQueue.length = 0; __mockPatchQueue.length = 0; };
const callsOf = (fn) => __mockCalls.filter((c) => c.fn === fn);
const qrow = (id) => db.prepare('SELECT * FROM gcal_text_queue WHERE booking_id = ?').get(id);
const qput = (id, o = {}) => db.prepare(
  'INSERT OR REPLACE INTO gcal_text_queue (booking_id, source, attempts, rev, last_error, last_status, last_tried_at, queued_at) VALUES (?,?,?,?,?,?,?,?)'
).run(id, o.source || 'edit', o.attempts || 0, o.rev || 1, o.last_error ?? null, o.last_status ?? null, o.last_tried_at ?? null, o.queued_at || nowLocal());

const mU = Number(db.prepare("INSERT INTO users (name,email,role,phone) VALUES ('林小安','gts-m@x.com','user','0911222001')").run().lastInsertRowid);
const nU = Number(db.prepare("INSERT INTO users (name,email,role,phone) VALUES ('陳小禾','gts-n@x.com','user','0911222002')").run().lastInsertRowid);
const cU = Number(db.prepare("INSERT INTO users (name,email,role) VALUES ('教練甲','gts-c@x.com','coach')").run().lastInsertRowid);
const coachId = Number(db.prepare("INSERT INTO coaches (user_id, display_name, is_active) VALUES (?, '教練甲', 1)").run(cU).lastInsertRowid);
const insB = db.prepare("INSERT INTO bookings (coach_id, member_id, member2_id, start_at, end_at, status, session_type, original_amount, gcal_event_id) VALUES (?,?,?,?,?,?,?,1500,?)");
const mk = (member, member2, day, status, withEvent) => {
  const id = Number(insB.run(coachId, member, member2, `2033-03-${day}T10:00:00`, `2033-03-${day}T11:00:00`, status, member2 ? '1on2' : '1on1', null).lastInsertRowid);
  if (withEvent) db.prepare('UPDATE bookings SET gcal_event_id = ? WHERE id = ?').run(eventIdForBooking(id), id);
  return id;
};
const b1 = mk(mU, null, '01', 'confirmed', true);   // 林小安當主客人
const b2 = mk(nU, mU, '02', 'confirmed', true);     // 林小安當同行
const b3 = mk(mU, null, '03', 'cancelled', true);   // 已取消
const b4 = mk(mU, null, '04', 'confirmed', false);  // 還沒有事件
const b5 = mk(nU, null, '05', 'confirmed', true);   // 與林小安無關

// --- gcalClient ---
await expectA('getEvent 模擬：預設回 confirmed 空白事件並記錄呼叫', async () => {
  reset();
  const r = await getEvent(CAL, 'chinupbk000000001');
  assert.deepEqual(r, { ok: true, event: { id: 'chinupbk000000001', status: 'confirmed', summary: '', description: '' } });
  assert.deepEqual(callsOf('getEvent')[0].args, { calendarId: CAL, eventId: 'chinupbk000000001' });
});
await expectA('patchEvent 模擬：記錄 fields、不夾帶其他欄位', async () => {
  reset();
  const r = await patchEvent(CAL, 'chinupbk000000001', { summary: 'S', description: 'D' });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(callsOf('patchEvent')[0].args, { calendarId: CAL, eventId: 'chinupbk000000001', fields: { summary: 'S', description: 'D' } });
});
await expectA("GCAL_MOCK='fail'：getEvent／patchEvent 都回 ok:false", async () => {
  process.env.GCAL_MOCK = 'fail';
  try { assert.equal((await getEvent(CAL, 'x')).ok, false); assert.equal((await patchEvent(CAL, 'x', {})).ok, false); }
  finally { process.env.GCAL_MOCK = '1'; }
});

// --- 排入 ---
expect('排入：主客人與同行的預約都排，已取消／沒有事件／無關的不排', () => {
  db.exec('DELETE FROM gcal_text_queue');
  assert.equal(T.enqueueMemberBookings(mU), 2);
  assert.deepEqual(db.prepare('SELECT booking_id FROM gcal_text_queue ORDER BY booking_id').all().map((r) => r.booking_id), [b1, b2]);
  const r = qrow(b1);
  assert.equal(r.source, 'edit'); assert.equal(r.attempts, 0); assert.equal(r.rev, 1); assert.ok(r.queued_at);
});
expect('排入：已在清單的次數歸零、錯誤清空、來源改 edit、rev 加一', () => {
  qput(b1, { source: 'sweep', attempts: 3, rev: 4, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: '2033-01-01T00:00:00' });
  T.enqueueMemberBookings(mU);
  const r = qrow(b1);
  assert.equal(r.source, 'edit'); assert.equal(r.attempts, 0); assert.equal(r.rev, 5);
  assert.equal(r.last_error, null); assert.equal(r.last_status, null); assert.equal(r.last_tried_at, null);
});
expect('排入：日曆同步關閉時回 0、不寫入', () => {
  db.exec('DELETE FROM gcal_text_queue'); setSetting('gcal_calendar_id', '');
  try { assert.equal(T.enqueueMemberBookings(mU), 0); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gcal_text_queue').get().n, 0); }
  finally { setSetting('gcal_calendar_id', CAL); }
});

// --- 單筆處理 ---
const sys = (id) => { const b = buildEventBody(id); return { summary: b.summary, description: b.description }; };
await expectA('處理：內容不同 → 只送 summary／description 兩欄，成功後移出清單', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push({ ok: true, event: { id: eventIdForBooking(b1), status: 'confirmed', summary: '1對1教練課 教練甲×舊名字', description: '電話：-' } });
  assert.equal(await T.processOne(b1), 'patched');
  assert.equal(callsOf('patchEvent').length, 1);
  const a = callsOf('patchEvent')[0].args;
  assert.equal(a.eventId, eventIdForBooking(b1));
  assert.deepEqual(Object.keys(a.fields).sort(), ['description', 'summary']);
  assert.deepEqual(a.fields, sys(b1));
  assert.ok(a.fields.summary.includes('林小安'));
  assert.equal(qrow(b1), undefined);
});
await expectA('處理：內容相同 → 不寫入、移出清單', async () => {
  reset(); qput(b1);
  __mockGetQueue.push({ ok: true, event: { status: 'confirmed', ...sys(b1) } });
  assert.equal(await T.processOne(b1), 'removed');
  assert.equal(callsOf('patchEvent').length, 0); assert.equal(qrow(b1), undefined);
});
for (const [label, res] of [
  ['事件 404', { ok: false, status: 404, error: 'HTTP 404: Not Found' }],
  ['事件 410', { ok: false, status: 410, error: 'HTTP 410: Gone' }],
  ['事件已刪除（cancelled）', { ok: true, event: { status: 'cancelled' } }],
]) {
  await expectA(`處理：${label} → 不寫入、不補建、不算失敗`, async () => {
    reset(); qput(b1); __mockGetQueue.push(res);
    assert.equal(await T.processOne(b1), 'removed');
    assert.equal(__mockCalls.length, 1); assert.equal(__mockCalls[0].fn, 'getEvent');
    assert.equal(qrow(b1), undefined);
  });
}
await expectA('處理：預約已取消／沒有事件 → 不呼叫 Google、移出清單', async () => {
  reset(); qput(b3); qput(b4);
  assert.equal(await T.processOne(b3), 'removed'); assert.equal(await T.processOne(b4), 'removed');
  assert.equal(__mockCalls.length, 0); assert.equal(qrow(b3), undefined); assert.equal(qrow(b4), undefined);
});
await expectA('處理：讀取失敗 → 次數加一並記下原因，不寫入', async () => {
  reset(); qput(b1); __mockGetQueue.push({ ok: false, status: 403, error: 'HTTP 403: The caller does not have permission' });
  assert.equal(await T.processOne(b1), 'failed');
  const r = qrow(b1);
  assert.equal(r.attempts, 1); assert.equal(r.last_status, 403);
  assert.equal(r.last_error, 'HTTP 403: The caller does not have permission'); assert.ok(r.last_tried_at);
  assert.equal(callsOf('patchEvent').length, 0);
});
await expectA('處理：寫入失敗 → 次數加一；沒有 status 的錯誤 last_status 為 NULL', async () => {
  reset(); qput(b1); __mockPatchQueue.push({ ok: false, status: 0, error: 'network: fetch failed' });
  assert.equal(await T.processOne(b1), 'failed');
  const r = qrow(b1);
  assert.equal(r.attempts, 1); assert.equal(r.last_error, 'network: fetch failed'); assert.ok(r.last_status == null || r.last_status === 0);
});
await expectA('處理：寫入時事件已不存在（404）→ 移出清單、不算失敗', async () => {
  reset(); qput(b1); __mockPatchQueue.push({ ok: false, status: 404, error: 'HTTP 404: Not Found' });
  assert.equal(await T.processOne(b1), 'removed'); assert.equal(qrow(b1), undefined);
});
await expectA('處理途中又被排入 → 回 skipped，新排入的列原封不動', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1, { rev: 1 });
  const p = T.processOne(b1);          // 同步跑到第一個 await（已讀到 rev=1）
  T.enqueueMemberBookings(mU);         // rev → 2
  assert.equal(await p, 'skipped');
  const r = qrow(b1);
  assert.equal(r.rev, 2); assert.equal(r.attempts, 0);
});
await expectA('處理途中又被排入、而這次是失敗 → 也不記在新的列上', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1, { rev: 1 });
  __mockGetQueue.push({ ok: false, status: 500, error: 'HTTP 500: x' });
  const p = T.processOne(b1); T.enqueueMemberBookings(mU);
  assert.equal(await p, 'skipped'); assert.equal(qrow(b1).attempts, 0); assert.equal(qrow(b1).last_error, null);
});

// --- 錯誤分類 ---
expect('classifyError：六種分類', () => {
  const c = T.classifyError;
  assert.equal(c({ status: 0, error: 'network: fetch failed' }), 'network');
  assert.equal(c({ error: 'network: ECONNRESET' }), 'network');
  assert.equal(c({ status: 401, error: 'HTTP 401: Invalid Credentials' }), 'auth');
  assert.equal(c({ error: 'token HTTP 400: {"error":"invalid_grant"}' }), 'auth');
  assert.equal(c({ error: 'jwt_signing: bad key' }), 'auth');
  assert.equal(c({ error: 'gcal_not_configured' }), 'auth');
  assert.equal(c({ status: 403, error: 'HTTP 403: {"reason":"requiredAccessLevel"}' }), 'forbidden');
  assert.equal(c({ status: 403, error: 'HTTP 403: {"reason":"userRateLimitExceeded"}' }), 'rate_limit');
  assert.equal(c({ status: 429, error: 'HTTP 429: Too Many Requests' }), 'rate_limit');
  assert.equal(c({ status: 503, error: 'HTTP 503: backendError' }), 'server');
  assert.equal(c({ status: 400, error: 'HTTP 400: Bad Request' }), 'other');
  assert.equal(c({ error: 'mock_fail' }), 'other');
  assert.equal(c({}), 'other');
});

cleanup();
setSetting('gcal_calendar_id', origCalId);
setSetting('gcal_text_backfill_done', origFlag || '');
console.log('[gcal-text-sync test] done');
