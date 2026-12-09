# 改會員資料同步更新 Google 行事曆事件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 後台改會員姓名或手機後，這位會員所有預約的 Google 事件標題與說明跟著更新；送不出去最多試三次，失敗的在後台最上方顯示警示與原因，可按鈕重送。

**Architecture:** 新增一張待更新清單表 `gcal_text_queue` 與一個服務模組 `src/services/gcalTextSync.js`：排入、單筆處理（先讀 Google 事件、內容不同才用 `events.patch` 只改 `summary`／`description`）、單一執行緒的處理器、失敗清單。會員 `PATCH` 在同一交易裡排入並在回應後觸發一輪；既有每 5 分鐘的排程多呼叫一次 `textSyncTick()` 做補送與上線那次全面比對。前端把「字怎麼組」放在不碰 DOM 的 `public/gcal-sync-alert-view.js`（node 可測），`admin.html`／`admin.js` 只負責放容器、抓資料、接按鈕。

**Tech Stack:** Node 24（`export PATH=/Users/ryansheu/.local/bin:$PATH`）、Express、node:sqlite、原生 ES module 前端、測試是純 node 腳本。

**Spec:** `docs/superpowers/specs/2026-12-09-gcal-member-data-sync-design.md`

## Global Constraints

- 不新增套件。Google 呼叫沿用 `src/services/gcalClient.js` 的寫法：永不拋例外、回 `{ ok, status, error }`、支援 `GCAL_MOCK='1'`／`'fail'`。
- 不改既有行為：`buildEventBody`、`syncBookingCreate`／`Update`／`Cancel`、`reconcile()`、`gcalPull.js` 一行都不動。`tests/gcal-sync.test.js`、`tests/gcal-pull.test.js`、`tests/gcal-pull-client.test.js`、`tests/gcal-coach-color.test.js`、`tests/member-admin-api.test.js` 必須原封不動通過。
- 對 Google 的寫入只有一種：`patchEvent(calId, eventId, { summary, description })`，物件裡**只能有這兩個鍵**。不送時間、顏色、`status`。
- 事件讀不到（404／410）或讀到 `status === 'cancelled'` 時**不得寫入、不得補建**。
- 會員存檔不等 Google：排入是同步的資料庫寫入，處理在回應之後、不 `await`、不拋例外。
- 測試檔沿用專案寫法：`function expect(label, fn)`／`async function expectA(label, fn)` 印 `✓／✗` 並設 `process.exitCode`。service 測試開頭 `process.env.GCAL_MOCK = '1'` 後用動態 `import()`（比照 `tests/gcal-sync.test.js`）；API 測試用 `BASE`（預設 `http://localhost:3000`）打跑著的伺服器，帶 `X-Forwarded-For` 假 IP `10.99.9.8`。新測試要加進 `package.json`。
- **跑測試一律用隔離資料庫**：`DB_PATH=<暫存目錄>/t.db npm test`。API 測試要先對同一個 `DB_PATH` 跑 `npm run seed > /dev/null 2>&1`（它的輸出含本機示範帳密，**一律丟掉，不得印出或寫進任何報告**），再起 `LINE_MOCK=1 GCAL_MOCK=1 GMAIL_MOCK=1 PORT=3457 DB_PATH=<同一個> node src/server.js`，測試帶 `BASE=http://localhost:3457 DB_PATH=<同一個>`。管理者登入照 `tests/member-admin-api.test.js` 的寫法，報告裡不要重述帳密。
- 測試資料全為虛構。帳號 email：service 測試用 `gts-` 開頭、API 測試用 `gtsa-` 開頭；清理只刪這些帳號名下的資料（先 `bookings`，再 `coaches`，最後 `users`）。`gcal_text_queue` 是工作佇列，測試開頭可整張清空。動過 `gcal_calendar_id` 的測試收尾要還原原值（比照 `tests/gcal-pull.test.js`）。
- 後台樣式寫在 `public/admin.html` 的 inline `<style>`；新 class 一律 `.gsa` 開頭；顏色只用既有 token。
- 畫面文字照本計畫與原型的字串，一字不改。顯示到畫面的姓名、錯誤訊息都要跳脫。
- 原型（業主看過的樣式）在 `.superpowers/alarm-proto/`（`banner.js`、`banner.css`），不進版控。
- 提交訊息結尾：`Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`。

