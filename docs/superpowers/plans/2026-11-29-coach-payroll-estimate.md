# 教練後台「薪資預估」頁籤 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 教練後台多一個「薪資預估」頁籤，教練看得到自己這一期的預估應發、三列明細，以及離高抽成還差幾堂。

**Architecture:** `payrollService` 把現有計算拆出「全部教練的列」這一步，新函式取出單一教練那一份並算好門檻進度；`GET /api/coach/me/payroll` 走既有的 `requireCoach`＋`resolveCoach`。前端把「字怎麼組」放在不碰 DOM 的 `public/coach-payroll-view.js`（node 可測），`coach.js` 只負責讀取、狀態與把結果畫出來。

**Tech Stack:** Node 24（`export PATH=/Users/ryansheu/.local/bin:$PATH`）、Express、node:sqlite、原生 ES module 前端、測試是純 node 腳本。

**Spec:** `docs/superpowers/specs/2026-11-29-coach-payroll-estimate-design.md`

## Global Constraints

- 不新增套件。不改 `computePayroll()` 的回傳內容：`tests/payroll-service.test.js`、`tests/payroll-api.test.js` 必須原封不動通過。不動後台 `admin.html`／`admin.js`。
- 測試檔沿用專案寫法：`function expect(label, fn)` 印 `✓／✗` 並設 `process.exitCode`；service 測試直接 `import` 模組，API 測試用 `BASE`（預設 `http://localhost:3000`）打跑著的伺服器，並帶 `X-Forwarded-For` 假 IP `10.99.9.9`。新檔要加進 `package.json` 的 `test`（service、view）與 `test:api`（API）。
- 測試資料全為虛構。帳號 email：service 測試用 `cpes-` 開頭、API 測試用 `cpea-` 開頭（兩個前綴互不包含，各清各的）；清理只刪這些帳號名下的資料，順序比照 `tests/payroll-service.test.js`（先 bookings／shift_attendance，再 coaches，最後 users）。
- 教練後台的樣式寫在 `public/coach.html` 的 inline `<style>`；新 class 一律 `.pe-` 開頭；顏色只用既有 token。
- 畫面文字照 spec 與本計畫的字串，一字不改。金額格式 `NT$` ＋千分位（`toLocaleString('zh-TW')`）；時數四捨五入到小數兩位。
- 所有顯示到畫面的姓名、課程名稱都經過 `escapeHtml`。
- 原型（選定的 A 版樣式與截圖）在 `.superpowers/pe-proto/`，不進版控；與畫布不一致時以畫布為準。
- 提交訊息結尾：`Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`。

## Review Focus

1. 該期沒有任何資料的教練（含已停用）：回全 0、畫面三列都是 0，不報錯。→ Task 1、Task 4
2. 兩個 % 一樣、高的比低的低、門檻 0：不顯示升階區塊或目標為 1；進度條寬度不出現 NaN、不超過 100%。→ Task 1、Task 3
3. 姓名或課程名稱帶 HTML 字元：明細裡要跳脫。→ Task 4
4. 連續快速切期別或換教練：較舊的回應晚到時不能蓋掉新的畫面。→ Task 4
5. 期別跨年：`2026-12` 的下一期是 `2027-01`，`2027-01` 的上一期是 `2026-12`。→ Task 3

---

### Task 1: 單一教練的薪資與門檻進度（service）

**Files:**
- Modify: `src/services/payrollService.js`
- Modify: `package.json`（`test` 加 `node tests/coach-payroll-service.test.js`，接在 `payroll-service.test.js` 後面）
- Test: `tests/coach-payroll-service.test.js`

**Interfaces:**
- Produces:
  - `tierProgress({ sessions, future, revenue, salary }, { threshold, pctLow, pctHigh }) → { applies, reached, target, done, booked, remaining, nextPct, gain }`
    - `applies = pctHigh > pctLow`；`reached = sessions > threshold`；`target = threshold + 1`；`done = sessions - future`；`booked = future`；`remaining = reached ? 0 : target - sessions`；`nextPct = pctHigh`；`gain = (applies && !reached) ? Math.round(revenue * pctHigh / 100) - salary : 0`
  - `computeCoachPayroll({ coachId, period, now = nowLocal() }) → { period, range: { start, end }, currentPeriod, ended, settings, coach, tier }`
    - `coach` 與 `computePayroll().coaches[i]` 同形狀同數值，唯 `shift.details` 每筆只留 `{ workDate, startTime, endTime, hours, source }`
    - `currentPeriod = defaultPeriod(now)`；`ended = now.slice(0, 10) > range.end`
    - `coachId` 不存在 → `ApiError(404, 'coach_not_found')`；期別格式錯沿用 `invalid_period`
