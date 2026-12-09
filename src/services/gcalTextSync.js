// 改會員姓名／電話後，更新 Google 事件的標題與說明（只寫 summary／description）。
// 事件不存在或已刪除時絕不寫入、不補建。處理途中被重新排入（rev 變了）→ 'skipped'，不動新列。
import { db, nowLocal, offsetLocal } from '../db/connection.js';
import { getGcalCalendarId } from './discountService.js';
import { isGcalEnabled, eventIdForBooking, buildEventBody } from './gcalSync.js';
import { getEvent, patchEvent } from './gcalClient.js';
import { getSetting, setSetting } from './discountService.js';

export const MAX_ATTEMPTS = 3;
export const BATCH_LIMIT = 100; // 每一輪最多處理幾筆
export const RETRY_GAP_MS = 4 * 60_000; // 失敗過的列至少隔這麼久才再試

/** 把該會員（主客人或同行）所有已確認且有事件的預約排入清單；已在清單的重置。回筆數。 */
export function enqueueMemberBookings(userId) {
  if (!isGcalEnabled()) return 0;
  const r = db.prepare(`
    INSERT INTO gcal_text_queue (booking_id, source, attempts, rev, queued_at)
    SELECT id, 'edit', 0, 1, ? FROM bookings
    WHERE status = 'confirmed' AND gcal_event_id IS NOT NULL AND (member_id = ? OR member2_id = ?)
    ON CONFLICT(booking_id) DO UPDATE SET
      source = 'edit', attempts = 0, rev = rev + 1,
      last_error = NULL, last_status = NULL, last_tried_at = NULL, queued_at = excluded.queued_at
  `).run(nowLocal(), userId, userId);
  return Number(r.changes);
}

/** 錯誤分類：network | auth | forbidden | rate_limit | server | other */
export function classifyError({ status, error } = {}) {
  const msg = String(error || '');
  if (!status) {
    if (msg.startsWith('network:')) return 'network';
    if (/^token |^jwt_signing|gcal_not_configured/.test(msg)) return 'auth';
    return 'other';
  }
  if (status === 401) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 403) return /ratelimitexceeded/i.test(msg) ? 'rate_limit' : 'forbidden';
  if (status >= 500 && status <= 599) return 'server';
  return 'other';
}

const gone = (r) => r.status === 404 || r.status === 410;

/** 處理單筆：'patched' | 'removed' | 'failed' | 'skipped'。永不拋例外。 */
export async function processOne(bookingId) {
  let rev;
  try {
    const q = db.prepare('SELECT rev FROM gcal_text_queue WHERE booking_id = ?').get(bookingId);
    if (!q) return 'removed';
    rev = q.rev; // 必須在第一個 await 之前讀出
    const done = (result) => (
      Number(db.prepare('DELETE FROM gcal_text_queue WHERE booking_id = ? AND rev = ?').run(bookingId, rev).changes)
        ? result : 'skipped'
    );
    const fail = (r) => (
      Number(db.prepare(
        `UPDATE gcal_text_queue SET attempts = attempts + 1, last_error = ?, last_status = ?, last_tried_at = ?
         WHERE booking_id = ? AND rev = ?`
      ).run(String(r.error ?? ''), r.status || null, nowLocal(), bookingId, rev).changes)
        ? 'failed' : 'skipped'
    );

    const b = db.prepare('SELECT status, gcal_event_id FROM bookings WHERE id = ?').get(bookingId);
    if (!b || b.status !== 'confirmed' || !b.gcal_event_id) return done('removed');

    const calId = getGcalCalendarId();
    const g = await getEvent(calId, eventIdForBooking(bookingId));
    if (!g.ok) return gone(g) ? done('removed') : fail(g);
    if (g.event?.status === 'cancelled') return done('removed');

    const body = buildEventBody(bookingId);
    if ((g.event?.summary ?? '') === (body.summary ?? '') && (g.event?.description ?? '') === (body.description ?? '')) {
      return done('removed');
    }
    const p = await patchEvent(calId, eventIdForBooking(bookingId), { summary: body.summary, description: body.description });
    if (p.ok) return done('patched');
    return gone(p) ? done('removed') : fail(p);
  } catch (e) {
    // 丟出例外也算一次失敗（否則會停在 0 次、無限重試且看不到原因）；rev 已變就不動新列
    if (rev === undefined) return 'failed';
    try {
      return Number(db.prepare(
        `UPDATE gcal_text_queue SET attempts = attempts + 1, last_error = ?, last_status = NULL, last_tried_at = ?
         WHERE booking_id = ? AND rev = ?`
      ).run('internal: ' + (e?.message ?? String(e)), nowLocal(), bookingId, rev).changes) ? 'failed' : 'skipped';
    } catch {
      return 'failed';
    }
  }
}