## Review Focus

1. 處理某筆的途中，同一筆又被排入（業主馬上再改一次名字）：舊的那次處理結束時不能把新排入的刪掉，也不能記成失敗。→ Task 1
2. 事件在 Google 上已被刪除（讀到 `cancelled`、404、410），或在讀與寫之間被刪（patch 回 404／410）：不寫入、不補建、不算失敗。→ Task 1
3. 日曆同步關閉（`gcal_calendar_id` 空）：存檔不排入；排程不做全面比對、也不記「已做過」的旗標。→ Task 1、Task 2
4. 失敗三次的那筆預約後來被取消：不能留在警示裡。→ Task 2、Task 3
5. 會員姓名或 Google 錯誤訊息帶 HTML 字元：警示列要跳脫。→ Task 4

---

### Task 1: 待更新清單、Google 讀取與部分更新、單筆處理

**Files:**
- Modify: `src/db/schema.js`（`SCHEMA` 字串裡、`bookings` 表之後加新表）
- Modify: `src/services/gcalClient.js`
- Create: `src/services/gcalTextSync.js`
- Modify: `package.json`（`test` 加 `node tests/gcal-text-sync.test.js`，接在 `node tests/gcal-sync.test.js` 後面）
- Test: `tests/gcal-text-sync.test.js`

**Interfaces:**
- Consumes: `isGcalEnabled()`、`eventIdForBooking(id)`、`buildEventBody(id)`（`src/services/gcalSync.js`）；`getGcalCalendarId()`（`src/services/discountService.js`）；`db`、`nowLocal()`（`src/db/connection.js`）。
- Produces:

```sql
CREATE TABLE IF NOT EXISTS gcal_text_queue (
  booking_id INTEGER PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'edit' CHECK (source IN ('edit', 'sweep')),
  attempts INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,
  last_status INTEGER,
  last_tried_at TEXT,
  queued_at TEXT NOT NULL
);
```

```js
// src/services/gcalClient.js
export const __mockGetQueue = [];    // GCAL_MOCK=1：getEvent 依序 shift 假回應
export const __mockPatchQueue = [];  // GCAL_MOCK=1：patchEvent 依序 shift 假回應（空 → { ok: true }）
export async function getEvent(calendarId, eventId)            // → { ok: true, event } | { ok: false, status?, error }
export async function patchEvent(calendarId, eventId, fields)  // → { ok: true } | { ok: false, status?, error }

// src/services/gcalTextSync.js
export const MAX_ATTEMPTS = 3;
export function enqueueMemberBookings(userId)   // → 排入（或重置）的筆數；日曆同步關閉時回 0、不寫入
export function classifyError({ status, error }) // → 'network' | 'auth' | 'forbidden' | 'rate_limit' | 'server' | 'other'
export async function processOne(bookingId)      // → 'patched' | 'removed' | 'failed' | 'skipped'；永不拋例外
```

**行為定案：**