- 內部重構：把 `computePayroll` 裡「逐教練算好 pct／salary／total」那段抽成不匯出的 `payrollRows(period, now)`，回 `{ period, range, settings, rows }`（`rows` 是全部教練、不過濾）；`computePayroll` 改成呼叫它再做原本的過濾與合計；「還沒上」的判斷用傳進來的 `now`。

- [ ] **Step 1: 寫失敗的測試** `tests/coach-payroll-service.test.js`

資料（期別 `2032-02`＝2032-01-06～2032-02-05，`NOW = '2032-01-20T12:00:00'`；測試開頭把四個 `payroll_*` 設成 40／50／60／50，結尾還原成原值）：

- 教練 A `cpes-a@x.com`（啟用、`hourly_rate` 200）、B `cpes-b@x.com`（啟用、沒資料）、Z `cpes-z@x.com`（停用、沒資料）；會員 `cpes-m@x.com`。
- A 的一對一（`status='confirmed'`）：`2032-01-10T10:00:00` 1000、`2032-01-12T10:00:00` 1000 折 100、`2032-01-15T10:00:00` 1000、`2032-01-18T10:00:00` 原價 NULL、`2032-01-25T10:00:00` 1000、`2032-02-03T10:00:00` 1000。→ 6 堂、實收 4900、無單價 1；以 `NOW` 看已上 4、已排 2。
- A 的駐場：`shift_attendance` 一筆 `work_date '2032-01-11'`、`18:00`–`20:00`、`hours 2`、`source 'manual'`、`distance_m 35`、`note '測試備註'`、`created_by`＝A 的 user id。→ 駐場薪資 400。

```js
expect('tierProgress：沒過門檻', () => assert.deepEqual(
  tierProgress({ sessions: 38, future: 8, revenue: 57000, salary: 28500 }, { threshold: 40, pctLow: 50, pctHigh: 60 }),
  { applies: true, reached: false, target: 41, done: 30, booked: 8, remaining: 3, nextPct: 60, gain: 5700 }));
expect('tierProgress：剛好等於門檻還不算過', () => {
  const t = tierProgress({ sessions: 40, future: 0, revenue: 40000, salary: 20000 }, { threshold: 40, pctLow: 50, pctHigh: 60 });
  assert.equal(t.reached, false); assert.equal(t.remaining, 1);
});
expect('tierProgress：過了門檻 → remaining 0、gain 0', () => {
  const t = tierProgress({ sessions: 42, future: 5, revenue: 42000, salary: 25200 }, { threshold: 40, pctLow: 50, pctHigh: 60 });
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
  // 兩邊都不帶 now（都用現在），「還沒上」的判斷才會一致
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
expect('computeCoachPayroll：駐場明細只有五個欄位', () => { /* Object.keys(...).sort() 等於 ['endTime','hours','source','startTime','workDate'] */ });
expect('computeCoachPayroll：教練不存在 → coach_not_found；期別錯 → invalid_period', () => { /* assert.throws */ });
expect('回傳裡沒有別的教練與全店合計', () => { /* 沒有 coaches、totals 兩個鍵 */ });
```

- [ ] **Step 2: 跑測試確認失敗** — `rm -f data/app.db data/app.db-wal data/app.db-shm && node tests/coach-payroll-service.test.js`，預期因 `tierProgress` 未匯出而失敗。
- [ ] **Step 3: 實作** `payrollRows`、`tierProgress`、`computeCoachPayroll`。
- [ ] **Step 4: 跑測試確認通過** — 同上指令全 ✓；再跑 `node tests/payroll-service.test.js` 確認原測試不變。
- [ ] **Step 5: Commit** — `薪資：取單一教練的薪資與門檻進度`

### Task 2: 教練端讀取入口

