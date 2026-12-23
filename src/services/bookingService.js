import { db, tx, nowLocal } from '../db/connection.js';
import { ApiError } from './registration.js';
import { findOrCreateUserByPhone, getUserByPhoneAndName } from './userService.js';
import { notify, notifyAdmins, fmtDateForLine } from './notifications.js';
import { generateBindCode } from './lineBindingService.js';
import { applyDiscountTx, releaseRedemption, getOneOnOnePriceByType, getLineOfficialUrl } from './discountService.js';
import { refundOne as refundPackageOne, deductOne as pkgDeductOne, getPackage as pkgGetPackage, closeOnlineSinglePackage, createOnlineSingleForBooking } from './packageService.js';
import { assertBookableTx, computeAvailableSlots } from './availabilityService.js';
import { sendPaymentConfirmedEmail } from './emailService.js';

const START_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const insertBookingStmt = db.prepare(`
  INSERT INTO bookings (coach_id, member_id, start_at, end_at, note, session_type, member2_id)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const getBookingStmt = db.prepare('SELECT * FROM bookings WHERE id = ?');

const cancelBookingStmt = db.prepare(`
  UPDATE bookings
  SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?
  WHERE id = ? AND status = 'confirmed'
`);

// 預約從 confirmed 轉 cancelled 的當下呼叫一次（呼叫端須保證恰在轉移當下），依方案來源與付款狀態分流：
//   沒有方案                    → 釋放折扣碼用量
//   教練開立(staff)             → 回補 1 堂（失敗不阻斷）＋釋放折扣碼用量
//   線上單堂未付款、或已退款    → 回補後整張方案作廢（由關閉一併釋放折扣碼用量）；錢不在店裡，不留堂
//     （已退款卻仍未取消只會出現在人工改過的舊資料：現行退款一定連同取消）
//   線上單堂已付款且未退款      → 回補、保留 1 堂可改約，折扣碼用量不釋放（錢還在）
// 回 { creditKept }：取消後是否真的留下一堂可用的方案堂數。
function settleCancelledBooking(b) {
  const release = () => releaseRedemption({ kind: 'booking', refId: b.id });
  if (!b || !b.package_id) { if (b) release(); return { creditKept: false }; }
  const p = pkgGetPackage(b.package_id);
  try { refundPackageOne(b.package_id); } catch { /* 回補失敗不阻斷取消 */ }
  if (p && p.source === 'online') {
    if (!b.paid_at || b.refunded_at) { closeOnlineSinglePackage(b.package_id); return { creditKept: false }; }
    return { creditKept: true };
  }
  release();
  return { creditKept: true };
}

const listMemberStmt = db.prepare(`
  SELECT b.*, c.display_name AS coach_display_name, c.id AS coach_id
  FROM bookings b
  JOIN coaches c ON c.id = b.coach_id
  WHERE b.member_id = ?
  ORDER BY b.start_at DESC
`);

const listCoachStmt = db.prepare(`
  SELECT b.*, u.name AS member_name, u.email AS member_email, u2.name AS companion_name
  FROM bookings b
  JOIN users u ON u.id = b.member_id
  LEFT JOIN users u2 ON u2.id = b.member2_id
  WHERE b.coach_id = ?
  ORDER BY b.created_at DESC, b.id DESC
`);

const getCoachStmt = db.prepare('SELECT * FROM coaches WHERE id = ?');
const getUserNameStmt = db.prepare('SELECT name FROM users WHERE id = ?');

const getUserBasicStmt = db.prepare('SELECT id, name, phone, role FROM users WHERE id = ?');

/** 同行守則（既有會員 id 版；教練登錄／後台編輯用）。回 users 列或 null。 */
function resolveCompanionById({ companionId, memberId, sessionType }) {
  if (companionId == null || companionId === '') return null;
  if (sessionType !== '1on2') throw new ApiError(400, 'companion_not_allowed');
  const id = Number(companionId);
  const u = Number.isInteger(id) ? getUserBasicStmt.get(id) : null;
  if (!u || u.role !== 'user') throw new ApiError(404, 'companion_not_found');
  if (u.id === Number(memberId)) throw new ApiError(400, 'companion_same_person');
  return u;
}

/** 同行守則（公開頁姓名＋電話版）：兩者皆須有值；建立或對到既有一般會員（員工電話 409）。 */
function resolveCompanionByPhone({ companion, memberId, memberPhone, sessionType }) {
  if (!companion) return null;
  const name = typeof companion.name === 'string' ? companion.name.trim() : '';
  const phone = typeof companion.phone === 'string' ? companion.phone.trim() : '';
  if (!name && !phone) return null;                        // 兩欄留白＝沒有同行
  if (sessionType !== '1on2') throw new ApiError(400, 'companion_not_allowed');
  if (!name || !phone) throw new ApiError(400, 'invalid_companion');
  if (phone === String(memberPhone)) throw new ApiError(400, 'companion_same_person');
  let u;
  try { u = findOrCreateUserByPhone({ phone, name }); }
  catch (e) { if (e instanceof ApiError && e.code === 'invalid_phone') throw new ApiError(400, 'invalid_companion'); throw e; }
  if (u.id === Number(memberId)) throw new ApiError(400, 'companion_same_person');
  return u;
}

/** 員工端通知用的客人標籤：有同行 → 「主客人＋同行」。 */
function partyLabel(b) {
  const m = getUserNameStmt.get(b.member_id)?.name || '';
  const c = b.member2_id ? getUserNameStmt.get(b.member2_id)?.name : null;
  return c ? `${m}＋${c}` : m;
}

/** 會員端通知鏡射：主客人與同行（若有）各一則同款通知。 */
function notifyCustomers(b, type, vars) {
  notify({ userId: b.member_id, sessionId: null, type, vars });
  if (b.member2_id) notify({ userId: b.member2_id, sessionId: null, type, vars });
}

const listPendingPaymentStmt = db.prepare(`
  SELECT b.id, b.start_at, b.session_type, b.created_at, b.recurring_group_id,
         b.original_amount, b.discount_amount, b.discount_code,
         u.name AS member_name, u.phone AS member_phone,
         u2.name AS companion_name,
         c.display_name AS coach_display_name
  FROM bookings b
  JOIN users u ON u.id = b.member_id
  LEFT JOIN users u2 ON u2.id = b.member2_id
  JOIN coaches c ON c.id = b.coach_id
  WHERE b.status = 'confirmed' AND b.paid_at IS NULL
  ORDER BY b.created_at DESC, b.id DESC
`);

// Returns the member's most recent non-cancelled 1-on-1 booking and the coach
// data joined through. ORDER by start_at so multi-booking same-day is
// deterministic. Filtered to is_active coaches — a deactivated coach should
// not surface as "your recent coach".
const getMostRecentBookingWithCoachStmt = db.prepare(`
  SELECT
    b.start_at             AS start_at,
    c.id                   AS coach_id,
    c.display_name         AS coach_display_name,
    c.specialty            AS coach_specialty,
    c.bio                  AS coach_bio,
    c.avatar_path          AS coach_avatar_path
  FROM bookings b
  JOIN coaches c ON c.id = b.coach_id
  WHERE b.member_id = ?
    AND b.status != 'cancelled'
    AND c.is_active = 1
  ORDER BY b.start_at DESC
  LIMIT 1
`);

// 核心建單：寫 bookings + 通知教練/會員。不碰點數。
function createBookingCore({ coach, memberId, startAt, note, sessionType = '1on1', silent = false, enforceAvailability = true, member2Id = null }) {
  const endAt = addMinutes(startAt, 60);
  // 同教練重疊 / 全店容量（tx 內、純 DB → 無競態）。UNIQUE index 仍為最後兜底。
  // enforceAvailability=false（員工手動登錄）：跳過班表/容量檢查，允許任意整點；
  // 仍靠 INSERT 的 UNIQUE(coach_id,start_at) 擋同教練同整點重複。
  if (enforceAvailability) {
    assertBookableTx({ coachId: coach.id, startAt, endAt, units: sessionType === '1on2' ? 2 : 1 });
  }
  let bookingId;
  try {
    const info = insertBookingStmt.run(coach.id, memberId, startAt, endAt, note, sessionType, member2Id);
    bookingId = info.lastInsertRowid;
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new ApiError(409, 'slot_taken');
    throw e;
  }
  const memberRow = getUserNameStmt.get(memberId);
  if (memberRow && !silent) {  // silent：循環預約逐堂不通知（由呼叫端發一則摘要）
    const startFmt = fmtDateForLine(startAt);
    const label = partyLabel({ member_id: memberId, member2_id: member2Id });
    notify({ userId: coach.user_id, sessionId: null, type: 'booking_created',
      vars: { member_name: label, start_at: startFmt } });
    notifyCustomers({ member_id: memberId, member2_id: member2Id }, 'booking_confirmed',
      { coach_display_name: coach.display_name, start_at: startFmt });
    // 加掛：店家管理者廣播（第三人稱、中性，沿用 booking_created 文案）
    notifyAdmins({ type: 'booking_created', excludeUserIds: [memberId, member2Id, coach.user_id].filter(Boolean), vars: { member_name: label, start_at: startFmt } });
  }
  return { id: bookingId, startAt, endAt };
}

// 程式裡只有示範資料（seed-demo，另有幾個舊測試）在用：建出來的預約不掛方案（package_id NULL），正式流程不要接它。
export function createBooking({ coachId, memberId, startAt, note = null }) {
  if (!coachId || !memberId || !startAt) throw new ApiError(400, 'missing_fields');
  if (typeof startAt !== 'string' || !START_AT_RE.test(startAt)) throw new ApiError(400, 'invalid_start_at');
  const coach = getCoachStmt.get(coachId);
  if (!coach) throw new ApiError(404, 'coach_not_found');
  if (!coach.is_active) throw new ApiError(409, 'coach_inactive');
  return tx(() => createBookingCore({ coach, memberId, startAt, note }));
}

export function createBookingAnon({ coachId, startAt, name, phone, note = null, discountCode = null, sessionType = '1on1', email = null, companion = null }) {
  if (!coachId || !startAt) throw new ApiError(400, 'missing_fields');
  if (sessionType !== '1on1' && sessionType !== '1on2') throw new ApiError(400, 'invalid_session_type');
  if (typeof startAt !== 'string' || !START_AT_RE.test(startAt)) throw new ApiError(400, 'invalid_start_at');
  if (email != null && email !== '' && !EMAIL_RE.test(email)) throw new ApiError(400, 'invalid_email');
  const coach = getCoachStmt.get(coachId);
  if (!coach) throw new ApiError(404, 'coach_not_found');
  if (!coach.is_active) throw new ApiError(409, 'coach_inactive');
  return tx(() => {
    const user = findOrCreateUserByPhone({ phone, name });
    const companionUser = resolveCompanionByPhone({ companion, memberId: user.id, memberPhone: phone, sessionType });
    const r = createBookingCore({ coach, memberId: user.id, startAt, note, sessionType, member2Id: companionUser ? companionUser.id : null });
    // 綁定碼只發給一般會員（縱深防禦：Fix A 已擋員工電話，這裡再保險一次）。
    if (user.role === 'user' && !user.line_user_id) r.lineBindCode = generateBindCode(user.id).code;
    r.lineOfficialUrl = getLineOfficialUrl();
    const subtotal = getOneOnOnePriceByType(sessionType);
    let originalAmount = subtotal, discountAmount = null, discountCode_ = null, finalAmount = subtotal;
    const applied = applyDiscountTx({ code: discountCode, phone, subtotal, kind: 'booking', refId: r.id, qty: 1 });
    if (applied) { discountAmount = applied.discountAmount; discountCode_ = applied.discountCode; finalAmount = applied.finalTotal; }
    db.prepare('UPDATE bookings SET original_amount=?, discount_amount=?, discount_code=?, customer_email=? WHERE id=?')
      .run(originalAmount, discountAmount, discountCode_, (email || null), r.id);
    // 線上單堂一律建成「一堂的方案」；與預約同一個交易，失敗整筆回滾。結果不放進回傳物件。
    createOnlineSingleForBooking(r.id);
    r.sessionType = sessionType;
    r.customerEmail = email || null;
    r.originalAmount = originalAmount; r.discountAmount = discountAmount; r.discountCode = discountCode_; r.finalAmount = finalAmount;
    r.companionName = companionUser ? companionUser.name : null;
    return r;
  });
}

export function cancelBooking({ bookingId, actorUserId, isCoach = false, reason = null, adminOnBehalf = false }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');

    const coach = getCoachStmt.get(b.coach_id);

    if (isCoach) {
      if (!coach) throw new ApiError(404, 'coach_not_found');
      // adminOnBehalf：管理者代理該教練取消，跳過「擁有權」檢查（route 已驗證 is_admin + coachId 相符）
      if (!adminOnBehalf && coach.user_id !== actorUserId) throw new ApiError(403, 'forbidden');
      if (!reason || !reason.trim()) throw new ApiError(400, 'missing_reason');
    } else {
      if (b.member_id !== actorUserId && b.member2_id !== actorUserId) throw new ApiError(403, 'forbidden');
    }

    cancelBookingStmt.run(nowLocal(), actorUserId, reason, bookingId);
    settleCancelledBooking(b);

    // Phase 3C: notify the OTHER party (the one who didn't cancel)
    const memberRow = getUserNameStmt.get(b.member_id);
    if (coach && memberRow) {
      const startFmt = fmtDateForLine(b.start_at);
      // adminOnBehalf 視為教練取消：通知會員「教練取消」
      const isCoachCancel = adminOnBehalf || actorUserId === coach.user_id;
      if (isCoachCancel) {
        notifyCustomers(b, 'booking_cancelled_by_coach',
          { coach_display_name: coach.display_name, start_at: startFmt });
      } else {
        notify({
          userId: coach.user_id,
          sessionId: null,
          type: 'booking_cancelled_by_member',
          vars: { member_name: getUserNameStmt.get(actorUserId)?.name || memberRow.name, start_at: startFmt },
        });
        const otherId = actorUserId === b.member_id ? b.member2_id : b.member_id;
        if (otherId) notify({ userId: otherId, sessionId: null, type: 'booking_cancelled_by_companion',
          vars: { other_name: getUserNameStmt.get(actorUserId)?.name || '', coach_display_name: coach.display_name, start_at: startFmt } });
      }
    }

    return { ok: true };
  });
}

/** gcal 刪除事件 → 自動取消（對客人與教練皆靜默；管理者通知由呼叫端 gcalPull 發）。
 *  方案與折扣碼依 settleCancelledBooking 分流（教練開立的回補 1 堂；線上單堂未付款作廢、已付款保留 1 堂）；
 *  回傳的 refunded＝取消後是否真的留下可用堂數。cancel_reason 供稽核；事件已不存在故清 gcal_event_id（免 reconcile 再刪）。 */
export function cancelBookingFromGcal(bookingId) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b || b.status === 'cancelled') return { ok: false };
    const coach = getCoachStmt.get(b.coach_id);
    cancelBookingStmt.run(nowLocal(), null, 'gcal_event_deleted', bookingId);
    const { creditKept } = settleCancelledBooking(b);
    db.prepare('UPDATE bookings SET gcal_event_id = NULL WHERE id = ?').run(bookingId);
    const memberRow = getUserNameStmt.get(b.member_id);
    return { ok: true, coachName: coach?.display_name || '', memberName: memberRow?.name || '',
             startAt: b.start_at, refunded: creditKept,
             companionName: b.member2_id ? (getUserNameStmt.get(b.member2_id)?.name || '') : null };
  });
}

export function cancelBookingAnon({ bookingId, phone, name }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
    const user = getUserByPhoneAndName({ phone, name });
    const isPrimary = !!user && user.id === b.member_id;
    const isCompanion = !!user && b.member2_id != null && user.id === b.member2_id;
    if (!isPrimary && !isCompanion) throw new ApiError(403, 'forbidden');
    cancelBookingStmt.run(nowLocal(), user.id, null, bookingId);
    settleCancelledBooking(b);
    const coach = getCoachStmt.get(b.coach_id);
    if (coach) {
      const startFmt = fmtDateForLine(b.start_at);
      notify({ userId: coach.user_id, sessionId: null, type: 'booking_cancelled_by_member',
        vars: { member_name: user.name, start_at: startFmt } });
      // 一對二：另一位客人要知道共用的這堂課被取消了
      const otherId = isPrimary ? b.member2_id : b.member_id;
      if (otherId) notify({ userId: otherId, sessionId: null, type: 'booking_cancelled_by_companion',
        vars: { other_name: user.name, coach_display_name: coach.display_name, start_at: startFmt } });
    }
    return { ok: true };
  });
}

/** admin 於後台取消教練課預約（待核對匯款卡片的「取消預約」）。
 *  與顧客/教練取消同語意：時段釋出，方案與折扣碼依 settleCancelledBooking 分流；通知會員＋該教練。 */
export function cancelBookingAdmin({ bookingId, actorId, reason = null }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
    cancelBookingStmt.run(nowLocal(), actorId, reason, bookingId);
    settleCancelledBooking(b);
    const coach = getCoachStmt.get(b.coach_id);
    const memberRow = getUserNameStmt.get(b.member_id);
    if (coach && memberRow) {
      const startFmt = fmtDateForLine(b.start_at);
      notifyCustomers(b, 'booking_cancelled_by_shop',
        { coach_display_name: coach.display_name, start_at: startFmt,
          reason_suffix: reason ? `（原因：${reason}）` : '' });
      // 不通知取消操作者本人（admin 可能同時就是該教練）
      if (coach.user_id !== actorId) {
        notify({ userId: coach.user_id, sessionId: null, type: 'booking_cancelled_by_shop_coach',
          vars: { member_name: partyLabel(b), start_at: startFmt } });
      }
    }
    return { ok: true };
  });
}

// 線上單堂方案的退款限制（預約沒掛方案或是教練開立的方案則不受限）：回錯誤碼或 null。
//   方案已作廢 → package_closed；這筆已取消而方案上另有未取消的預約（保留的那堂已改約）→ credit_in_use
function onlineSingleRefundBlock(b) {
  if (!b.package_id) return null;
  const p = pkgGetPackage(b.package_id);
  if (!p || p.source !== 'online') return null;
  if (p.archived_at) return 'package_closed';
  if (b.status === 'cancelled' && db.prepare(
    "SELECT 1 FROM bookings WHERE package_id = ? AND status = 'confirmed' AND id != ?"
  ).get(b.package_id, b.id)) return 'credit_in_use';
  return null;
}

/** admin 取消「已收款」的教練課預約並退款（已核對匯款卡片長按）。
 *  金流由店家線下退回，系統記錄 refunded_at/by；已取消但已收款者也可單純補退款紀錄。 */
export function refundBookingAdmin({ bookingId, actorId }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (!b.paid_at) throw new ApiError(409, 'not_paid');
    if (b.refunded_at) throw new ApiError(409, 'already_refunded');
    const blocked = onlineSingleRefundBlock(b);
    if (blocked) throw new ApiError(409, blocked);
    const wasConfirmed = b.status === 'confirmed';
    if (wasConfirmed) {
      cancelBookingStmt.run(nowLocal(), actorId, '取消並退款', bookingId);
      settleCancelledBooking(b);
    }
    db.prepare('UPDATE bookings SET refunded_at=?, refunded_by=? WHERE id=?').run(nowLocal(), actorId, bookingId);
    if (b.package_id) closeOnlineSinglePackage(b.package_id); // 退款後線上單堂方案作廢（其他方案無動作）
    const coach = getCoachStmt.get(b.coach_id);
    if (coach) {
      const amount = b.original_amount != null ? b.original_amount - (b.discount_amount || 0) : null;
      notify({ userId: b.member_id, sessionId: null, type: 'booking_refunded',
        vars: { coach_display_name: coach.display_name, start_at: fmtDateForLine(b.start_at),
                amount_text: amount != null ? `（NT$${amount}）` : '' } });
    }
    return { ok: true, cancelled: wasConfirmed };
  });
}

export function listMemberBookings(memberId) {
  return listMemberStmt.all(memberId);
}

export function listCoachBookings(coachId) {
  return listCoachStmt.all(coachId);
}

/** 後台「待核對匯款」：未核對的教練課預約（含應收金額）。
 *  循環預約（recurring_group_id 非空）同一次送出的集中成一個 group 項目（一張卡）。 */
export function listPendingPaymentBookings() {
  const rows = listPendingPaymentStmt.all().map((b) => ({
    ...b,
    final_amount: b.original_amount != null ? b.original_amount - (b.discount_amount || 0) : null,
  }));
  const out = [];
  const groups = new Map(); // group_id → group 項目（保持首見位置 = created_at 新→舊）
  for (const b of rows) {
    if (!b.recurring_group_id) { out.push(b); continue; }
    let g = groups.get(b.recurring_group_id);
    if (!g) {
      g = {
        group: true, group_id: b.recurring_group_id, created_at: b.created_at,
        member_name: b.member_name, member_phone: b.member_phone,
        coach_display_name: b.coach_display_name, session_type: b.session_type,
        sessions: [], total_amount: 0, discount_code: b.discount_code,
        companion_name: b.companion_name,
      };
      groups.set(b.recurring_group_id, g);
      out.push(g);
    }
    g.sessions.push({ id: b.id, start_at: b.start_at, final_amount: b.final_amount });
    if (b.final_amount != null) g.total_amount += b.final_amount;
  }
  for (const g of groups.values()) g.sessions.sort((a, b2) => (a.start_at < b2.start_at ? -1 : 1));
  return out;
}

/** admin 核對教練課款項：寫 paid_at/paid_by，通知會員（LINE＋email）。 */
export function confirmBookingPayment({ bookingId, actorId }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'booking_cancelled');
    if (b.paid_at) throw new ApiError(409, 'already_paid');
    db.prepare('UPDATE bookings SET paid_at=?, paid_by=? WHERE id=?').run(nowLocal(), actorId, bookingId);
    const coach = getCoachStmt.get(b.coach_id);
    if (coach) {
      notify({ userId: b.member_id, sessionId: null, type: 'booking_payment_received',
        vars: { coach_display_name: coach.display_name, start_at: fmtDateForLine(b.start_at) } });
    }
    sendPaymentConfirmedEmail(bookingId); // async fire-and-forget（無 email 自動略過）
    return { ok: true };
  });
}

/** 後台「已核對匯款」：教練課＋團課訂單合併，paid_at 新→舊，最多 50 筆。 */
export function listConfirmedPayments() {
  const bookingRows = db.prepare(`
    SELECT 'booking' AS type, b.id, b.recurring_group_id, u.name AS customer_name, u.phone AS customer_phone,
           u2.name AS companion_name,
           CASE WHEN b.original_amount IS NULL THEN NULL
                ELSE b.original_amount - COALESCE(b.discount_amount, 0) END AS amount,
           b.start_at AS detail, b.session_type, b.paid_at, b.refunded_at, pu.name AS paid_by_name
    FROM bookings b
    JOIN users u ON u.id = b.member_id
    LEFT JOIN users u2 ON u2.id = b.member2_id
    LEFT JOIN users pu ON pu.id = b.paid_by
    WHERE b.paid_at IS NOT NULL
    ORDER BY b.paid_at DESC LIMIT 200
  `).all();
  // 循環預約同 group 合併一列（金額加總、退款狀態彙整；部分退款另標示）
  const bookings = [];
  const bGroups = new Map();
  for (const r of bookingRows) {
    if (!r.recurring_group_id) { bookings.push(r); continue; }
    let g = bGroups.get(r.recurring_group_id);
    if (!g) {
      g = { type: 'booking_group', id: r.recurring_group_id, customer_name: r.customer_name,
            customer_phone: r.customer_phone, amount: 0, session_type: r.session_type,
            count: 0, refunded_count: 0, first_at: r.detail, detail: '',
            paid_at: r.paid_at, paid_by_name: r.paid_by_name, refunded_at: null,
            companion_name: r.companion_name };
      bGroups.set(r.recurring_group_id, g);
      bookings.push(g);
    }
    g.count += 1;
    if (r.amount != null) g.amount += r.amount;
    if (r.refunded_at) g.refunded_count += 1;
    if (r.detail < g.first_at) g.first_at = r.detail;
    if (r.paid_at > g.paid_at) g.paid_at = r.paid_at;
  }
  for (const g of bGroups.values()) {
    g.detail = `${g.count} 堂（首堂 ${g.first_at.slice(5, 16).replace('T', ' ').replace('-', '/')}）`;
    if (g.refunded_count === g.count) g.refunded_at = g.paid_at; // 全退款 → 標已退款
    g.partial_refund = g.refunded_count > 0 && g.refunded_count < g.count;
  }
  // 團課改以 paid_at 為準（退款後 status 變 cancelled，但對帳清單仍要保留紀錄）
  const orders = db.prepare(`
    SELECT 'group_order' AS type, o.id, o.customer_name, o.customer_phone,
           o.total_amount AS amount,
           (SELECT COUNT(*) FROM registrations r WHERE r.order_id = o.id AND r.amount_due IS NOT NULL) || ' 場次' AS detail,
           NULL AS session_type, o.paid_at, o.refunded_at, pu.name AS paid_by_name,
           (SELECT COALESCE(SUM(gr.amount), 0) FROM group_order_refunds gr WHERE gr.order_id = o.id) AS refund_sum
    FROM group_orders o
    LEFT JOIN users pu ON pu.id = o.paid_by
    WHERE o.paid_at IS NOT NULL
    ORDER BY o.paid_at DESC LIMIT 50
  `).all().map((o) => ({ ...o, partial_refund: !o.refunded_at && o.refund_sum > 0 }));
  return [...bookings, ...orders]
    .sort((a, b) => (a.paid_at < b.paid_at ? 1 : a.paid_at > b.paid_at ? -1 : 0))
    .slice(0, 50);
}

/**
 * Returns the most recent non-cancelled 1-on-1 coach for a member.
 *
 * Used by `GET /api/my/recent-coach` to surface a "你最近的教練" pinned card.
 * "Most recent" = the booking with the latest start_at;
 * future-dated bookings count, cancelled ones don't. Coaches who have been
 * deactivated (`is_active = 0`) are filtered out so the card never points
 * to someone you can't actually book.
 *
 * @param {number} userId
 * @returns {{
 *   coach: { id: number, display_name: string, specialty: string|null,
 *            bio: string|null, avatar_path: string|null } | null,
 *   last_session_date: string | null,
 *   days_ago: number | null,
 * }}
 */
export function getMostRecentCoachForUser(userId) {
  const row = getMostRecentBookingWithCoachStmt.get(userId);
  if (!row) return { coach: null, last_session_date: null, days_ago: null };

  // start_at is stored as 'YYYY-MM-DDTHH:MM:SS' (ISO string format). Extract
  // the date part and compare in local-midnight days to avoid timezone drift
  // between server clock and the stored timestamp.
  const dateStr = row.start_at.split('T')[0]; // 'YYYY-MM-DD'
  const sessionMidnight = new Date(`${dateStr}T00:00:00`);
  const today = new Date();
  const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const daysAgo = Math.floor((todayMidnight - sessionMidnight) / 86400000);

  return {
    coach: {
      id: row.coach_id,
      display_name: row.coach_display_name,
      specialty: row.coach_specialty,
      bio: row.coach_bio,
      avatar_path: row.coach_avatar_path,
    },
    last_session_date: dateStr,
    days_ago: daysAgo, // negative = future-dated booking
  };
}

function addMinutes(localTs, minutes) {
  const d = new Date(localTs);
  d.setMinutes(d.getMinutes() + minutes);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

// ── 2026-06-24 進階循環（Google 行事曆式；PR2 登錄用，獨立於舊 recurringOccurrences）──
const REC_FREQS = ['daily', 'weekly', 'monthly', 'yearly'];
const REC_MAX_OCCURRENCES = 366; // 上限保護（含 no_date）

/** 展開循環為 occurrence 清單（chronological）。
 *  rule: { frequency, interval=1, byWeekday=[0..6]|null（0=日，僅 weekly）, end:{type:'count',count}|{type:'date',date} }
 *  monthly/yearly 遇無此日 → { startAt, reason:'no_date' }（不順延）。count 計入 no_date。 */
export function expandRecurrence({ startAt, frequency, interval = 1, byWeekday = null, end }) {
  if (typeof startAt !== 'string' || !START_AT_RE.test(startAt)) throw new ApiError(400, 'invalid_start_at');
  if (!REC_FREQS.includes(frequency)) throw new ApiError(400, 'invalid_frequency');
  const iv = Number(interval);
  if (!Number.isInteger(iv) || iv < 1 || iv > 52) throw new ApiError(400, 'invalid_interval');
  if (!end || (end.type !== 'count' && end.type !== 'date')) throw new ApiError(400, 'invalid_end');
  let maxCount = REC_MAX_OCCURRENCES, endDate = null;
  if (end.type === 'count') {
    maxCount = Number(end.count);
    if (!Number.isInteger(maxCount) || maxCount < 1 || maxCount > REC_MAX_OCCURRENCES) throw new ApiError(400, 'invalid_count');
  } else {
    endDate = end.date;
    if (typeof endDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) throw new ApiError(400, 'invalid_end_date');
  }
  const [datePart, timePart] = startAt.split('T'); // timePart='HH:MM:00'
  const [y0, m0, d0] = datePart.split('-').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  const within = (label) => (endDate ? label.slice(0, 10) <= endDate : true);
  const out = [];
  const push = (label, reason) => { out.push(reason ? { startAt: label, reason } : { startAt: label }); };

  if (frequency === 'daily' || (frequency === 'weekly' && !byWeekday)) {
    const stepDays = frequency === 'daily' ? iv : iv * 7;
    for (let k = 0; out.length < maxCount; k++) {
      const d = new Date(`${datePart}T00:00:00`);
      d.setDate(d.getDate() + stepDays * k);
      const label = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${timePart}`;
      if (!within(label)) break;
      push(label);
      if (k > REC_MAX_OCCURRENCES) break;
    }
  } else if (frequency === 'weekly') {
    // byWeekday：以「起始日當週的週一」為 anchor，每 iv 週為一個 block，block 內取選定週幾(>=起始日)。
    // 先把每個週幾轉成 Mon-anchored offset（週一=0 … 週日=6）再依「日期序」排序，
    // 否則週日(0)若先疊代且超過 endDate 會提前 break，漏掉同週較早的日子（如週一）。
    const offsets = [...new Set(byWeekday)].filter(n => Number.isInteger(n) && n >= 0 && n <= 6).map(d => d === 0 ? 6 : d - 1).sort((a, b) => a - b);
    if (!offsets.length) throw new ApiError(400, 'invalid_byweekday');
    const start = new Date(`${datePart}T00:00:00`);
    const dow = start.getDay(); // 0=日
    const toMonday = dow === 0 ? -6 : 1 - dow;
    const anchorMonday = new Date(start.getFullYear(), start.getMonth(), start.getDate() + toMonday);
    for (let b = 0; out.length < maxCount; b++) {
      const blockMonday = new Date(anchorMonday.getFullYear(), anchorMonday.getMonth(), anchorMonday.getDate() + b * iv * 7);
      let pushedBeyondEnd = false;
      for (const offset of offsets) {
        const date = new Date(blockMonday.getFullYear(), blockMonday.getMonth(), blockMonday.getDate() + offset);
        if (date < start) continue; // 第一個 block 內早於起始日的略過
        const label = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${timePart}`;
        if (!within(label)) { pushedBeyondEnd = true; break; }
        push(label);
        if (out.length >= maxCount) break;
      }
      if (pushedBeyondEnd) break;
      if (b > REC_MAX_OCCURRENCES) break;
    }
  } else { // monthly / yearly
    for (let k = 0; out.length < maxCount; k++) {
      let y, m;
      if (frequency === 'monthly') { const t = (m0 - 1) + iv * k; y = y0 + Math.floor(t / 12); m = (t % 12) + 1; }
      else { y = y0 + iv * k; m = m0; }
      const probe = new Date(y, m - 1, d0);
      const label = `${y}-${pad(m)}-${pad(d0)}T${timePart}`;
      if (!within(label)) break;
      if (probe.getMonth() !== m - 1) push(label, 'no_date'); // 該月/年無此日
      else push(label);
      if (k > REC_MAX_OCCURRENCES) break;
    }
  }
  return out.slice(0, maxCount);
}

const getValidPackageForRegister = (packageId, memberId) => {
  const p = pkgGetPackage(packageId);
  if (!p) throw new ApiError(404, 'package_not_found');
  if (p.member_id !== memberId) throw new ApiError(400, 'package_member_mismatch');
  if (!p.is_valid) throw new ApiError(409, 'package_invalid'); // 已作廢/用罄/過期
  if (p.use_first_id) throw new ApiError(409, 'older_package_first', { useFirstId: p.use_first_id }); // 同類型較早買的方案還有堂數 → 先用完
  return p;
};

const hasConfirmedClash = db.prepare(
  "SELECT 1 FROM bookings WHERE coach_id = ? AND start_at = ? AND status = 'confirmed' LIMIT 1"
);

/** 把 recurrence（null=單筆 / 物件=循環）展開成 occurrence 清單（含 reason）。 */
function _registerOccurrences({ startAt, recurrence }) {
  if (!recurrence) return [{ startAt }];
  return expandRecurrence({ startAt, ...recurrence });
}

/** 預覽：逐場標 ok/conflict/no_date/depleted（依方案剩餘額度）。不寫入。 */
export function previewCoachRegister({ coachId, memberId, packageId, startAt, recurrence = null }) {
  const coach = getCoachStmt.get(coachId);
  if (!coach) throw new ApiError(404, 'coach_not_found');
  const p = getValidPackageForRegister(packageId, memberId);
  let budget = p.remaining_sessions;
  const occ = _registerOccurrences({ startAt, recurrence });
  const occurrences = [];
  let willCreate = 0;
  for (const o of occ) {
    if (o.reason === 'no_date') { occurrences.push({ startAt: o.startAt, status: 'no_date' }); continue; }
    if (hasConfirmedClash.get(coachId, o.startAt)) { occurrences.push({ startAt: o.startAt, status: 'conflict' }); continue; }
    if (budget > 0) { budget--; willCreate++; occurrences.push({ startAt: o.startAt, status: 'ok' }); }
    else occurrences.push({ startAt: o.startAt, status: 'depleted' });
  }
  return { occurrences, willCreate, willDeduct: willCreate, remainingAfter: p.remaining_sessions - willCreate };
}

/** 建立登錄預約（單筆/循環，皆走方案）。tx 內：驗方案 → 逐場（衝突跳過、扣堂建立、用罄即停）→ 串 group。 */
export function createCoachRegister({ coachId, memberId, packageId, startAt, recurrence = null, actorId, companionId = null }) {
  const coach = getCoachStmt.get(coachId);
  if (!coach) throw new ApiError(404, 'coach_not_found');
  const isRecurring = !!recurrence;
  return tx(() => {
    const p = getValidPackageForRegister(packageId, memberId);
    const sessionType = p.session_type;
    const mate = resolveCompanionById({ companionId, memberId, sessionType });
    const unitPrice = p.amount != null ? Math.round(p.amount / p.total_sessions) : null;
    const occ = _registerOccurrences({ startAt, recurrence });
    const created = [];
    const skipped = [];
    for (const o of occ) {
      if (o.reason === 'no_date') { skipped.push({ startAt: o.startAt, reason: 'no_date' }); continue; }
      if (hasConfirmedClash.get(coachId, o.startAt)) { skipped.push({ startAt: o.startAt, reason: 'conflict' }); continue; }
      if (!pkgDeductOne(packageId)) break; // 用罄即停
      const r = createBookingCore({ coach, memberId, startAt: o.startAt, note: null, sessionType, silent: isRecurring, enforceAvailability: false, member2Id: mate ? mate.id : null });
      db.prepare('UPDATE bookings SET package_id=?, paid_at=?, paid_by=?, original_amount=? WHERE id=?')
        .run(packageId, nowLocal(), actorId, unitPrice, r.id);
      created.push({ id: r.id, startAt: o.startAt });
    }
    if (!created.length) throw new ApiError(409, 'nothing_created', { skipped });
    let groupId = null;
    if (isRecurring) {
      // 多筆才串 group（循環只成 1 筆＝單筆，免群組）
      if (created.length > 1) {
        groupId = created[0].id;
        const ids = created.map(c => c.id); const ph = ids.map(() => '?').join(',');
        db.prepare(`UPDATE bookings SET recurring_group_id = ? WHERE id IN (${ph})`).run(groupId, ...ids);
      }
      // 循環摘要通知（不逐堂轟炸）；created.length>=1 一律發，避免「循環只成 1 筆 → 零通知」。
      const summaryVars = { count: created.length, coach_display_name: coach.display_name,
        member_name: partyLabel({ member_id: memberId, member2_id: mate ? mate.id : null }), freq_text: '登錄', first_at: fmtDateForLine(created[0].startAt) };
      notifyCustomers({ member_id: memberId, member2_id: mate ? mate.id : null }, 'booking_recurring_created', summaryVars);
      if (coach.user_id !== actorId) notify({ userId: coach.user_id, sessionId: null, type: 'booking_recurring_created_coach', vars: summaryVars });
    }
    return { created, skipped, groupId, deducted: created.length, remainingAfter: pkgGetPackage(packageId).remaining_sessions };
  });
}

const clashOtherBooking = db.prepare(
  "SELECT 1 FROM bookings WHERE coach_id = ? AND start_at = ? AND status = 'confirmed' AND id <> ? LIMIT 1"
);

/** 改時段（同教練）：移動 start/end，不動 member/package/付款。權限：非管理者限本人教練。 */
export function rescheduleBooking({ bookingId, newStartAt, actorUserId, isAdmin = false }) {
  if (typeof newStartAt !== 'string' || !START_AT_RE.test(newStartAt)) throw new ApiError(400, 'invalid_start_at');
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
    const oldStartAt = b.start_at; // 原時段（教練版通知用；勿在 UPDATE 後重讀）
    const coach = getCoachStmt.get(b.coach_id);
    if (!isAdmin && (!coach || coach.user_id !== actorUserId)) throw new ApiError(403, 'forbidden');
    const newEndAt = addMinutes(newStartAt, 60);
    if (clashOtherBooking.get(b.coach_id, newStartAt, bookingId)) throw new ApiError(409, 'slot_taken');
    try {
      db.prepare('UPDATE bookings SET start_at = ?, end_at = ? WHERE id = ?').run(newStartAt, newEndAt, bookingId);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw new ApiError(409, 'slot_taken');
      throw e;
    }
    if (coach) notifyCustomers(b, 'booking_rescheduled',
      { coach_display_name: coach.display_name, start_at: fmtDateForLine(newStartAt) });
    if (coach && coach.user_id !== actorUserId) {  // 教練版：排除操作者本人（gcal 拖拉 actorUserId=null → 恆發）
      const memberName = partyLabel(b);
      notify({ userId: coach.user_id, sessionId: null, type: 'booking_rescheduled_coach',
        vars: { member_name: memberName, old_start_at: fmtDateForLine(oldStartAt), start_at: fmtDateForLine(newStartAt) } });
    }
    return { ok: true, bookingId, startAt: newStartAt, endAt: newEndAt };
  });
}

// ── 連續預約一次全部改期 ──
const seriesUpcoming = db.prepare(`
  SELECT * FROM bookings
  WHERE recurring_group_id = ? AND coach_id = ? AND member_id = ? AND status = 'confirmed' AND start_at > ?
  ORDER BY start_at ASC, id ASC
`);
const confirmedAtSlot = db.prepare("SELECT id FROM bookings WHERE coach_id = ? AND start_at = ? AND status = 'confirmed'");
// 清掉 gcal_event_id＝標成「日曆還沒同步」：路由逐筆更新成功會寫回；中途失敗或重啟由 reconcile 補
const moveSeriesRow = db.prepare('UPDATE bookings SET start_at = ?, end_at = ?, gcal_event_id = NULL WHERE id = ?');

const DAY_MS = 86400_000;
const dayNumber = (dateStr) => Date.parse(`${dateStr}T00:00:00Z`) / DAY_MS; // UTC 日序，不受機器時區影響
const dayFromNumber = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** 算出整串（同串、同教練、同主客人、還沒上的）各堂的去處，不寫入。
 *  位移以點開的那堂為準：日期移同樣天數、時間統一成新的。留下的 reason：
 *  conflict＝新時段教練已有預約、past＝新時間已經過了、same＝本來就在新時間。 */
function planSeries({ bookingId, newStartAt, actorUserId, isAdmin, basis = null }) {
  if (typeof newStartAt !== 'string' || !START_AT_RE.test(newStartAt)) throw new ApiError(400, 'invalid_start_at');
  const [newDate, newTime] = newStartAt.split('T');
  const newDay = dayNumber(newDate);
  if (!Number.isFinite(newDay) || dayFromNumber(newDay) !== newDate || !/^([01]\d|2[0-3]):[0-5]\d:/.test(newTime)) throw new ApiError(400, 'invalid_start_at');
  const b = getBookingStmt.get(bookingId);
  if (!b) throw new ApiError(404, 'booking_not_found');
  if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
  const coach = getCoachStmt.get(b.coach_id);
  if (!isAdmin && (!coach || coach.user_id !== actorUserId)) throw new ApiError(403, 'forbidden');
  if (!b.recurring_group_id) throw new ApiError(409, 'not_recurring');

  const now = nowLocal();
  const shift = newDay - dayNumber(b.start_at.slice(0, 10));
  const rows = seriesUpcoming.all(b.recurring_group_id, b.coach_id, b.member_id, now);
  // 清單的依據：點開的那堂＋整串各堂的原時間。看清單後有變動（含同一個確認送兩次）→ 結果會跟清單不同，不能照做
  const currentBasis = [b, ...rows].map((r) => `${r.id}@${r.start_at}`).join(',');
  if (basis != null && basis !== currentBasis) throw new ApiError(409, 'series_changed');
  const items = rows.map((r) => ({ row: r, to: `${dayFromNumber(dayNumber(r.start_at.slice(0, 10)) + shift)}T${newTime}` }));
  const reasons = new Map(); // id → 留下的原因
  for (const { row, to } of items) {
    if (to === row.start_at) reasons.set(row.id, 'same');
    else if (to <= now) reasons.set(row.id, 'past');
  }
  // 同一串會互相讓位，但留下的那堂又會擋到別堂 → 反覆算到不再有新的留下（只增不減，必然停）
  const inSeries = new Set(rows.map((r) => r.id));
  for (let changed = true; changed;) {
    changed = false;
    const claimed = new Set();
    for (const { row, to } of items) {
      if (reasons.has(row.id)) continue;
      const holder = confirmedAtSlot.get(b.coach_id, to)?.id;
      const blocked = holder != null && (!inSeries.has(holder) || reasons.has(holder));
      if (blocked || claimed.has(to)) { reasons.set(row.id, 'conflict'); changed = true; } else claimed.add(to);
    }
  }
  return {
    coach, shift, basis: currentBasis,
    moving: items.filter(({ row }) => !reasons.has(row.id)),
    stays: items.filter(({ row }) => reasons.has(row.id))
      .map(({ row, to }) => ({ id: row.id, from: row.start_at, to, reason: reasons.get(row.id) })),
    memberName: getUserNameStmt.get(b.member_id)?.name || '',
  };
}

/** 整串改期的確認清單：哪些會改、哪些留在原時間。不寫入。 */
export function previewSeriesReschedule({ bookingId, newStartAt, actorUserId, isAdmin = false }) {
  const p = planSeries({ bookingId, newStartAt, actorUserId, isAdmin });
  return { memberName: p.memberName, basis: p.basis, moves: p.moving.map(({ row, to }) => ({ id: row.id, from: row.start_at, to })), stays: p.stays };
}

/** 整串改期：在交易裡重算一次再寫入（看清單後才被訂走的時段會留下）。客人、同行、教練各一則總結。
 *  basis：預覽回的依據；之後整串有變動就擋下（series_changed），請使用者重看清單。 */
export function rescheduleSeries({ bookingId, newStartAt, actorUserId, isAdmin = false, basis = null }) {
  return tx(() => {
    const { coach, shift, moving, stays } = planSeries({ bookingId, newStartAt, actorUserId, isAdmin, basis });
    if (!moving.length) throw new ApiError(409, 'nothing_to_move', { stays });
    // 往後移由晚到早、往前移由早到晚：前面的還沒讓位前不會撞到唯一索引
    for (const { row, to } of (shift > 0 ? [...moving].reverse() : moving)) moveSeriesRow.run(to, addMinutes(to, 60), row.id);
    if (coach) {
      const byCustomer = new Map(); // 主客人＝全部；同行＝有他的那幾堂
      for (const m of moving) {
        for (const uid of [m.row.member_id, m.row.member2_id]) {
          if (uid) byCustomer.set(uid, [...(byCustomer.get(uid) || []), m]);
        }
      }
      for (const [userId, list] of byCustomer) {
        notify({ userId, sessionId: null, type: 'booking_series_rescheduled',
          vars: { coach_display_name: coach.display_name, count: list.length, first_at: fmtDateForLine(list[0].to) } });
      }
      if (coach.user_id !== actorUserId) {
        notify({ userId: coach.user_id, sessionId: null, type: 'booking_series_rescheduled_coach',
          vars: { member_name: partyLabel(moving[0].row), count: moving.length,
            old_first_at: fmtDateForLine(moving[0].row.start_at), first_at: fmtDateForLine(moving[0].to) } });
      }
    }
    return { ok: true, moved: moving.map(({ row }) => row.id), stays };
  });
}

/** 改客人/方案（同教練同時段）：已付款的線上單堂不能改（paid_online_single）→驗新方案(屬新客人、有效)
 *  →釋放舊折扣碼用量→退舊方案(若有；未付款的線上單堂退回後立刻作廢)→舊方案先用檢查→扣新
 *  →更新欄位（轉為方案登錄、已核對、金額＝新方案單價、折扣清空）。任一步失敗整筆回滾。 */
export function reassignBooking({ bookingId, newMemberId, newPackageId, actorUserId, isAdmin = false }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
    const coach = getCoachStmt.get(b.coach_id);
    if (!isAdmin && (!coach || coach.user_id !== actorUserId)) throw new ApiError(403, 'forbidden');
    // 線上單堂方案：已付款的不能改掛（什麼都不改）；未付款的在回補後作廢
    const oldPkg = b.package_id ? pkgGetPackage(b.package_id) : null;
    const fromOnlineSingle = !!oldPkg && oldPkg.source === 'online';
    if (fromOnlineSingle && b.paid_at) throw new ApiError(409, 'paid_online_single');
    const memberId = Number(newMemberId);
    const p = pkgGetPackage(newPackageId);
    if (!p) throw new ApiError(404, 'package_not_found');
    if (p.member_id !== memberId) throw new ApiError(400, 'package_member_mismatch');
    if (!p.is_valid) throw new ApiError(409, 'package_invalid');
    if (b.discount_code) releaseRedemption({ kind: 'booking', refId: bookingId }); // 釋放舊折扣碼用量（轉方案後不再套折扣；比照 cancelBooking）
    if (b.package_id) refundPackageOne(b.package_id);          // 退舊方案（+1；refundOne 封頂、best-effort）
    if (fromOnlineSingle) closeOnlineSinglePackage(b.package_id); // 未付款線上單堂：回補後立刻作廢（要在「舊方案先用」判斷之前）
    // 舊方案先用：退回之後再判斷（原方案退回一堂後可能就是該先用的那筆）；丟錯 → tx rollback 還原退舊
    const useFirstId = pkgGetPackage(newPackageId).use_first_id;
    if (useFirstId) throw new ApiError(409, 'older_package_first', { useFirstId });
    if (!pkgDeductOne(newPackageId)) throw new ApiError(409, 'package_depleted'); // 防禦（單執行緒下用罄方案 is_valid=false 已先擋為 package_invalid）；失敗 → tx rollback 還原退舊
    const unitPrice = p.amount != null ? Math.round(p.amount / p.total_sessions) : null;
    // 新方案 1對1 或新主客人＝原同行 → 同行位清空；否則保留原同行
    const keepMate = p.session_type === '1on2' && b.member2_id != null && b.member2_id !== memberId ? b.member2_id : null;
    db.prepare(`UPDATE bookings SET member_id = ?, package_id = ?, session_type = ?, original_amount = ?,
                discount_code = NULL, discount_amount = NULL, member2_id = ?, paid_at = ?, paid_by = ? WHERE id = ?`)
      .run(memberId, newPackageId, p.session_type, unitPrice, keepMate, nowLocal(), actorUserId, bookingId);
    if (coach) notify({ userId: memberId, sessionId: null, type: 'booking_confirmed',
      vars: { coach_display_name: coach.display_name, start_at: fmtDateForLine(b.start_at) } });
    return { ok: true, bookingId };
  });
}

/** 設定／清除一對二的同行客人（教練本人或管理者）。換人：舊同行收店家取消通知、新同行收預約成功。 */
export function setBookingCompanion({ bookingId, companionId, actorUserId, isAdmin = false }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    if (b.status === 'cancelled') throw new ApiError(409, 'already_cancelled');
    const coach = getCoachStmt.get(b.coach_id);
    if (!isAdmin && (!coach || coach.user_id !== actorUserId)) throw new ApiError(403, 'forbidden');
    if (b.session_type !== '1on2') throw new ApiError(400, 'companion_not_allowed');
    const next = resolveCompanionById({ companionId, memberId: b.member_id, sessionType: b.session_type });
    const nextId = next ? next.id : null;
    if ((b.member2_id ?? null) === nextId) return { ok: true, bookingId, companionId: nextId, companionName: next ? next.name : null };
    db.prepare('UPDATE bookings SET member2_id = ? WHERE id = ?').run(nextId, bookingId);
    if (coach) {
      const startFmt = fmtDateForLine(b.start_at);
      if (b.member2_id) notify({ userId: b.member2_id, sessionId: null, type: 'booking_cancelled_by_shop',
        vars: { coach_display_name: coach.display_name, start_at: startFmt, reason_suffix: '（同行名單變更）' } });
      if (nextId) notify({ userId: nextId, sessionId: null, type: 'booking_confirmed',
        vars: { coach_display_name: coach.display_name, start_at: startFmt } });
    }
    return { ok: true, bookingId, companionId: nextId, companionName: next ? next.name : null };
  });
}

// ─────────────────────────────────────────────────────────────────────
// 循環預約「整批」操作（待核對/已核對卡片以 recurring_group_id 集中一張卡）
// ─────────────────────────────────────────────────────────────────────

/** 整批核對收款：group 內所有未收款預約 → 已核對；會員 LINE 摘要一則。 */
export function confirmBookingPaymentGroup({ groupId, actorId }) {
  return tx(() => {
    const rows = db.prepare(
      "SELECT * FROM bookings WHERE recurring_group_id=? AND status='confirmed' AND paid_at IS NULL ORDER BY start_at ASC"
    ).all(groupId);
    if (!rows.length) throw new ApiError(409, 'already_paid');
    const ph = rows.map(() => '?').join(',');
    db.prepare(`UPDATE bookings SET paid_at=?, paid_by=? WHERE id IN (${ph})`).run(nowLocal(), actorId, ...rows.map(r => r.id));
    const coach = getCoachStmt.get(rows[0].coach_id);
    if (coach) {
      notify({ userId: rows[0].member_id, sessionId: null, type: 'booking_payment_received',
        vars: { coach_display_name: coach.display_name, start_at: `${fmtDateForLine(rows[0].start_at)} 起共 ${rows.length} 堂` } });
    }
    return { ok: true, confirmed: rows.length };
  });
}

// 取消「全部預約」：取消該筆所屬循環群組、同教練、同主客人的所有 confirmed 預約（含過去）。
// 用「改客人/方案」轉給別人的那堂仍在同一群組，但屬於別的客人 → 留著（範圍同「連續預約改期」）。
// 每筆依 settleCancelledBooking 分流（教練開立的回補 1 堂；線上單堂未付款作廢、已付款各留 1 堂）；
// 整批彙整一則通知。授權：非管理者只能取消自己名下（比照 reschedule/reassign）。
// 無 recurring_group_id → 退化成只取消這一筆。回 { ok, cancelled:[ids] } 供 route 逐筆刪日曆。
export function cancelCoachGroup({ bookingId, actorUserId, isAdmin = false, reason = null }) {
  return tx(() => {
    const b = getBookingStmt.get(bookingId);
    if (!b) throw new ApiError(404, 'booking_not_found');
    const coach = getCoachStmt.get(b.coach_id);
    if (!isAdmin && (!coach || coach.user_id !== actorUserId)) throw new ApiError(403, 'forbidden');
    const rows = b.recurring_group_id
      ? db.prepare("SELECT * FROM bookings WHERE recurring_group_id=? AND coach_id=? AND member_id=? AND status='confirmed' ORDER BY start_at ASC").all(b.recurring_group_id, b.coach_id, b.member_id)
      : (b.status === 'confirmed' ? [b] : []);
    if (!rows.length) throw new ApiError(409, 'already_cancelled');
    const now = nowLocal();
    for (const r of rows) {
      cancelBookingStmt.run(now, actorUserId, reason, r.id);
      settleCancelledBooking(r);
    }
    const memberRow = getUserNameStmt.get(rows[0].member_id);
    if (coach && memberRow) {
      const startFmt = `${fmtDateForLine(rows[0].start_at)} 起共 ${rows.length} 堂`;
      notifyCustomers(rows[0], 'booking_cancelled_by_shop',
        { coach_display_name: coach.display_name, start_at: startFmt, reason_suffix: '' });
      if (coach.user_id !== actorUserId) {
        notify({ userId: coach.user_id, sessionId: null, type: 'booking_cancelled_by_shop_coach',
          vars: { member_name: partyLabel(rows[0]), start_at: startFmt } });
      }
    }
    return { ok: true, cancelled: rows.map((r) => r.id) };
  });
}

/** 整批取消（待核對卡片）：只取消「未收款」的預約（線上單堂各自作廢）；已收款的留在已核對卡走退款。 */
export function cancelBookingAdminGroup({ groupId, actorId, reason = null }) {
  return tx(() => {
    const rows = db.prepare(
      "SELECT * FROM bookings WHERE recurring_group_id=? AND status='confirmed' AND paid_at IS NULL ORDER BY start_at ASC"
    ).all(groupId);
    if (!rows.length) throw new ApiError(409, 'no_pending_bookings');
    for (const b of rows) {
      cancelBookingStmt.run(nowLocal(), actorId, reason, b.id);
      settleCancelledBooking(b);
    }
    const coach = getCoachStmt.get(rows[0].coach_id);
    const memberRow = getUserNameStmt.get(rows[0].member_id);
    if (coach && memberRow) {
      const startFmt = `${fmtDateForLine(rows[0].start_at)} 起共 ${rows.length} 堂`;
      notifyCustomers(rows[0], 'booking_cancelled_by_shop',
        { coach_display_name: coach.display_name, start_at: startFmt,
          reason_suffix: reason ? `（原因：${reason}）` : '' });
      if (coach.user_id !== actorId) {
        notify({ userId: coach.user_id, sessionId: null, type: 'booking_cancelled_by_shop_coach',
          vars: { member_name: partyLabel(rows[0]), start_at: startFmt } });
      }
    }
    return { ok: true, cancelled: rows.map(r => r.id) };
  });
}

/** 整批取消並退款（已核對卡片長按）：group 內已收款未退款者退款（必要時取消）；
 *  已改約／已作廢的線上單堂跳過、列在 skipped，一筆都退不了 → already_refunded。 */
export function refundBookingGroupAdmin({ groupId, actorId }) {
  return tx(() => {
    const rows = db.prepare(
      "SELECT * FROM bookings WHERE recurring_group_id=? AND paid_at IS NOT NULL AND refunded_at IS NULL ORDER BY start_at ASC"
    ).all(groupId);
    if (!rows.length) throw new ApiError(409, 'already_refunded');
    const now = nowLocal();
    const cancelled = [];
    const skipped = [];
    const refundedRows = [];
    let total = 0;
    for (const b of rows) {
      if (onlineSingleRefundBlock(b)) { skipped.push(b.id); continue; } // 已改約／已作廢的線上單堂不退
      if (b.status === 'confirmed') {
        cancelBookingStmt.run(now, actorId, '取消並退款', b.id);
        settleCancelledBooking(b);
        cancelled.push(b.id);
      }
      db.prepare('UPDATE bookings SET refunded_at=?, refunded_by=? WHERE id=?').run(now, actorId, b.id);
      if (b.package_id) closeOnlineSinglePackage(b.package_id);
      refundedRows.push(b);
      if (b.original_amount != null) total += b.original_amount - (b.discount_amount || 0);
    }
    if (!refundedRows.length) throw new ApiError(409, 'already_refunded');
    const coach = getCoachStmt.get(refundedRows[0].coach_id);
    if (coach) {
      notify({ userId: refundedRows[0].member_id, sessionId: null, type: 'booking_refunded',
        vars: { coach_display_name: coach.display_name,
                start_at: `${fmtDateForLine(refundedRows[0].start_at)} 起共 ${refundedRows.length} 堂`,
                amount_text: total > 0 ? `（NT$${total}）` : '' } });
    }
    return { ok: true, refunded: refundedRows.length, cancelled, skipped };
  });
}