- `getEvent`：`GET {BASE}/calendars/{cal}/events/{id}`。`GCAL_MOCK='1'` 記一筆 `{ fn: 'getEvent', args: { calendarId, eventId } }`，回 `__mockGetQueue.shift()`；佇列空時回 `{ ok: true, event: { id: eventId, status: 'confirmed', summary: '', description: '' } }`。`GCAL_MOCK='fail'` 回 `{ ok: false, error: 'mock_fail' }`。
- `patchEvent`：`PATCH` 同一個網址，body 就是 `fields`（不要像 `updateEvent` 那樣併入 `status`）。`GCAL_MOCK='1'` 記 `{ fn: 'patchEvent', args: { calendarId, eventId, fields } }`。
- `enqueueMemberBookings(userId)`：對象是 `status = 'confirmed' AND gcal_event_id IS NOT NULL AND (member_id = ? OR member2_id = ?)`。新列：`source='edit'`、`attempts=0`、`rev=1`、`queued_at=nowLocal()`。已存在的列：`source='edit'`、`attempts=0`、`rev=rev+1`、三個 `last_*` 清成 NULL、`queued_at` 更新。一條 `INSERT … SELECT … ON CONFLICT(booking_id) DO UPDATE` 做完。
- `processOne(bookingId)`：**在第一個 `await` 之前**讀出該列的 `rev`；之後所有對該列的刪除與記失敗都帶 `AND rev = ?`，沒有命中就回 `'skipped'`、不動那一列。流程：
  1. 佇列裡沒有這一列 → `'removed'`。
  2. 預約不存在、`status !== 'confirmed'`、或 `gcal_event_id` 是空的 → 刪列，`'removed'`，不呼叫 Google。
  3. `getEvent`：`status` 404 或 410 → 刪列，`'removed'`；其他失敗 → 記失敗，`'failed'`；成功但 `event.status === 'cancelled'` → 刪列，`'removed'`。
  4. `buildEventBody(bookingId)`；`(event.summary ?? '')` 與 `(event.description ?? '')` 都等於系統版本 → 刪列，`'removed'`。
  5. `patchEvent(calId, eventIdForBooking(id), { summary, description })`：成功 → 刪列，`'patched'`；404／410 → 刪列，`'removed'`；其他 → 記失敗，`'failed'`。
  - 記失敗＝`attempts = attempts + 1`、`last_error`（Google 回的 `error` 字串）、`last_status`（沒有就 NULL）、`last_tried_at = nowLocal()`。
- `classifyError`：沒有 `status`（0／undefined）時，`error` 以 `network:` 開頭 → `network`；符合 `/^token |^jwt_signing|gcal_not_configured/` → `auth`；其餘 → `other`。有 `status` 時：401 → `auth`；429 → `rate_limit`；403 且 `error` 含 `rateLimitExceeded`（不分大小寫，`userRateLimitExceeded` 也算）→ `rate_limit`，其餘 403 → `forbidden`；500–599 → `server`；其他 → `other`。

- [ ] **Step 1: 寫失敗的測試** `tests/gcal-text-sync.test.js`

開頭與測試資料：

```js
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
```

要有的案例（每個一個 `expect`／`expectA`，名稱照寫）：

```js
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
```

檔尾（之後的任務會在這段之前插入新案例）：

