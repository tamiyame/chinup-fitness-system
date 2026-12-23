# 連續預約一次全部改期 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 「改時段」面板多一顆「連續預約改期」，列出清單、再確認一次後，把整串還沒上的預約一次改期。

**Architecture:** `bookingService` 用一個純計算函式算出每堂去哪裡、哪些留下；預覽與套用共用它，套用在同一個交易裡重算後寫入。前端把清單 HTML 做成可單獨測試的模組，`coach.js` 只負責接線。

**Tech Stack:** Node 24、Express、node:sqlite、靜態 ES module 前端、plain-node 測試腳本。

**Spec:** `docs/superpowers/specs/2026-12-23-series-reschedule-design.md`

## Global Constraints

- 按鈕文字：`連續預約改期`、`確定全部改期`、`返回`。
- 範圍：同 `recurring_group_id`、同 `coach_id`、同 `member_id`、`status='confirmed'`、`start_at > nowLocal()`。
- 留下的原因代碼：`conflict`、`past`、`same`。
- 時間是台北牆鐘字串 `YYYY-MM-DDTHH:MM:SS`；日期加減用 UTC 計算，不受機器時區影響。
- 測試資料一律虛構；測試用隔離的 `DB_PATH`。
- commit 結尾 `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`。

## Review Focus

1. 整串往後移一週（每堂的新位置就是下一堂的舊位置）→ 全部改成功，不撞唯一索引（Task 1）。
2. 後一堂撞期留在原地 → 前一堂也要留下並列出，不能丟錯或蓋掉（Task 1）。
3. 點開的是已經上過的那堂 → 以它算位移，只動還沒上的（Task 1）。
4. 同一天有兩堂、時間統一後會疊在一起 → 先的改、後的留（Task 1）。
5. 看清單到確認之間新時段被訂走 → 套用時留下那堂，提示寫實際數字（Task 1、3）。

---

### Task 1: 後端計算、套用、通知

**Files:**
- Modify: `src/services/bookingService.js`（`rescheduleBooking` 之後）、`src/services/notifications.js`、`src/services/lineNotifyPolicy.js`
- Test: `tests/series-reschedule.test.js`（新增並加進 `package.json` 的 `test`）

**Interfaces — Produces:**
- `previewSeriesReschedule({ bookingId, newStartAt, actorUserId, isAdmin })` → `{ memberName, moves: [{ id, from, to }], stays: [{ id, from, to, reason }] }`，依 `from` 由早到晚。
- `rescheduleSeries({ 同上 })` → `{ ok: true, moved: [id], stays }`；沒有可改的 → 409 `nothing_to_move`。
- 共用錯誤：400 `invalid_start_at`、404 `booking_not_found`、409 `already_cancelled`、403 `forbidden`、409 `not_recurring`。
- 通知類型 `booking_series_rescheduled`、`booking_series_rescheduled_coach`，掛在 `booking_reschedule` 開關。

- [ ] 寫測試：基本平移（日期＋時間）、已上過的／他教練的／他客人的／已取消的不動、往後與往前移一週、撞期留下與連鎖留下、移到過去留下、本來就在新時間、同日兩堂疊到、點開已上過的那堂、預覽不寫入、套用後 `gcal_event_id` 清空、通知各一則且文字正確、教練本人操作不通知教練、同行只算自己的堂數、權限與錯誤代碼。
- [ ] 跑測試，確認因為函式不存在而失敗。
- [ ] 實作。留下的集合只增不減，反覆算到不再變動。寫入順序：往後移由晚到早、往前移由早到晚，避開唯一索引。
- [ ] 跑測試通過，跑 `npm test` 全過，commit。

### Task 2: API

**Files:**
- Modify: `src/server.js`（單堂 reschedule 路由之後）
- Test: `tests/booking-edit-api.test.js`

**Interfaces — Produces:**
- `POST /api/coach/bookings/:id/reschedule-series/preview`、`PATCH /api/coach/bookings/:id/reschedule-series`，body 都是 `{ startAt }`，都要 `requireCoach`。
- 套用成功後在背景逐筆 `await syncBookingUpdate(id)`，不擋回應。

- [ ] 寫測試：預覽 200 且資料庫沒變、套用 200 且時間改了、模擬模式下 `gcal_event_id` 補回、他教練 403、未登入 401、單筆預約 409 `not_recurring`。
- [ ] 確認失敗 → 實作 → 通過 → commit。

### Task 3: 畫面

**Files:**
- Create: `public/series-reschedule-view.js`
- Modify: `public/coach.js`（`renderBkResched`）、`public/style.css`（`.bke-*` 附近）
- Test: `tests/series-reschedule-view.test.js`（新增並加進 `package.json` 的 `test`）

**Interfaces — Produces:**
- `seriesConfirmHtml({ memberName, moves, stays })` → HTML；鈕的 id：`bke-series-go`（有可改的才有）、`bke-series-back`。
- `seriesDoneText({ moved, stays })` → `已改期 N 堂` 或 `已改期 N 堂，M 堂維持原時間`。

- [ ] 寫測試：標題數字、日期格式、三種原因文字、沒有可改時不出現確定鈕、姓名跳脫、完成文字。
- [ ] 確認失敗 → 實作模組與接線（半秒內不能按確定、送出中停用兩顆鈕、返回保留選的日期時間、視窗關掉後回來的結果不畫）→ 通過 → commit。

### 收尾

- [ ] `npm test` 全過；API 測試逐支跑，跟 `main` 對照。
- [ ] 真的教練後台頁面用瀏覽器走一遍（桌機＋手機寬），虛構資料。
- [ ] 一位獨立審查者看整個分支，修掉發現的問題。
- [ ] 推分支、開 draft PR、留本機預覽給業主。
