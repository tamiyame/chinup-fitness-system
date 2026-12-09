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
  const r = await getEvent(CAL, 'chinupbk999999999');
  assert.deepEqual(r, { ok: true, event: { id: 'chinupbk999999999', status: 'confirmed', summary: '', description: '' } });
  assert.deepEqual(callsOf('getEvent')[0].args, { calendarId: CAL, eventId: 'chinupbk999999999' });
});
await expectA('getEvent 模擬：預約存在時，預設事件帶預約的開始／結束時間', async () => {
  reset();
  const b = db.prepare('SELECT start_at, end_at FROM bookings WHERE id = ?').get(b1);
  const r = await getEvent(CAL, eventIdForBooking(b1));
  assert.equal(r.event.start.dateTime, b.start_at + '+08:00');
  assert.equal(r.event.end.dateTime, b.end_at + '+08:00');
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
const times = (id) => { const b = db.prepare('SELECT start_at, end_at FROM bookings WHERE id = ?').get(id); return { start: { dateTime: b.start_at + '+08:00' }, end: { dateTime: b.end_at + '+08:00' } }; };
const sys = (id) => { const b = buildEventBody(id); return { summary: b.summary, description: b.description }; };
await expectA('處理：內容不同 → 只送 summary／description 兩欄，成功後移出清單', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push({ ok: true, event: { id: eventIdForBooking(b1), status: 'confirmed', summary: '1對1教練課 教練甲×舊名字', description: '電話：-', ...times(b1) } });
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
  __mockGetQueue.push({ ok: true, event: { status: 'confirmed', ...sys(b1), ...times(b1) } });
  assert.equal(await T.processOne(b1), 'removed');
  assert.equal(callsOf('patchEvent').length, 0); assert.equal(qrow(b1), undefined);
});

const expectMismatch = async (ev) => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push({ ok: true, event: { status: 'confirmed', summary: 'old', description: 'old', ...ev } });
  assert.equal(await T.processOne(b1), 'failed');
  assert.equal(callsOf('patchEvent').length, 0);
  const r = qrow(b1);
  assert.equal(r.attempts, 1); assert.equal(r.last_status, null);
  assert.ok(r.last_error.startsWith('time_mismatch: ')); assert.ok(r.last_error.includes('2033-03-01T10:00:00'));
};
await expectA('處理：Google 上的時間跟系統不同 → 不寫入、算一次失敗並記下兩邊時間', async () => {
  await expectMismatch({ start: { dateTime: '2033-03-01T11:00:00+08:00' }, end: { dateTime: '2033-03-01T12:00:00+08:00' } });
});
await expectA('處理：全天事件（沒有 dateTime）→ 不寫入、算一次失敗', async () => {
  await expectMismatch({ start: { date: '2033-03-01' }, end: { date: '2033-03-02' } });
});
await expectA('處理：事件沒有 start／end → 不寫入、算一次失敗', async () => {
  await expectMismatch({});
});
await expectA('處理：只有結束時間不同 → 不寫入', async () => {
  await expectMismatch({ start: { dateTime: '2033-03-01T10:00:00+08:00' }, end: { dateTime: '2033-03-01T11:30:00+08:00' } });
});
await expectA('處理：時間相同但寫成 UTC（Z）→ 照常更新', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push({ ok: true, event: { status: 'confirmed', summary: 'other', description: 'other', start: { dateTime: '2033-03-01T02:00:00Z' }, end: { dateTime: '2033-03-01T03:00:00Z' } } });
  assert.equal(await T.processOne(b1), 'patched');
  assert.equal(callsOf('patchEvent').length, 1);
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
  assert.equal(r.attempts, 1); assert.equal(r.last_error, 'network: fetch failed'); assert.equal(r.last_status, null);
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
await expectA('處理中途丟出例外 → 也算一次失敗並記下原因（不會無限重試）', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push({ ok: true, event: { get status() { throw new Error('boom'); } } });
  assert.equal(await T.processOne(b1), 'failed');
  const r = qrow(b1);
  assert.equal(r.attempts, 1); assert.equal(r.last_error, 'internal: boom'); assert.equal(r.last_status, null); assert.ok(r.last_tried_at);
});