```js
cleanup();
setSetting('gcal_calendar_id', origCalId);
setSetting('gcal_text_backfill_done', origFlag || '');
console.log('[gcal-text-sync test] done');
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `DB_PATH=<暫存>/t.db node tests/gcal-text-sync.test.js`
Expected: 載入 `../src/services/gcalTextSync.js` 失敗（模組不存在）。

- [ ] **Step 3: 實作** 新表、`getEvent`／`patchEvent`、`gcalTextSync.js` 的 `MAX_ATTEMPTS`／`enqueueMemberBookings`／`classifyError`／`processOne`（行為見上方「行為定案」）。

- [ ] **Step 4: 跑測試確認通過**

Run: `DB_PATH=<暫存>/t.db node tests/gcal-text-sync.test.js`，再跑 `DB_PATH=<暫存>/t2.db npm test`。
Expected: 新檔全部 `✓`；整套 0 個 `✗`。

- [ ] **Step 5: Commit**

```bash
git add src/db/schema.js src/services/gcalClient.js src/services/gcalTextSync.js tests/gcal-text-sync.test.js package.json
git commit -m "feat: Google 事件文字更新的待辦清單與單筆處理"
```

---

### Task 2: 處理器、三次上限、排程補送、上線那次全面比對

**Files:**
- Modify: `src/services/gcalTextSync.js`
- Modify: `src/scheduler.js`（每 5 分鐘那個 cron，在 `reconcile()` 的 try/catch 之後加一段自己的 try/catch）
- Test: `tests/gcal-text-sync.test.js`（在檔尾收尾段之前加案例）

**Interfaces:**
- Consumes: Task 1 的 `processOne`、`MAX_ATTEMPTS`、表 `gcal_text_queue`；`getSetting`／`setSetting`（`src/services/discountService.js`）。
- Produces:

```js
export const BATCH_LIMIT = 100;          // 每一輪最多處理幾筆
export const RETRY_GAP_MS = 4 * 60_000;  // 失敗過的列至少隔這麼久才再試
export function enqueueAllOnce()         // → 排入筆數；做過、或日曆同步關閉時回 0
export function runTextQueue({ includeRetries = false } = {})  // → Promise<void>；同時只跑一輪；永不 reject
export async function textSyncTick()     // 排程進入點
```

**行為定案：**

- 一輪挑哪些列：`attempts = 0` 的；`includeRetries` 為真時再加上 `attempts BETWEEN 1 AND MAX_ATTEMPTS - 1 AND last_tried_at <= (現在 − RETRY_GAP_MS)`。`attempts >= MAX_ATTEMPTS` 的永遠不挑。排序：`source = 'edit'` 的在前，其次 `queued_at` 舊的在前，再來 `booking_id`。最多 `BATCH_LIMIT` 筆。列是在這一輪開始時（第一個 `await` 之前）一次選出來的。
- 一輪裡逐筆 `await processOne`；某一筆失敗或拋例外都不影響後面的。
- `runTextQueue`：已經有一輪在跑時，不另起一輪，而是記下「跑完再補一輪」（`includeRetries` 取聯集），並回傳**同一個** Promise；補跑的那一輪結束後 Promise 才完成。日曆同步關閉時直接完成、不呼叫 Google。
- `enqueueAllOnce`：旗標 `app_settings.gcal_text_backfill_done`。已有值 → 0。日曆同步關閉 → 0 且**不設旗標**。否則把所有 `status = 'confirmed' AND gcal_event_id IS NOT NULL` 的預約以 `source='sweep'` 排入，已在清單的列不動（`ON CONFLICT DO NOTHING`），設旗標為 `'1'`，回新排入的筆數。
- `textSyncTick`：日曆同步關閉 → 直接回。否則依序：(1) 刪掉清單裡預約已不是 `confirmed` 或 `gcal_event_id` 為 NULL 的列（含失敗滿三次的）；(2) `enqueueAllOnce()`；(3) `await runTextQueue({ includeRetries: true })`。
- `src/scheduler.js`：`reconcile()` 之後呼叫 `await textSyncTick()`，錯誤用 `console.error('[scheduler] gcal text sync error:', e)` 記下。

- [ ] **Step 1: 寫失敗的測試**（加在 `tests/gcal-text-sync.test.js` 檔尾收尾段之前）

```js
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
  const mine = db.prepare(`SELECT booking_id, source FROM gcal_text_queue WHERE booking_id IN (?,?,?,?,?) ORDER BY booking_id`).all(b1, b2, b3, b4, b5);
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
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `DB_PATH=<暫存>/t.db node tests/gcal-text-sync.test.js`
Expected: Task 1 的案例 `✓`；新案例 `✗`（`T.runTextQueue is not a function` 之類）。

- [ ] **Step 3: 實作** `BATCH_LIMIT`、`RETRY_GAP_MS`、`enqueueAllOnce`、`runTextQueue`、`textSyncTick`，並在 `src/scheduler.js` 接上。

- [ ] **Step 4: 跑測試確認通過**

Run: `DB_PATH=<暫存>/t.db node tests/gcal-text-sync.test.js`，再跑 `DB_PATH=<暫存>/t2.db npm test`。
Expected: 全部 `✓`；整套 0 個 `✗`。

- [ ] **Step 5: Commit**

```bash
git add src/services/gcalTextSync.js src/scheduler.js tests/gcal-text-sync.test.js
git commit -m "feat: Google 事件文字更新的排程補送、三次上限與上線全面比對"
```

---

### Task 3: 會員存檔觸發、失敗清單與重送的 API

