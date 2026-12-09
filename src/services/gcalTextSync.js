// 改會員姓名／電話後，更新 Google 事件的標題與說明（只寫 summary／description）。
// 事件不存在或已刪除時絕不寫入、不補建。處理途中被重新排入（rev 變了）→ 'skipped'，不動新列。
import { db, nowLocal, offsetLocal } from '../db/connection.js';
import { getGcalCalendarId, getSetting, setSetting } from './discountService.js';
import { isGcalEnabled, eventIdForBooking, buildEventBody } from './gcalSync.js';
import { getEvent, patchEvent } from './gcalClient.js';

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

/** 錯誤分類：network | auth | forbidden | rate_limit | server | time_mismatch | other */
export function classifyError({ status, error } = {}) {
  const msg = String(error || '');
  if (!status) {
    if (msg.startsWith('network:')) return 'network';
    if (msg.startsWith('time_mismatch')) return 'time_mismatch';
    if (/^token HTTP 5\d\d/.test(msg)) return 'server';
    if (/^token |^jwt_signing|gcal_not_configured/.test(msg)) return 'auth';
    return 'other';
  }
  if (status === 401) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 403) return /ratelimitexceeded|quotaexceeded|dailylimitexceeded/i.test(msg) ? 'rate_limit' : 'forbidden';
  if (status >= 500 && status <= 599) return 'server';
  return 'other';
}

/** Google 的 RFC 3339 時間（任何時區）與系統台北牆鐘字串是否同一個瞬間（精確到秒）。無法判斷一律 false。 */
function sameInstant(iso, localTaipei) {
  if (typeof iso !== 'string') return false;
  const a = Date.parse(iso);
  const b = Date.parse(String(localTaipei) + '+08:00');
  return Number.isFinite(a) && Number.isFinite(b) && Math.floor(a / 1000) === Math.floor(b / 1000);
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

    const b = db.prepare('SELECT status, gcal_event_id, start_at, end_at FROM bookings WHERE id = ?').get(bookingId);
    if (!b || b.status !== 'confirmed' || !b.gcal_event_id) return done('removed');

    const calId = getGcalCalendarId();
    const g = await getEvent(calId, eventIdForBooking(bookingId));
    if (!g.ok) return gone(g) ? done('removed') : fail(g);
    if (g.event?.status === 'cancelled') return done('removed');

    // Google 上的時間和系統不同時絕不寫入：PATCH 會讓反向同步重看這個事件而改動預約時間
    const ev = g.event;
    if (!sameInstant(ev?.start?.dateTime, b.start_at) || !sameInstant(ev?.end?.dateTime, b.end_at)) {
      const gs = ev?.start?.dateTime ?? ev?.start?.date ?? '?';
      const ge = ev?.end?.dateTime ?? ev?.end?.date ?? '?';
      return fail({ error: `time_mismatch: Google ${gs}～${ge} / 系統 ${b.start_at}～${b.end_at}` });
    }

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
    } finally {
      // 迴圈決定停止的同一個同步時刻就清掉，不留空檔讓途中進來的要求被吃掉
      inflight = null; pending = null;
    }
  };
  // loop 內一定先 await（await runPass(...)）才可能走到 finally，所以 finally 必在這行指派之後的微任務才跑
  inflight = loop();
  return inflight;
}

const MAX_ITEMS_PER_GROUP = 50;

/** 失敗清單（attempts 達上限、預約仍有效），依原因分組。 */
export function listFailures() {
  const rows = db.prepare(`
    SELECT q.booking_id, q.last_error, q.last_status, q.last_tried_at,
           b.start_at, c.display_name AS coach_name, m.name AS member_name, m2.name AS companion_name
    FROM gcal_text_queue q
    JOIN bookings b ON b.id = q.booking_id
    LEFT JOIN coaches c ON c.id = b.coach_id
    LEFT JOIN users m ON m.id = b.member_id
    LEFT JOIN users m2 ON m2.id = b.member2_id
    WHERE q.attempts >= ? AND b.status = 'confirmed' AND b.gcal_event_id IS NOT NULL
    ORDER BY b.start_at ASC, q.booking_id ASC
  `).all(MAX_ATTEMPTS);
  const byKind = new Map();
  for (const r of rows) {
    const kind = classifyError({ status: r.last_status, error: r.last_error });
    let g = byKind.get(kind);
    if (!g) { g = { kind, raw: null, count: 0, lastTriedAt: null, items: [] }; byKind.set(kind, g); }
    g.count += 1;
    if (g.lastTriedAt === null || (r.last_tried_at ?? '') > g.lastTriedAt) {
      g.lastTriedAt = r.last_tried_at ?? null; g.raw = r.last_error ?? null;
    }
    if (g.items.length < MAX_ITEMS_PER_GROUP) {
      g.items.push({
        bookingId: r.booking_id, startAt: r.start_at, coachName: r.coach_name ?? null,
        memberName: r.member_name ?? null, companionName: r.companion_name ?? null,
      });
    }
  }
  const groups = [...byKind.values()].sort((a, b) => b.count - a.count || (a.kind < b.kind ? -1 : 1));
  return { count: groups.reduce((n, g) => n + g.count, 0), groups };
}

/** 把失敗滿次數的列重新排入（排在前面）。回筆數。 */
export function retryFailures() {
  const r = db.prepare(`
    UPDATE gcal_text_queue SET source = 'edit', attempts = 0, rev = rev + 1,
      last_error = NULL, last_status = NULL, last_tried_at = NULL, queued_at = ?
    WHERE attempts >= ? AND booking_id IN (
      SELECT id FROM bookings WHERE status = 'confirmed' AND gcal_event_id IS NOT NULL
    )
  `).run(nowLocal(), MAX_ATTEMPTS);
  return Number(r.changes);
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
