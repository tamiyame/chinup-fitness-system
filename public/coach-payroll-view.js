// 教練後台「薪資預估」頁籤的畫面文字（純函式，不碰 DOM、不連網）：把 API 回傳的 JSON 轉成畫面上的字串與數字。
// 「段落」＝ { t, b?, up? } 的陣列；b＝粗體數字、up＝升階強調。

export const DETAIL_PAGE = 20;
export const FOOT_NOTE = '薪資週期為上月 6 號至當月 5 號。團課和駐場不算進一對一的堂數門檻。';

const DOW = '日一二三四五六';
const num = (n) => Number(n || 0).toLocaleString('zh-TW');
const hoursText = (h) => String(Math.round(Number(h || 0) * 100) / 100);
const seg = (t, flags) => (flags ? { t, ...flags } : { t });
const B = { b: true };

export const nt = (n) => `NT$${num(n)}`;
export const plain = (segs) => segs.map((s) => s.t).join('');

export function shiftPeriod(period, delta) {
  const [y, m] = period.split('-').map(Number);
  const idx = y * 12 + (m - 1) + delta;
  return `${Math.floor(idx / 12)}-${String(idx % 12 + 1).padStart(2, '0')}`;
}

export function periodLabel(data) {
  const [y, m] = data.period.split('-');
  return {
    name: `${y} 年 ${Number(m)} 月期`,
    range: `${data.range.start.replaceAll('-', '/')} – ${data.range.end.replaceAll('-', '/')}`,
    isCurrent: data.period === data.currentPeriod,
  };
}

export function heroView(data) {
  const label = data.ended ? '應發合計' : data.period === data.currentPeriod ? '本期預估應發' : '預估應發';
  return {
    label,
    amount: num(data.coach.total),
    note: data.ended ? '' : '已上完和已排定的都算在內；取消或改期，金額會跟著變動。',
  };
}

const width = (n, d) => (d > 0 ? Math.min(100, Math.round((n / d) * 10000) / 100) : 0);

export function tierView(data) {
  const t = data.tier;
  if (!t || !t.applies) return null;
  const { threshold, pctLow } = data.settings;
  const sessions = data.coach.oneOnOne.sessions;
  const prefix = data.period === data.currentPeriod ? '本期' : '這一期';
  const done = { kind: 'done', label: '已上', value: t.done };
  const booked = { kind: 'booked', label: '已排', value: t.booked };
  let text; let legend; let goal = ''; let denom;
  if (t.reached) {
    denom = sessions;
    legend = [done, booked];
    text = [seg(`${prefix}一對一共 ${sessions} 堂，超過 ${threshold} 堂，全部適用 `), seg(`${t.nextPct}%`, B), seg('。')];
  } else if (data.ended) {
    denom = t.target;
    legend = t.booked > 0 ? [done, booked] : [done];
    text = [seg(`這一期一對一共 ${sessions} 堂，適用 `), seg(`${pctLow}%`, B), seg(`（滿 ${t.target} 堂才是 ${t.nextPct}%）。`)];
  } else {
    denom = t.target;
    legend = [done, booked, { kind: 'left', label: '還差', value: t.remaining }];
    goal = `滿 ${t.target} 堂升 ${t.nextPct}%`;
    text = [seg('再 '), seg(`${t.remaining} 堂`, { b: true, up: true }), seg(`，${prefix}一對一全部改用 `), seg(`${t.nextPct}%`, B), seg('。')];
    if (t.gain > 0) text.push(seg('照目前的實收算，會多 '), seg(nt(t.gain), B), seg('。'));
  }
  return { doneWidth: width(t.done, denom), bookedWidth: width(t.booked, denom), legend, goal, text };
}

export function rowsView(data) {
  const { oneOnOne: o, group: g, shift: s } = data.coach;
  const shiftMeta = s.rate == null
    ? [seg(hoursText(s.hours), B), seg(' 小時')]
    : [seg(hoursText(s.hours), B), seg(' 小時・時薪 '), seg(nt(s.rate), B)];
  return [
    {
      key: 'oneOnOne', name: '一對一',
      meta: [seg(String(o.sessions), B), seg(' 堂・實收 '), seg(nt(o.revenue), B), seg('・適用 '), seg(`${o.pct}%`, B)],
      amount: nt(o.salary), warn: o.unpriced > 0 ? `${o.unpriced} 堂無單價` : null, count: o.details.length,
    },
    {
      key: 'group', name: '團課',
      meta: [seg(String(g.details.length), B), seg(' 場 '), seg(String(g.headcount), B), seg(' 人次・實收 '), seg(nt(g.revenue), B), seg('・固定 '), seg(`${g.pct}%`, B)],
      amount: nt(g.salary), warn: null, count: g.details.length,
    },
    {
      key: 'shift', name: '駐場', meta: shiftMeta,
      amount: nt(s.salary), warn: s.rate == null && s.hours > 0 ? '時薪未設定' : null, count: s.details.length,
    },
  ];
}

const mmdd = (iso) => iso.slice(5, 10).replace('-', '/');
const dowOf = (ymd) => {
  const [y, m, d] = ymd.slice(0, 10).split('-').map(Number);
  return DOW[new Date(y, m - 1, d).getDay()];
};

export function detailItems(data, key) {
  const c = data.coach;
  if (key === 'oneOnOne') {
    return c.oneOnOne.details.map((d) => ({
      when: mmdd(d.startAt), dow: dowOf(d.startAt), time: d.startAt.slice(11, 16),
      title: d.memberName, tag: d.sessionType === '1on2' ? '1對2' : '1對1',
      sub: d.source === 'package' ? '方案' : '散客',
      status: { label: d.future ? '已排' : '已上', booked: !!d.future },
      amount: d.unpriced ? '無單價' : nt(d.amount),
    }));
  }
  if (key === 'group') {
    return c.group.details.map((d) => ({
      when: mmdd(d.startAt), dow: dowOf(d.startAt), time: d.startAt.slice(11, 16),
      title: d.courseName, tag: '',
      sub: `${d.headcount} 人${d.discount > 0 ? `・含折扣 −${nt(d.discount)}` : ''}`,
      status: null, amount: nt(d.revenue),
    }));
  }
  return c.shift.details.map((d) => ({
    when: mmdd(d.workDate), dow: dowOf(d.workDate), time: `${d.startTime}–${d.endTime}`,
    title: `${hoursText(d.hours)} 小時`, tag: '',
    sub: d.source === 'checkin' ? '掃碼' : '補登', status: null, amount: '',
  }));
}

export function moreLabel(key, total) {
  const unit = key === 'oneOnOne' ? '堂' : key === 'group' ? '場' : '筆';
  return `顯示全部 ${total} ${unit}`;
}