// --- 錯誤分類 ---
expect('classifyError：七種分類', () => {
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
  assert.equal(c({ error: 'time_mismatch: Google a～b / 系統 c～d' }), 'time_mismatch');
  assert.equal(c({ status: 403, error: 'HTTP 403: {"reason":"quotaExceeded"}' }), 'rate_limit');
  assert.equal(c({ status: 403, error: 'HTTP 403: {"reason":"dailyLimitExceeded"}' }), 'rate_limit');
  assert.equal(c({ error: 'token HTTP 503: unavailable' }), 'server');
  assert.equal(c({ error: 'token HTTP 400: invalid_grant' }), 'auth');
});

// --- 處理器 ---
const ago = (min) => { const d = new Date(Date.now() - min * 60_000); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
const fail500 = { ok: false, status: 500, error: 'HTTP 500: backendError' };

await expectA('一輪：失敗的那筆不擋後面的', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1, { queued_at: ago(3) }); qput(b5, { queued_at: ago(2) });
  __mockGetQueue.push(fail500);
  await T.runTextQueue();
  assert.equal(qrow(b1).attempts, 1); assert.equal(qrow(b5), undefined);
});
await expectA('存檔觸發的那一輪（includeRetries=false）不碰失敗過的列', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1, { attempts: 1, last_tried_at: ago(30) });
  await T.runTextQueue();
  assert.equal(__mockCalls.length, 0); assert.equal(qrow(b1).attempts, 1);
});
await expectA('排程補送：失敗過的列要隔 RETRY_GAP_MS 才再試', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1, { attempts: 1, last_tried_at: ago(1) });
  await T.runTextQueue({ includeRetries: true });
  assert.equal(__mockCalls.length, 0);
  db.prepare('UPDATE gcal_text_queue SET last_tried_at = ? WHERE booking_id = ?').run(ago(10), b1);
  await T.runTextQueue({ includeRetries: true });
  assert.equal(qrow(b1), undefined);
});
await expectA('三次就停：第三次失敗後不再自動處理', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  __mockGetQueue.push(fail500); await T.runTextQueue();                        // 第 1 次（存檔當下）
  assert.equal(qrow(b1).attempts, 1);
  for (const n of [2, 3]) {
    db.prepare('UPDATE gcal_text_queue SET last_tried_at = ? WHERE booking_id = ?').run(ago(10), b1);
    __mockGetQueue.push(fail500); await T.runTextQueue({ includeRetries: true });
    assert.equal(qrow(b1).attempts, n);
  }
  assert.equal(T.MAX_ATTEMPTS, 3);
  db.prepare('UPDATE gcal_text_queue SET last_tried_at = ? WHERE booking_id = ?').run(ago(60), b1);
  reset(); await T.runTextQueue({ includeRetries: true });
  assert.equal(__mockCalls.length, 0); assert.equal(qrow(b1).attempts, 3);
});
await expectA('同時只跑一輪：途中再要求處理，回同一個 Promise 並在結束後補跑', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1);
  const p1 = T.runTextQueue();
  qput(b5);                              // 第一輪已選好列，b5 要靠補跑
  const p2 = T.runTextQueue();
  assert.equal(p1, p2);
  await p1;
  assert.equal(qrow(b1), undefined); assert.equal(qrow(b5), undefined);
});
await expectA('存檔觸發的一輪跑到一半、排程也來要求 → 補跑的那輪會處理失敗過的列', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1); qput(b5, { attempts: 1, last_tried_at: ago(10) });
  const p = T.runTextQueue();                 // 這一輪只處理 attempts=0
  T.runTextQueue({ includeRetries: true });   // 排程途中進來
  await p;
  assert.equal(qrow(b1), undefined); assert.equal(qrow(b5), undefined);
});
await expectA('日曆同步關閉：runTextQueue 不呼叫 Google', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); qput(b1); setSetting('gcal_calendar_id', '');
  try { await T.runTextQueue({ includeRetries: true }); assert.equal(__mockCalls.length, 0); assert.ok(qrow(b1)); }
  finally { setSetting('gcal_calendar_id', CAL); }
});