**Files:**
- Modify: `src/services/gcalTextSync.js`
- Modify: `src/server.js`（`PATCH /api/admin/users/:id`；新增兩個端點，放在會員封存／還原端點之後）
- Modify: `package.json`（`test:api` 加 `node tests/gcal-text-sync-api.test.js`，接在 `node tests/member-admin-api.test.js` 後面）
- Test: `tests/gcal-text-sync.test.js`（檔尾收尾段之前加案例）、`tests/gcal-text-sync-api.test.js`

**Interfaces:**
- Consumes: Task 1、2 的 `enqueueMemberBookings`、`runTextQueue`、`classifyError`、`MAX_ATTEMPTS`；`tx`（`src/db/connection.js`）；`requireAdmin`（`src/server.js`）。
- Produces:

```js
export function listFailures()
// → { count, groups: [{ kind, raw, count, lastTriedAt, items: [{ bookingId, startAt, coachName, memberName, companionName }] }] }
export function retryFailures()   // → 重新排入的筆數

// GET  /api/admin/gcal-sync-failures        （requireAdmin）→ 200 listFailures()
// POST /api/admin/gcal-sync-failures/retry  （requireAdmin）→ 200 { retried: number }
```

**行為定案：**

- 「失敗」＝`attempts >= MAX_ATTEMPTS`，而且預約仍是 `confirmed` 且 `gcal_event_id IS NOT NULL`（已取消的不列）。
- `listFailures`：依 `classifyError({ status: last_status, error: last_error })` 分組。每組：`count`＝該組全部筆數；`lastTriedAt`＝組內最大的 `last_tried_at`；`raw`＝那一筆的 `last_error`；`items` 依 `start_at`、`booking_id` 由小到大，**最多 50 筆**；`coachName` 取 `coaches.display_name`，`memberName`／`companionName` 取 `users.name`（沒有同行時 `companionName` 為 `null`）。組的順序：`count` 大的在前，同數依 `kind` 字母序。最外層 `count`＝各組 `count` 加總。沒有失敗時回 `{ count: 0, groups: [] }`。
- `retryFailures`：把 `attempts >= MAX_ATTEMPTS` 的列改成 `attempts=0`、`source='edit'`、`rev=rev+1`、三個 `last_*` 清成 NULL、`queued_at=nowLocal()`，回筆數。
- `PATCH /api/admin/users/:id`：開頭的查詢多取 `name`、`phone`。「有變」＝body 帶了 `name` 且正規化後的新值不等於原值，或 body 帶了 `phone` 且正規化後的新值不等於原值（原值也過同一個 `norm`）。`UPDATE users` 與 `enqueueMemberBookings(targetId)`（只在「有變」時呼叫）包在同一個 `tx()` 裡。`res.json(row)` **之後**，有排入任何一筆才呼叫 `runTextQueue()`（不 `await`）。原有的驗證、回傳內容、狀態碼都不變。
- `POST …/retry`：`const retried = retryFailures(); res.json({ retried });` 之後 `runTextQueue()`（不 `await`）。

- [ ] **Step 1: 寫失敗的測試**

(a) `tests/gcal-text-sync.test.js` 檔尾收尾段之前：

```js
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
```

(b) 新檔 `tests/gcal-text-sync-api.test.js`。伺服器與測試共用同一個資料庫檔；伺服器在 `GCAL_MOCK=1` 下讀事件一律得到空白標題（內容不同）、寫入一律成功，所以「有被排入」可以這樣觀察：先放一列失敗滿三次的（處理器不會碰它），存檔後如果它消失了，代表它被重新排入並處理掉；沒被排入的話它會原封不動留著。

```js
// 會員存檔觸發 Google 事件文字更新、失敗清單與重送 API。
// server 需帶 LINE_MOCK=1 GCAL_MOCK=1 GMAIL_MOCK=1，且與本測試共用同一個 DB_PATH。
import assert from 'node:assert/strict';
import { db, nowLocal } from '../src/db/connection.js';
import { getSetting, setSetting } from '../src/services/discountService.js';
import { eventIdForBooking } from '../src/services/gcalSync.js';
import { hashPassword } from '../src/services/auth.js';
```

