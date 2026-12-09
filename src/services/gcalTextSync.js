// 改會員姓名／電話後，更新 Google 事件的標題與說明（只寫 summary／description）。
// 事件不存在或已刪除時絕不寫入、不補建。處理途中被重新排入（rev 變了）→ 'skipped'，不動新列。
import { db, nowLocal } from '../db/connection.js';
import { getGcalCalendarId } from './discountService.js';
import { isGcalEnabled, eventIdForBooking, buildEventBody } from './gcalSync.js';
import { getEvent, patchEvent } from './gcalClient.js';

export const MAX_ATTEMPTS = 3;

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
  try {
    const q = db.prepare('SELECT rev FROM gcal_text_queue WHERE booking_id = ?').get(bookingId);
    if (!q) return 'removed';
    const rev = q.rev; // 必須在第一個 await 之前讀出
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
  } catch {
    return 'failed';
  }
}