/** 上線那次全面比對：把所有已確認且有事件的預約排入（source='sweep'）。只做一次；回新排入筆數。 */
export function enqueueAllOnce() {
  if (getSetting('gcal_text_backfill_done')) return 0;
  if (!isGcalEnabled()) return 0; // 日曆同步關閉：不做、不設旗標
  const r = db.prepare(`
    INSERT INTO gcal_text_queue (booking_id, source, attempts, rev, queued_at)
    SELECT id, 'sweep', 0, 1, ? FROM bookings
    WHERE status = 'confirmed' AND gcal_event_id IS NOT NULL
    ON CONFLICT(booking_id) DO NOTHING
  `).run(nowLocal());
  setSetting('gcal_text_backfill_done', '1');
  return Number(r.changes);
}

/** 挑出這一輪要處理的預約編號（同步、一次選出）。 */
function pickBatch(includeRetries) {
  const retry = includeRetries
    ? ' OR (attempts BETWEEN 1 AND ? AND last_tried_at <= ?)'
    : '';
  const args = includeRetries ? [MAX_ATTEMPTS - 1, offsetLocal(-RETRY_GAP_MS)] : [];
  return db.prepare(`
    SELECT booking_id FROM gcal_text_queue
    WHERE attempts = 0${retry}
    ORDER BY (source = 'edit') DESC, queued_at ASC, booking_id ASC
    LIMIT ?
  `).all(...args, BATCH_LIMIT).map((r) => r.booking_id);
}

async function runPass(includeRetries) {
  const ids = pickBatch(includeRetries); // 在第一個 await 之前選好
  for (const id of ids) {
    try { await processOne(id); } catch (e) { console.error('[gcalTextSync] processOne error:', e); }
  }
}

let inflight = null;
let pending = null; // 跑的途中又被要求：{ includeRetries }，跑完補一輪

/** 處理清單。同時只跑一輪；途中再呼叫回同一個 Promise，並在這輪結束後補跑。永不 reject。 */
export function runTextQueue({ includeRetries = false } = {}) {
  if (!isGcalEnabled()) return Promise.resolve();
  if (inflight) {
    pending = { includeRetries: !!(pending?.includeRetries || includeRetries) };
    return inflight;
  }
  const loop = async () => {
    try {
      let opts = { includeRetries: !!includeRetries };
      for (;;) {
        await runPass(opts.includeRetries);
        if (!pending) break;
        opts = pending; pending = null;
      }
    } catch (e) {
      console.error('[gcalTextSync] runTextQueue error:', e);
    }
  };
  // finally 的回呼一定在非同步時機執行，不會在 inflight 指派前就清掉
  inflight = loop().finally(() => { inflight = null; pending = null; });
  return inflight;
}

/** 排程進入點：清掉不用處理的列 → 全面比對（一次）→ 補送（含失敗過的）。 */
export async function textSyncTick() {
  if (!isGcalEnabled()) return;
  db.prepare(`
    DELETE FROM gcal_text_queue WHERE booking_id NOT IN (
      SELECT id FROM bookings WHERE status = 'confirmed' AND gcal_event_id IS NOT NULL
    )
  `).run();
  enqueueAllOnce();
  await runTextQueue({ includeRetries: true });
}