- `req()`、`expect()` 照 `tests/coach-payroll-api.test.js`（假 IP 用 `10.99.9.8`）。管理者登入照 `tests/member-admin-api.test.js`。
- 資料（email 一律 `gtsa-` 開頭）：教練 `gtsa-c`（`coaches.display_name = 'GTSA教練'`）；非管理者教練 `gtsa-d`（有密碼，可登入）；會員 `gtsa-m`（`name='GTSA會員'`、`phone='0911333001'`、有 email `gtsa-m@x.com`）、`gtsa-n`（`name='GTSA同行'`、`phone='0911333002'`）；客人身分的 session 直接寫一筆 `auth_sessions`（`expires_at='2099-01-01T00:00:00'`）。預約 `bk1`（主客人 m，`2033-04-01T10:00:00`～`11:00:00`）、`bk2`（主客人 n、`member2_id` 是 m，`2033-04-02T10:00:00`～`11:00:00`），都是 `confirmed`、`gcal_event_id = eventIdForBooking(id)`。同教練同一個 `start_at` 的 `confirmed` 預約有唯一索引，兩筆時段不能相同。
- 開頭 `DELETE FROM gcal_text_queue`、記下原本的 `gcal_calendar_id` 後設成 `'gtsa-cal@group.calendar.google.com'`；收尾清資料並還原。清資料的順序：`auth_sessions`（這些帳號的）→ `bookings` → `coaches` → `users`，開頭也先清一次（比照 `tests/coach-payroll-api.test.js`）。
- 輔助：

```js
const seedFailed = (id) => db.prepare(
  "INSERT OR REPLACE INTO gcal_text_queue (booking_id, source, attempts, rev, last_error, last_status, last_tried_at, queued_at) VALUES (?, 'sweep', 3, 1, 'HTTP 403: gtsa', 403, ?, ?)"
).run(id, nowLocal(), nowLocal());
const qrow = (id) => db.prepare('SELECT * FROM gcal_text_queue WHERE booking_id = ?').get(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitGone(id, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (!qrow(id)) return true; await sleep(100); } return false; }
```

要有的案例：

```js
// 1) 權限
for (const [m, p] of [['GET', '/api/admin/gcal-sync-failures'], ['POST', '/api/admin/gcal-sync-failures/retry']]) {
  expect(`${m} ${p}：未登入 401、客人 403、非管理者教練 403`, () => { /* 三個回應的 status 依序 401、403、403 */ });
}
// 2) 失敗清單
seedFailed(bk1); seedFailed(bk2);
// GET → 200；data.count === 2；groups.length === 1；groups[0].kind === 'forbidden'、raw === 'HTTP 403: gtsa'、count === 2
// items[0] 深等於 { bookingId: bk1, startAt: <bk1 的 start_at>, coachName: 'GTSA教練', memberName: 'GTSA會員', companionName: null }
// items[1].companionName === 'GTSA會員'、memberName === 'GTSA同行'
// 3) 存一樣的姓名手機、只改生日 → 200；等 600ms；bk1、bk2 兩列都還在且 attempts === 3
// 4) 只改 email（'gtsa-m2@x.com'）→ 200；等 600ms；兩列 attempts 仍是 3
// 5) 改姓名（'GTSA會員改'）→ 200 且 data.name === 'GTSA會員改'；waitGone(bk1) 與 waitGone(bk2) 都是 true（同行的那筆也算）
// 6) seedFailed 兩筆 → 只改手機（'0911333009'）→ 200；兩筆都 waitGone
// 7) 姓名前後多空白但內容一樣（'  GTSA會員改  '）→ 200；seedFailed 過的列等 600ms 後 attempts 仍是 3
// 8) 日曆同步關閉：setSetting('gcal_calendar_id','') → seedFailed(bk1) → 改姓名 → 200 且名字有更新；等 600ms；bk1 那列 attempts 仍是 3；之後把日曆 ID 設回來
// 9) 重送：seedFailed(bk1) → POST retry → 200 且 data.retried === 1 → waitGone(bk1) 為 true → GET 回 count === 0
// 10) 既有驗證不變：改成別人已用的手機 → 409 phone_taken，而且沒有排入（seedFailed 過的列 attempts 仍是 3）
```

