// 連續預約一次全部改期 service：平移、範圍、撞期留下、通知、權限。
import assert from 'node:assert/strict';
process.env.LINE_MOCK = '1';
const { db } = await import('../src/db/connection.js');
const { previewSeriesReschedule, rescheduleSeries } = await import('../src/services/bookingService.js');
function expect(label, fn){ try{fn();console.log(`  ✓ ${label}`);}catch(e){console.log(`  ✗ ${label}`);console.error(e);process.exitCode=1;} }
console.log('[series-reschedule test] start');
const clean=()=>db.exec("DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'sr-%'); DELETE FROM bookings WHERE member_id IN (SELECT id FROM users WHERE email LIKE 'sr-%'); DELETE FROM coaches WHERE display_name LIKE 'sr-%'; DELETE FROM users WHERE email LIKE 'sr-%'");
clean();
const user=(name,email,role='user',isAdmin=0)=>Number(db.prepare('INSERT INTO users (name,email,role,is_admin) VALUES (?,?,?,?)').run(name,email,role,isAdmin).lastInsertRowid);
const cu=user('sr教練','sr-c@x.com','coach'), cu2=user('sr教練2','sr-c2@x.com','coach'), admin=user('sr管','sr-a@x.com','coach',1);
const coach=Number(db.prepare("INSERT INTO coaches (user_id,display_name,is_active) VALUES (?, 'sr-甲',1)").run(cu).lastInsertRowid);
const coach2=Number(db.prepare("INSERT INTO coaches (user_id,display_name,is_active) VALUES (?, 'sr-乙',1)").run(cu2).lastInsertRowid);
const m1=user('林小安','sr-m1@x.com'), m2=user('陳小禾','sr-m2@x.com'), m3=user('張小滿','sr-m3@x.com');

// 2090 年的日期：永遠是未來。2090-01-03 是週二。
const at=(d,h)=>`2090-01-${String(d).padStart(2,'0')}T${String(h).padStart(2,'0')}:00:00`;
const plus1=(s)=>`${s.slice(0,11)}${String(Number(s.slice(11,13))+1).padStart(2,'0')}:00:00`;
let G=910000;
const mk=(startAt,{group=G,member=m1,mate=null,coachId=coach,status='confirmed',ev=null}={})=>Number(db.prepare('INSERT INTO bookings (coach_id,member_id,member2_id,start_at,end_at,session_type,status,recurring_group_id,gcal_event_id) VALUES (?,?,?,?,?,?,?,?,?)')
  .run(coachId,member,mate,startAt,plus1(startAt),mate?'1on2':'1on1',status,group,ev).lastInsertRowid);
const row=(id)=>({...db.prepare('SELECT * FROM bookings WHERE id=?').get(id)});
const start=(id)=>row(id).start_at;
const reset=()=>{ db.exec("DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'sr-%'); DELETE FROM bookings WHERE member_id IN (SELECT id FROM users WHERE email LIKE 'sr-%')"); G++; };
const notes=(uid,type)=>db.prepare('SELECT body FROM notifications WHERE user_id=? AND type=? ORDER BY id').all(uid,type).map(r=>r.body);
const go=(id,to,o={})=>rescheduleSeries({ bookingId:id, newStartAt:to, actorUserId:cu, isAdmin:false, ...o });
const pre=(id,to,o={})=>previewSeriesReschedule({ bookingId:id, newStartAt:to, actorUserId:cu, isAdmin:false, ...o });