**Files:**
- Modify: `src/server.js`（`import` 加 `computeCoachPayroll`；路由放在 `/api/coach/me/availability-preview` 之後）
- Modify: `package.json`（`test:api` 加 `node tests/coach-payroll-api.test.js`，接在 `payroll-api.test.js` 後面）
- Test: `tests/coach-payroll-api.test.js`

**Interfaces:**
- Consumes: `computeCoachPayroll({ coachId, period })`（Task 1）
- Produces: `GET /api/coach/me/payroll?period=YYYY-MM[&coachId=N]` → Task 1 的回傳物件。`requireCoach`＋`resolveCoach`；`period` 沒帶就不傳。

- [ ] **Step 1: 寫失敗的測試**

資料（直接寫 DB、登入方式都比照 `tests/admin-coach-switch-api.test.js`）：教練 C `cpea-c@x.com`（期別 `2033-02` 內 `2033-01-10T10:00:00`、`2033-01-12T10:00:00` 兩堂各 1500；駐場一筆 `2033-01-11` 18:00–20:00、2 小時、`source 'manual'`、`distance_m 35`、`note '測試備註'`）、非管理者教練 D `cpea-d@x.com`（有密碼、同期 `2033-01-10T14:00:00` 一堂 1000）、一般會員 U `cpea-u@x.com`（`role='user'`、有密碼）。

```js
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
expect('與後台同一位教練同一期逐欄相同', () => { /* 對 /api/admin/payroll?period=2033-02 裡 coachId===cId 那列：oneOnOne.sessions/revenue/pct/salary、group.salary、shift.salary、total */ });
expect('有 tier 區塊', () => { for (const k of ['applies','reached','target','done','booked','remaining','nextPct','gain']) assert.ok(k in c.data.tier); });
```

- [ ] **Step 2: 跑測試確認失敗** — 啟動伺服器（`PORT=3103 LINE_MOCK=1 GMAIL_MOCK=1 GCAL_MOCK=1 npm start`，全新 DB 先 `npm run seed > /dev/null`），`BASE=http://localhost:3103 node tests/coach-payroll-api.test.js`，預期 404。
- [ ] **Step 3: 實作路由。**
- [ ] **Step 4: 重啟伺服器後跑測試確認通過**；再跑 `payroll-api`、`admin-coach-switch-api` 確認沒壞。
- [ ] **Step 5: Commit** — `教練後台：讀取自己的薪資預估`

### Task 3: 畫面文字模組

**Files:**
- Create: `public/coach-payroll-view.js`（匯入時不碰 `document`／`window`）
- Modify: `package.json`（`test` 加 `node tests/coach-payroll-view.test.js`）
- Test: `tests/coach-payroll-view.test.js`

**Interfaces:**
- Consumes: Task 1 的回傳物件（下稱 `data`）＝`{ period, range: { start, end }, currentPeriod, ended, settings: { threshold, pctLow, pctHigh, groupPct }, coach, tier }`，其中：
  - `coach.oneOnOne`＝`{ sessions, revenue, unpriced, future, pct, salary, details }`，`details[]`＝`{ bookingId, startAt: 'YYYY-MM-DDTHH:MM:SS', memberName, sessionType: '1on1'|'1on2', source: 'package'|'walkin', amount, unpriced: boolean, future: boolean }`
  - `coach.group`＝`{ headcount, revenue, discount, pct, salary, details }`，`details[]`＝`{ sessionId, startAt, courseName, headcount, revenue, discount }`；場數＝`details.length`
  - `coach.shift`＝`{ hours, rate: number|null, salary, details }`，`details[]`＝`{ workDate: 'YYYY-MM-DD', startTime: 'HH:MM', endTime: 'HH:MM', hours, source: 'checkin'|'manual' }`
  - `coach.total`；`tier`＝`{ applies, reached, target, done, booked, remaining, nextPct, gain }`
  - 明細已由伺服器照時間由早到晚排好，這裡不重排。