每個編號寫成一個或多個 `expect`，斷言用上面寫的確切值。

- [ ] **Step 2: 跑測試確認失敗**

Run: `DB_PATH=<暫存>/t.db node tests/gcal-text-sync.test.js`；另外依 Global Constraints 起伺服器後跑 `BASE=http://localhost:3457 DB_PATH=<同一個> node tests/gcal-text-sync-api.test.js`。
Expected: service 新案例 `✗`（函式不存在）；API 測試的兩個新端點回 404、存檔後失敗列不會消失。

- [ ] **Step 3: 實作** `listFailures`、`retryFailures`、`PATCH` 的排入與觸發、兩個新端點。

- [ ] **Step 4: 跑測試確認通過**

Run: 同 Step 2（**改完 `src/server.js` 要重啟伺服器**），再跑 `BASE=… DB_PATH=… node tests/member-admin-api.test.js` 與 `DB_PATH=<暫存>/t2.db npm test`。
Expected: 全部 `✓`。跑完把伺服器停掉。

- [ ] **Step 5: Commit**

```bash
git add src/services/gcalTextSync.js src/server.js tests/gcal-text-sync.test.js tests/gcal-text-sync-api.test.js package.json
git commit -m "feat: 改會員姓名手機時排入 Google 事件更新，後台可查失敗與重送"
```

---

### Task 4: 後台警示列

**Files:**
- Create: `public/gcal-sync-alert-view.js`
- Modify: `public/admin.html`（容器＋`.gsa` 樣式）
- Modify: `public/admin.js`
- Modify: `DESIGN.md`（「門檻進度條（薪資預估）」那一節之後加一節）
- Modify: `package.json`（`test` 加 `node tests/gcal-sync-alert-view.test.js`，接在 `node tests/gcal-text-sync.test.js` 後面）
- Test: `tests/gcal-sync-alert-view.test.js`

**Interfaces:**
- Consumes: Task 3 的兩個端點與回傳形狀；`api`、`toast`（`/app.js`）。
- Produces（`public/gcal-sync-alert-view.js`，不碰 DOM、node 可直接 import）：

```js
export const REASONS            // { network|auth|forbidden|rate_limit|server|other: { title, hint } }
export function fmtWhen(iso)    // '2026-12-03T14:00:00' → '12/03（四）14:00'；格式不對回 ''
export function fmtTried(iso)   // '2026-12-09T10:15:00' → '12/09 10:15'；格式不對回 ''
export function titleHtml(count)
export function groupHtml(group)
export function alertHtml(data, { open = false } = {})  // data.count 為 0 或 data 為 null → ''
```

**做法：**

- `public/gcal-sync-alert-view.js` 的內容照 `.superpowers/alarm-proto/banner.js` 原樣搬（字串、標記、class 名稱都不改），只把檔頭註解改成正式的說明。
- `.gsa…` 樣式照 `.superpowers/alarm-proto/banner.css` 原樣貼進 `public/admin.html` 的 inline `<style>`（放在 LINE 管理那段樣式之後）。
- `public/admin.html`：在 `<h1 class="page-title">` 那個外層 `<div>` 之後、`<!-- ===== 後台分頁 ===== -->` 之前放 `<div id="gcal-sync-alert" class="gsa" role="status" hidden></div>`。
- `public/admin.js`：
  - `import { alertHtml } from '/gcal-sync-alert-view.js';`
  - `async function loadGcalSyncAlert()`：`GET /api/admin/gcal-sync-failures`，把回應記在模組變數，容器 `innerHTML = alertHtml(data, { open })`、`hidden = !data.count`。讀取失敗時 `console.error`、把容器藏起來，**不跳 toast**（它只是狀態列，不能擋住後台其他功能）。
  - 容器上掛一個 click 代理：`#gsa-toggle` → 切換展開狀態、用記住的資料重畫、焦點回到 `#gsa-toggle`；`#gsa-retry` → 按鈕 `disabled`、文字改「送出中…」→ `POST /api/admin/gcal-sync-failures/retry` → `toast(\`已重新排入 ${retried} 筆，幾分鐘後重新整理看結果\`, 'success')` → 展開狀態設回收合 → `await loadGcalSyncAlert()`。POST 失敗 → `toast('重新同步失敗，請稍後再試', 'error')`、按鈕恢復原狀。
  - 檔尾那串開機載入加一行 `loadGcalSyncAlert();`。