expect('整串平移：日期移兩天、時間統一，點開中間那堂也是整串改', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,14)), c=mk(at(17,14));
  const r=go(b,at(12,16));
  assert.equal(r.ok,true); assert.deepEqual(r.moved,[a,b,c]); assert.deepEqual(r.stays,[]);
  assert.deepEqual([a,b,c].map(start),[at(5,16),at(12,16),at(19,16)]);
  assert.equal(row(a).end_at,at(5,17));
});
expect('跨月、跨年的日期加減正確', () => {
  reset(); const a=mk('2090-12-26T14:00:00'), b=mk('2091-02-27T14:00:00');
  go(a,'2091-01-02T09:00:00');
  assert.equal(start(a),'2091-01-02T09:00:00'); assert.equal(start(b),'2091-03-06T09:00:00');
});
expect('一週兩天的連續預約：兩天一起移、間隔不變', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(6,14)), c=mk(at(10,14));
  go(a,at(4,14)); assert.deepEqual([a,b,c].map(start),[at(4,14),at(7,14),at(11,14)]);
});
expect('只動：同一串、同教練、同客人、未取消、還沒上的', () => {
  reset(); const past=mk('2020-01-07T14:00:00'), a=mk(at(3,14)), can=mk(at(10,14),{status:'cancelled'});
  const other=mk(at(17,14),{member:m2}), oc=mk(at(24,14),{coachId:coach2}), og=mk(at(25,14),{group:G+500});
  const r=go(a,at(4,15)); assert.deepEqual(r.moved,[a]); assert.deepEqual(r.stays,[]);
  assert.deepEqual([past,can,other,oc,og].map(start),['2020-01-07T14:00:00',at(10,14),at(17,14),at(24,14),at(25,14)]);
});
expect('點開已經上過的那堂 → 用它算位移，自己不動', () => {
  reset(); const past=mk('2020-01-07T14:00:00'), a=mk(at(3,14));
  const r=go(past,'2020-01-08T16:00:00'); assert.deepEqual(r.moved,[a]);
  assert.equal(start(past),'2020-01-07T14:00:00'); assert.equal(start(a),at(4,16));
});
expect('整串往後移一週：互相讓位，不算撞期', () => {
  reset(); const ids=[3,10,17,24].map(d=>mk(at(d,14)));
  const r=go(ids[0],at(10,14)); assert.deepEqual(r.moved,ids);
  assert.deepEqual(ids.map(start),[at(10,14),at(17,14),at(24,14),at(31,14)]);
});
expect('整串往前移一週：互相讓位，不算撞期', () => {
  reset(); const ids=[10,17,24].map(d=>mk(at(d,14)));
  const r=go(ids[2],at(17,14)); assert.deepEqual(r.moved,ids);
  assert.deepEqual(ids.map(start),[at(3,14),at(10,14),at(17,14)]);
});
expect('撞到別人的預約 → 那堂留在原時間並列出原因，其他照改', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,14)), c=mk(at(17,14)); mk(at(12,16),{group:null,member:m2});
  const r=go(a,at(5,16)); assert.deepEqual(r.moved,[a,c]);
  assert.deepEqual(r.stays,[{ id:b, from:at(10,14), to:at(12,16), reason:'conflict' }]);
  assert.deepEqual([a,b,c].map(start),[at(5,16),at(10,14),at(19,16)]);
});
expect('別的教練同時段有預約、或那筆已取消 → 不算撞期', () => {
  reset(); const a=mk(at(3,14)); mk(at(5,16),{group:null,member:m2,coachId:coach2}); mk(at(5,16),{group:null,member:m2,status:'cancelled'});
  assert.deepEqual(go(a,at(5,16)).moved,[a]);
});
expect('後一堂撞期留在原地 → 移到它位置的前一堂也留下', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,14)), c=mk(at(17,14)); mk(at(24,14),{group:null,member:m2});
  const p=pre(a,at(10,14)); assert.deepEqual(p.moves,[]);
  assert.deepEqual(p.stays.map(s=>[s.id,s.reason]),[[a,'conflict'],[b,'conflict'],[c,'conflict']]);
  assert.throws(()=>go(a,at(10,14)),/nothing_to_move/);
  assert.deepEqual([a,b,c].map(start),[at(3,14),at(10,14),at(17,14)]);
});
expect('會變成過去的時間 → 留下（past）', () => {
  reset(); const a=mk('2090-01-03T14:00:00'), b=mk('2190-01-03T14:00:00');
  // 往前移約 80 年：a 變成 2010 年、b 變成 2110 年
  const r=go(a,'2010-01-03T10:00:00'); assert.deepEqual(r.moved,[b]);
  assert.deepEqual(r.stays.map(s=>[s.id,s.reason]),[[a,'past']]); assert.equal(start(a),at(3,14));
});
expect('本來就在新時間 → 留下（same），也不會被別堂蓋掉', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,16)), c=mk(at(10,14));
  const r=go(a,at(3,16)); assert.deepEqual(r.moved,[a]);
  assert.deepEqual(r.stays.map(s=>[s.id,s.reason]),[[c,'conflict'],[b,'same']]);
  assert.equal(start(b),at(10,16)); assert.equal(start(c),at(10,14));
});
expect('同一天兩堂、時間統一後會疊在一起 → 先的改、後的留', () => {
  reset(); const a=mk(at(3,9)), b=mk(at(3,11));
  const r=go(a,at(4,16)); assert.deepEqual(r.moved,[a]); assert.deepEqual(r.stays.map(s=>[s.id,s.reason]),[[b,'conflict']]);
});
expect('預覽：回姓名與每堂去處，不寫入、不通知', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,14));
  const { basis, ...p }=pre(a,at(5,16)); assert.equal(typeof basis,'string');
  assert.deepEqual(p,{ memberName:'林小安', moves:[{id:a,from:at(3,14),to:at(5,16)},{id:b,from:at(10,14),to:at(12,16)}], stays:[] });
  assert.deepEqual([a,b].map(start),[at(3,14),at(10,14)]); assert.deepEqual(notes(m1,'booking_series_rescheduled'),[]);
});
expect('看清單後整串有變動 → 409 series_changed，一堂都不動', () => {
  const mv=(id,to)=>db.prepare('UPDATE bookings SET start_at=?, end_at=? WHERE id=?').run(to,plus1(to),id);
  for (const change of [(a)=>mv(a,at(4,14)), (a,b)=>mv(b,at(11,14)), (a,b)=>db.prepare("UPDATE bookings SET status='cancelled' WHERE id=?").run(b)]) {
    reset(); const a=mk(at(3,14)), b=mk(at(10,14)); const { basis }=pre(a,at(5,16)); change(a,b); const now=[a,b].map(start);
    assert.throws(()=>go(a,at(5,16),{basis}),/series_changed/); assert.deepEqual([a,b].map(start),now);
  }
});
expect('同一個確認送兩次 → 第二次擋下，不會移兩次（點開已上過的、或撞期沒動的那堂也一樣）', () => {
  reset(); const past=mk('2020-01-07T14:00:00'), a=mk(at(3,14)); const p=pre(past,'2020-01-08T16:00:00');
  go(past,'2020-01-08T16:00:00',{basis:p.basis}); assert.throws(()=>go(past,'2020-01-08T16:00:00',{basis:p.basis}),/series_changed/); assert.equal(start(a),at(4,16));
  reset(); const c=mk(at(3,14)), d=mk(at(10,14)); mk(at(5,16),{group:null,member:m2}); const q=pre(c,at(5,16));
  assert.deepEqual(go(c,at(5,16),{basis:q.basis}).moved,[d]); assert.throws(()=>go(c,at(5,16),{basis:q.basis}),/series_changed/); assert.equal(start(d),at(12,16));
});
expect('看清單後新時段才被別人訂走 → 不擋，那堂留下、其他照改', () => {
  reset(); const a=mk(at(3,14)), b=mk(at(10,14)); const { basis }=pre(a,at(5,16)); mk(at(12,16),{group:null,member:m2});
  const r=go(a,at(5,16),{basis}); assert.deepEqual(r.moved,[a]); assert.deepEqual(r.stays.map(x=>[x.id,x.reason]),[[b,'conflict']]);
});
expect('改掉的標成未同步（gcal_event_id 清空），留下的不動', () => {
  reset(); const a=mk(at(3,14),{ev:'ev-a'}), b=mk(at(10,14),{ev:'ev-b'}); mk(at(12,16),{group:null,member:m2});
  go(a,at(5,16)); assert.equal(row(a).gcal_event_id,null); assert.equal(row(b).gcal_event_id,'ev-b');
});
expect('通知：客人一則總結；教練本人操作不通知教練', () => {
  reset(); const a=mk(at(3,14)); mk(at(10,14)); go(a,at(5,16));
  assert.deepEqual(notes(m1,'booking_series_rescheduled'),['🔄 您與 sr-甲 教練的 2 堂課程已改期，第一堂改至 1/5（週四）16:00。可至「我的課表」查看全部場次。']);
  assert.deepEqual(notes(cu,'booking_series_rescheduled_coach'),[]); assert.deepEqual(notes(m1,'booking_rescheduled'),[]);
});
expect('通知：管理者代改 → 教練一則，帶客人、堂數、第一堂新舊時間', () => {
  reset(); const a=mk(at(3,14)); mk(at(10,14)); go(a,at(5,16),{actorUserId:admin,isAdmin:true});
  assert.deepEqual(notes(cu,'booking_series_rescheduled_coach'),['🔄 林小安 的 2 堂一對一預約已改期，第一堂從 1/3（週二）14:00 改至 1/5（週四）16:00。']);
});
expect('通知：同行只收有自己的那幾堂', () => {
  reset(); const a=mk(at(3,14)); mk(at(10,14),{mate:m2}); mk(at(17,14),{mate:m2}); mk(at(24,14),{mate:m3}); go(a,at(4,16));
  assert.ok(notes(m1,'booking_series_rescheduled')[0].includes('4 堂課程已改期，第一堂改至 1/4'));
  assert.equal(notes(m2,'booking_series_rescheduled').length,1);
  assert.ok(notes(m2,'booking_series_rescheduled')[0].includes('2 堂課程已改期，第一堂改至 1/11'));
  assert.ok(notes(m3,'booking_series_rescheduled')[0].includes('1 堂課程已改期，第一堂改至 1/25'));
});
expect('權限與錯誤：預覽和套用都擋', () => {
  reset(); const a=mk(at(3,14)), single=mk(at(4,14),{group:null}), can=mk(at(10,14),{status:'cancelled'});
  for (const f of [pre,go]) {
    assert.throws(()=>f(a,at(5,16),{actorUserId:cu2}),/forbidden/);
    assert.throws(()=>f(single,at(5,16)),/not_recurring/);
    assert.throws(()=>f(can,at(5,16)),/already_cancelled/);
    assert.throws(()=>f(99999999,at(5,16)),/booking_not_found/);
    for (const bad of ['2090-01-05T99:99:00','2090-01-05T24:00:00','T14:00:00','2090-13-40T14:00:00','2090-02-31T14:00:00',undefined]) assert.throws(()=>f(a,bad),/invalid_start_at/);
  }
  assert.equal(start(a),at(3,14));
});

clean();
console.log('[series-reschedule test] done');