// --- 上線那次全面比對 ---
expect('enqueueAllOnce：日曆同步關閉時不做、不設旗標', () => {
  db.exec('DELETE FROM gcal_text_queue'); setSetting('gcal_text_backfill_done', ''); setSetting('gcal_calendar_id', '');
  try { assert.equal(T.enqueueAllOnce(), 0); assert.ok(!getSetting('gcal_text_backfill_done')); }
  finally { setSetting('gcal_calendar_id', CAL); }
});
expect('enqueueAllOnce：只做一次；已在清單的 edit 列不被改成 sweep', () => {
  db.exec('DELETE FROM gcal_text_queue'); setSetting('gcal_text_backfill_done', ''); qput(b1, { source: 'edit', attempts: 2 });
  const n = T.enqueueAllOnce();
  const mine = db.prepare(`SELECT booking_id, source FROM gcal_text_queue WHERE booking_id IN (?,?,?,?,?) ORDER BY booking_id`).all(b1, b2, b3, b4, b5).map((r) => ({ ...r })); // node:sqlite 列是 null-prototype，展開成一般物件才能 deepEqual
  assert.deepEqual(mine, [{ booking_id: b1, source: 'edit' }, { booking_id: b2, source: 'sweep' }, { booking_id: b5, source: 'sweep' }]);
  assert.ok(n >= 2); assert.equal(qrow(b1).attempts, 2);
  assert.equal(getSetting('gcal_text_backfill_done'), '1');
  assert.equal(T.enqueueAllOnce(), 0);
});
await expectA('一輪最多 BATCH_LIMIT 筆；會員存檔排入的排在全面比對的前面', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue');
  // 同教練同時段的 confirmed 預約有唯一索引（bookings_coach_start_confirmed），104 筆要各佔一個時段
  for (let i = 0; i < 104; i++) {
    const day = String(1 + Math.floor(i / 10)).padStart(2, '0'), h = 8 + (i % 10), p2 = (n) => String(n).padStart(2, '0');
    const id = Number(insB.run(coachId, nU, null, `2033-04-${day}T${p2(h)}:00:00`, `2033-04-${day}T${p2(h + 1)}:00:00`, 'confirmed', '1on1', null).lastInsertRowid);
    db.prepare('UPDATE bookings SET gcal_event_id = ? WHERE id = ?').run(eventIdForBooking(id), id);
    qput(id, { source: 'sweep', queued_at: ago(60) });
  }
  qput(b1, { source: 'edit', queued_at: ago(1) });
  await T.runTextQueue();
  assert.equal(T.BATCH_LIMIT, 100);
  assert.equal(callsOf('getEvent').length, 100);
  assert.equal(callsOf('getEvent')[0].args.eventId, eventIdForBooking(b1));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gcal_text_queue').get().n, 5);
});
await expectA('textSyncTick：清掉已取消預約的列（含失敗滿三次的）、做全面比對、補送', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); setSetting('gcal_text_backfill_done', '1');
  qput(b3, { attempts: 3, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: ago(60) });   // 預約已取消
  qput(b1, { attempts: 1, last_tried_at: ago(10) });
  await T.textSyncTick();
  assert.equal(qrow(b3), undefined); assert.equal(qrow(b1), undefined);
});
await expectA('textSyncTick：日曆同步關閉時什麼都不做', async () => {
  reset(); db.exec('DELETE FROM gcal_text_queue'); setSetting('gcal_text_backfill_done', ''); qput(b1); setSetting('gcal_calendar_id', '');
  try { await T.textSyncTick(); assert.equal(__mockCalls.length, 0); assert.ok(qrow(b1)); assert.ok(!getSetting('gcal_text_backfill_done')); }
  finally { setSetting('gcal_calendar_id', CAL); }
});