- 格式：日期 `MM/DD`；星期一個字（日一二三四五六）；時間 `HH:MM`；時數 `Math.round(h * 100) / 100` 後轉字串（`6`、`1.5`、`2.33`）。
- 段落的標記：`再 {remaining} 堂` 是 `b`＋`up`；句中的 `{nextPct}%` 與 `NT${gain}` 是 `b`；其餘不標。
- Produces（「段落」＝`{ t: string, b?: true, up?: true }` 的陣列；`plain(segs)` 把段落接成純文字）：
  - `nt(n) → 'NT$32,700'`、`shiftPeriod(period, delta) → 'YYYY-MM'`
  - `periodLabel(data) → { name: '2026 年 12 月期', range: '2026/11/06 – 2026/12/05', isCurrent: boolean }`
  - `heroView(data) → { label, amount, note }`：`label`＝已結束 `'應發合計'`／本期 `'本期預估應發'`／其餘 `'預估應發'`；`amount` 是不含 `NT$` 的千分位數字；`note`＝未結束 `'已上完和已排定的都算在內；取消或改期，金額會跟著變動。'`，已結束 `''`
  - `tierView(data) → null | { doneWidth, bookedWidth, legend: [{ kind: 'done'|'booked'|'left', label, value }], goal: string, text: 段落 }`：`tier.applies` 為 false 回 `null`；寬度是 0–100 的數字（兩位小數），分母＝沒過門檻用 `target`、過了用 `sessions`（0 時寬度 0）
  - `rowsView(data) → [{ key: 'oneOnOne'|'group'|'shift', name, meta: 段落, amount, warn: string|null, count }]`（固定三筆、順序固定；`count`＝明細筆數）
  - `detailItems(data, key) → [{ when, dow, time, title, tag, sub, status: { label, booked }|null, amount }]`
  - `DETAIL_PAGE = 20`、`moreLabel(key, total) → '顯示全部 38 堂'｜'顯示全部 4 場'｜'顯示全部 3 筆'`
  - `FOOT_NOTE = '薪資週期為上月 6 號至當月 5 號。團課和駐場不算進一對一的堂數門檻。'`
- 文字（`{前綴}`＝本期用「本期」，其餘用「這一期」）：
  - 未結束、沒過門檻：`再 {remaining} 堂，{前綴}一對一全部改用 {nextPct}%。`；`gain > 0` 時接 `照目前的實收算，會多 NT${gain}。`；圖例 已上／已排／還差；`goal`＝`滿 {target} 堂升 {nextPct}%`
  - 過了門檻：`{前綴}一對一共 {sessions} 堂，超過 {threshold} 堂，全部適用 {nextPct}%。`；圖例 已上／已排；`goal` 空字串
  - 已結束、沒過門檻：`這一期一對一共 {sessions} 堂，適用 {pctLow}%（滿 {target} 堂才是 {nextPct}%）。`；圖例 已上（`booked > 0` 時加已排）；`goal` 空字串
  - 一對一 meta：`{sessions} 堂・實收 NT$…・適用 {pct}%`；`warn`＝`{unpriced} 堂無單價`
  - 團課 meta：`{場數} 場 {headcount} 人次・實收 NT$…・固定 {pct}%`
  - 駐場 meta：`{hours} 小時・時薪 NT$…`；有時數沒時薪 → `{hours} 小時` 且 `warn`＝`時薪未設定`；沒時數沒時薪 → `0 小時`
  - 一對一明細：`title`＝姓名、`tag`＝`1對1`／`1對2`、`sub`＝`方案`／`散客`、`status`＝`已上`／`已排`、`amount`＝`NT$…` 或 `無單價`
  - 團課明細：`title`＝課程名稱、`sub`＝`{headcount} 人`（有折扣接 `・含折扣 −NT$…`）、`status` null
  - 駐場明細：`when`＝`MM/DD`、`time`＝`HH:MM–HH:MM`、`title`＝`{hours} 小時`、`sub`＝`掃碼`／`補登`、`amount` 空字串

- [ ] **Step 1: 寫失敗的測試**（以 spec 畫面那組數字當固定資料：38 堂、已上 30、已排 8、實收 57,000、50%→60%、門檻 40）