- `DESIGN.md` 新增一節：

```markdown
### 同步警示列（管理後台）
後台最上方、頁籤列之上的一條狀態列（業主 2026-12 指定）：Google 行事曆事件更新失敗滿三次時才出現，沒有失敗時整條不存在。方角、`--err-line` 1px 框；標題列底色 `--err-bg`，左側 6px `--err-fg` 方點＋「Google 行事曆有 N 筆預約沒更新成功」（N 用 Archivo tabular、`--err-fg`）；右側兩顆方角鈕——「看原因／收起」白底髮絲框、「重新同步」競速天藍實心。展開後回到白底：每個原因一組（原因 15.5px 800＋筆數、一行處理方式、原始錯誤 11.5px），組內用行語法列出預約（Archivo 錨點欄＝日期時間，內容＝教練 × 會員），組與組之間一條髮絲線。不用側邊色條、不用圖示。手機（≤560px）兩顆鈕換到標題下一行各佔一半、高 44px，預約列改成上下兩行。錯誤語意色只出現在方點、數字與筆數，不拿來當大面積底色以外的裝飾。
```

- [ ] **Step 1: 寫失敗的測試** `tests/gcal-sync-alert-view.test.js`

```js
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
  assert.deepEqual(Object.keys(REASONS).sort(), ['auth', 'forbidden', 'network', 'other', 'rate_limit', 'server']);
  assert.equal(REASONS.network.title, '連不上 Google');
  assert.equal(REASONS.auth.title, 'Google 金鑰無效或過期');
  assert.equal(REASONS.forbidden.title, '沒有這個日曆的編輯權限');
  assert.equal(REASONS.forbidden.hint, '日曆要共用給服務帳號，並允許「進行變更」。');
  assert.equal(REASONS.rate_limit.title, 'Google 流量限制');
  assert.equal(REASONS.server.title, 'Google 伺服器錯誤');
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
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `node tests/gcal-sync-alert-view.test.js`
Expected: 載入 `../public/gcal-sync-alert-view.js` 失敗（檔案不存在）。

- [ ] **Step 3: 實作** 依「做法」搬檔、加容器與樣式、接 `admin.js`、補 `DESIGN.md`。

- [ ] **Step 4: 跑測試確認通過**

Run: `node tests/gcal-sync-alert-view.test.js`、`DB_PATH=<暫存>/t2.db npm test`。
Expected: 全部 `✓`。另外確認 `public/admin.html` 裡的 `.gsa` 樣式與原型 `banner.css` 逐行相同（`diff` 取出的區塊），`public/gcal-sync-alert-view.js` 與原型 `banner.js` 只差檔頭註解。

- [ ] **Step 5: Commit**

```bash
git add public/gcal-sync-alert-view.js public/admin.html public/admin.js DESIGN.md tests/gcal-sync-alert-view.test.js package.json
git commit -m "feat: 後台最上方的 Google 同步警示列（看原因、重新同步）"
```

---

## 全部任務完成後（主控自己做）

- 真伺服器（隔離資料庫、`GCAL_MOCK=1`）＋虛構失敗資料，用瀏覽器檢查警示列：有失敗／沒有失敗、收合／展開、按「重新同步」；桌機 1280 與手機 344／360／375／390／412 不破版、不橫向捲動。
- 在同一個伺服器上改一位示範會員的姓名，確認清單被處理掉、會員存檔照常。
- 另起一個 `GCAL_MOCK=fail` 的伺服器改一位會員的姓名：`PATCH` 仍回 200、名字有更新、清單那一列 `attempts` 變成 1（Google 失敗不影響存檔）。
- `npm test` 與 `npm run test:api` 全數通過後，開 draft PR，起本機預覽給業主看。