// --- 失敗清單與重送 ---
expect('listFailures：沒有失敗時回空', () => {
  db.exec('DELETE FROM gcal_text_queue'); qput(b1, { attempts: 2, last_error: 'HTTP 500: x', last_status: 500, last_tried_at: ago(1) });
  assert.deepEqual(T.listFailures(), { count: 0, groups: [] });
});
expect('listFailures：依原因分組、筆數多的在前、已取消的不列', () => {
  db.exec('DELETE FROM gcal_text_queue');
  qput(b1, { attempts: 3, last_error: 'HTTP 403: old', last_status: 403, last_tried_at: '2033-01-01T10:00:00' });
  qput(b2, { attempts: 3, last_error: 'HTTP 403: new', last_status: 403, last_tried_at: '2033-01-01T10:05:00' });
  qput(b5, { attempts: 3, last_error: 'network: fetch failed', last_status: null, last_tried_at: '2033-01-01T10:10:00' });
  qput(b3, { attempts: 3, last_error: 'HTTP 403: cancelled booking', last_status: 403, last_tried_at: '2033-01-01T10:20:00' });
  const f = T.listFailures();
  assert.equal(f.count, 3);
  assert.deepEqual(f.groups.map((g) => [g.kind, g.count]), [['forbidden', 2], ['network', 1]]);
  assert.equal(f.groups[0].raw, 'HTTP 403: new'); assert.equal(f.groups[0].lastTriedAt, '2033-01-01T10:05:00');
  assert.deepEqual(f.groups[0].items, [
    { bookingId: b1, startAt: '2033-03-01T10:00:00', coachName: '教練甲', memberName: '林小安', companionName: null },
    { bookingId: b2, startAt: '2033-03-02T10:00:00', coachName: '教練甲', memberName: '陳小禾', companionName: '林小安' },
  ]);
});
expect('listFailures：時間不一致自成一組', () => {
  db.exec('DELETE FROM gcal_text_queue');
  qput(b1, { attempts: 3, last_error: 'time_mismatch: Google x～y / 系統 a～b', last_status: null, last_tried_at: ago(5) });
  const f = T.listFailures();
  assert.deepEqual(f.groups.map((g) => [g.kind, g.count]), [['time_mismatch', 1]]);
});
expect('listFailures：每組最多列 50 筆，count 仍是全部', () => {
  db.exec('DELETE FROM gcal_text_queue');
  const ids = db.prepare("SELECT id FROM bookings WHERE coach_id = ? AND status = 'confirmed' AND gcal_event_id IS NOT NULL ORDER BY id").all(coachId).map((r) => r.id);
  assert.ok(ids.length >= 62);
  for (const id of ids.slice(0, 62)) qput(id, { attempts: 3, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: ago(5) });
  const f = T.listFailures();
  assert.equal(f.count, 62); assert.equal(f.groups[0].count, 62); assert.equal(f.groups[0].items.length, 50);
});
expect('retryFailures：失敗的歸零並排到前面，沒失敗的不動', () => {
  db.exec('DELETE FROM gcal_text_queue');
  qput(b1, { source: 'sweep', attempts: 3, rev: 2, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: ago(5) });
  qput(b5, { source: 'sweep', attempts: 1, rev: 1, last_error: 'HTTP 500: x', last_status: 500, last_tried_at: ago(5) });
  assert.equal(T.retryFailures(), 1);
  const r = qrow(b1);
  assert.equal(r.attempts, 0); assert.equal(r.source, 'edit'); assert.equal(r.rev, 3); assert.equal(r.last_error, null); assert.equal(r.last_tried_at, null);
  assert.equal(qrow(b5).attempts, 1); assert.equal(qrow(b5).source, 'sweep');
  assert.deepEqual(T.listFailures(), { count: 0, groups: [] });
});
expect('retryFailures：已取消預約的列不重排、不計入筆數', () => {
  db.exec('DELETE FROM gcal_text_queue');
  qput(b1, { attempts: 3, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: ago(5) });
  qput(b3, { attempts: 3, last_error: 'HTTP 403: x', last_status: 403, last_tried_at: ago(5) });
  assert.equal(T.retryFailures(), 1);
  assert.equal(qrow(b3).attempts, 3); assert.equal(qrow(b1).attempts, 0);
});

cleanup();
setSetting('gcal_calendar_id', origCalId);
setSetting('gcal_text_backfill_done', origFlag || '');
console.log('[gcal-text-sync test] done');