```js
expect('tierView：沒過門檻', () => {
  const v = cv.tierView(base);
  assert.equal(cv.plain(v.text), '再 3 堂，本期一對一全部改用 60%。照目前的實收算，會多 NT$5,700。');
  assert.deepEqual(v.legend, [{ kind: 'done', label: '已上', value: 30 }, { kind: 'booked', label: '已排', value: 8 }, { kind: 'left', label: '還差', value: 3 }]);
  assert.equal(v.goal, '滿 41 堂升 60%');
  assert.deepEqual([v.doneWidth, v.bookedWidth], [73.17, 19.51]);
});
expect('tierView：實收 0 不寫多領多少', () => assert.equal(cv.plain(cv.tierView(zeroRevenue).text), '再 41 堂，本期一對一全部改用 60%。'));
expect('tierView：過了門檻', () => {
  const v = cv.tierView(reached);   // 42 堂、已上 37、已排 5
  assert.equal(cv.plain(v.text), '本期一對一共 42 堂，超過 40 堂，全部適用 60%。');
  assert.equal(v.goal, ''); assert.equal(v.legend.length, 2);
  assert.equal(Math.round(v.doneWidth + v.bookedWidth), 100);
});
expect('tierView：已結束沒過門檻', () => assert.equal(cv.plain(cv.tierView(endedLow).text), '這一期一對一共 38 堂，適用 50%（滿 41 堂才是 60%）。'));
expect('tierView：不是本期的未來期別用「這一期」', () => assert.match(cv.plain(cv.tierView(nextPeriod).text), /^再 \d+ 堂，這一期一對一全部改用 60%。/));
expect('tierView：沒有升階可言 → null', () => assert.equal(cv.tierView(noTier), null));
expect('tierView：0 堂且已過門檻（門檻設很低）寬度不是 NaN、不超過 100', () => { /* Number.isFinite、<= 100 */ });
expect('heroView：三種標題與附註', () => { /* 本期預估應發＋附註／預估應發＋附註／應發合計＋空字串；amount '32,700' */ });
expect('rowsView：三列固定、文字', () => {
  const r = cv.rowsView(base);
  assert.deepEqual(r.map((x) => [x.key, x.name, cv.plain(x.meta), x.amount]), [
    ['oneOnOne', '一對一', '38 堂・實收 NT$57,000・適用 50%', 'NT$28,500'],
    ['group', '團課', '4 場 12 人次・實收 NT$6,000・固定 50%', 'NT$3,000'],
    ['shift', '駐場', '6 小時・時薪 NT$200', 'NT$1,200'],
  ]);
});
expect('rowsView：無單價、時薪未設定、全 0', () => { /* warn '2 堂無單價'；'6 小時'＋warn '時薪未設定'；全 0 時三列 amount 都是 'NT$0'、count 0 */ });
expect('detailItems：一對一、團課、駐場各一筆的欄位', () => { /* 含 dow '四'、status.booked、'無單價'、'4 人・含折扣 −NT$200'、'18:00–20:00'、'補登' */ });
expect('shiftPeriod：跨年', () => { assert.equal(cv.shiftPeriod('2026-12', 1), '2027-01'); assert.equal(cv.shiftPeriod('2027-01', -1), '2026-12'); assert.equal(cv.shiftPeriod('2026-06', 0), '2026-06'); });
expect('periodLabel／moreLabel', () => { /* '2026 年 12 月期'、'2026/11/06 – 2026/12/05'、isCurrent；'顯示全部 38 堂'、'顯示全部 4 場'、'顯示全部 3 筆' */ });
```

- [ ] **Step 2: 跑測試確認失敗** — `node tests/coach-payroll-view.test.js`（模組不存在）。
- [ ] **Step 3: 實作模組。**
- [ ] **Step 4: 跑測試確認通過。**
- [ ] **Step 5: Commit** — `教練後台：薪資預估的畫面文字`

### Task 4: 頁籤、樣式與繪製

**Files:**
- Modify: `public/coach.html`（頁籤按鈕 `data-tab="payroll"` 放在「個人資料」後面、`<section id="tab-payroll" class="tab-panel hidden">`、`.pe-*` 樣式、480px 以下頁籤列的間距）
- Modify: `public/coach.js`（`import` view 模組；`switchTab` 加 `payroll`；新函式 `renderPayroll()`）
- Modify: `DESIGN.md`（Components 加一小節「門檻進度條」：實心＝已上、斜紋＝已排、空＝還差；方角、高 10px；大數字 40px 是這頁唯一的錨點）
- Test: 瀏覽器實測腳本放 scratch（不進版控），比照前幾次的 Playwright 做法

**Interfaces:**
- Consumes: `GET /api/coach/me/payroll`（Task 2）、`coach-payroll-view.js` 全部匯出（Task 3）、既有的 `coachQuery()`、`needsCoachSelection()`、`PICK_PROMPT`、`escapeHtml`、`api`
- 狀態（模組層）：`pePeriod`（null＝本期）、`peOpen`（展開中的列 key 的 Set）、`peShowAll`（已按「顯示全部」的 key 的 Set）、`peSeq`（請求序號）
- 行為：
  - `renderPayroll()`：要選教練時顯示 `PICK_PROMPT`；先畫「載入中…」；`const seq = ++peSeq`，回應回來時 `seq !== peSeq` 就丟掉；失敗顯示「讀取失敗，請重新整理再試一次」。
  - 期別按鈕：上一期／下一期用 `shiftPeriod(data.period, ∓1)`；「本期」設回 null；看的是本期時「本期」加 `is-current`。
  - 換教練或換期別時清空 `peOpen`、`peShowAll`；換教練時 `pePeriod` 也回到 null。
  - 列：`count === 0` 的列不是按鈕、沒有箭頭；其餘點一下切換 `peOpen`，只重畫內容不重打 API。
  - 明細：先顯示 `DETAIL_PAGE` 筆，超過才出現 `moreLabel` 按鈕。
  - 手機：`@media (max-width:480px)` 頁籤 `white-space:nowrap; flex:1 0 auto; padding-left/right:6px; letter-spacing:.02em`，頁籤列 `gap:0`。
- 樣式從 `.superpowers/pe-proto/pe.css` 的共用段與 `.pe-a` 段搬入；字級換成教練後台已有的階（11／12／12.5／13／14／15.5／17），大數字 40px（手機 36px）。

- [ ] **Step 1: 寫瀏覽器實測腳本並確認現在會失敗**（頁籤不存在）。做法：Playwright 從 `createRequire('/Users/ryansheu/.npm/_npx/5c6d8c4f680fcd0a/node_modules/x.js')('playwright')` 載入；本機伺服器跑在 `PORT=3103`（全新 DB＋`npm run seed > /dev/null`，登入帳號從 `src/db/seed.js` 讀，不要印出來）；一般教練帳號由腳本直接寫進 DB（虛構資料）。各種狀態的畫面用 `page.route` 攔 `/api/coach/me/payroll` 回固定的 JSON；另外跑一輪不攔截的真資料，拿來跟後台那一列比。腳本與截圖放 `.superpowers/pe-check/`（不進版控）。檢查項：
  - 一般教練登入看得到頁籤、沒有教練下拉；管理者換教練後內容跟著換。
  - 沒過門檻／過門檻／已結束／整期沒資料／無單價／時薪未設定 各一組資料，文字與 spec 一致。
  - 大數字等於三列薪資相加，且等於後台同一位教練那列的應發合計。
  - 上一期、下一期、本期；跨年。
  - 三列各自開合；`count 0` 的列點了沒反應；超過 20 筆出現「顯示全部」，按了全部出現。
  - 姓名 `<img src=x onerror=alert(1)>` 以文字顯示、頁面沒有多出 `img`。
  - 把第一個請求延後回應、期間切到下一期：畫面停在下一期。
  - 1280 與 390 兩種寬度：沒有橫向捲動；390 時五個頁籤同一列、每個只有一行字；原本四個頁籤都還切得過去。
- [ ] **Step 2: 實作 `coach.html`、`coach.js`、`DESIGN.md`。**
- [ ] **Step 3: 跑實測腳本到全過，逐張看截圖**（對照 `.superpowers/pe-proto/a-desktop.png`、`a-mobile.png`）。
- [ ] **Step 4: 驗證新檢查真的會紅** — 用 `page.route` 回一份拿掉序號判斷的 `coach.js`，確認「較舊回應不蓋掉新畫面」那項變紅；再回一份不跳脫的版本確認 XSS 那項變紅。
- [ ] **Step 5: 全套測試** — `rm -f data/app.db data/app.db-wal data/app.db-shm && npm test`（全 ✓）；伺服器跑著時跑薪資與教練相關的 API 測試檔。
- [ ] **Step 6: Commit** — `教練後台：薪資預估頁籤`
