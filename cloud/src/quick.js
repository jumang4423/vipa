// Only exact, unambiguous read-only requests can bypass the normal Dot turn.
import { clock, day, now, shift } from './util.js';
import { diary } from './diary.js';
import { hasPending } from './messages.js';

const MEALS =
  /^(?:(?:今日の食事(?:記録|履歴)|今日食べたもの|今日何食べた|今日の食事ログ)(?:は|を?(?:教えて|見せて)(?:ください)?)?|today['’]s (?:meals|food log)|what (?:did i|have i) (?:eat|eaten) today)$/;
const CALENDAR =
  /^(?:(今日|明日)の(?:予定|カレンダー)(?:は|を?(?:教えて|見せて)(?:ください)?)?|(today|tomorrow)['’]s (?:schedule|calendar)|(?:what['’]s|what is) on my calendar (today|tomorrow))$/;
const NEXT =
  /^(?:(?:今日の)?次の予定(?:は|は何|は何時|を?教えて(?:ください)?)?|(?:what['’]s my |my )?next (?:appointment|event)(?: today)?)$/;

function fresh(cache, at) {
  const age = at - Date.parse(cache?.updated);
  return (
    age >= 0 &&
    age <= 300_000 &&
    cache.feeds?.length &&
    cache.feeds.every((feed) => feed?.at != null && at >= feed.at && at - feed.at <= 900_000)
  );
}

export function answer(db, text) {
  const query = text
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[?.。!]+$/, '')
    .trim();
  const meals = MEALS.test(query);
  const next = NEXT.test(query);
  if (!meals && !next && !CALENDAR.test(query)) return null;
  if (hasPending(db)) return null;
  const at = now();
  const today = day(at);
  const ja = /[ぁ-んァ-ン一-龠]/.test(query);
  let rows, label;
  if (meals) {
    rows = diary(db, today)
      .entries.filter((e) => e.kind === 'meal')
      .map((e) => [e.ts, e.text]);
    label = ja ? '今日の食事記録' : "Today's meals";
  } else {
    const cache = db.get('calendar');
    if (!fresh(cache, at)) return null;
    const tomorrow = /^(明日|tomorrow)|tomorrow$/.test(query);
    const date = tomorrow ? shift(today, 1) : today;
    if (cache.events.some((e) => e.all_day && e.start.slice(0, 10) <= date && date <= e.end.slice(0, 10)))
      return null;
    rows = cache.events
      .filter((e) => e.start.slice(0, 10) === date)
      .map((e) => [e.start.slice(11, 16), e.summary])
      .sort();
    if (next) {
      rows = rows.filter(([time]) => time > clock(at));
      rows = rows.filter(([time]) => time === rows[0][0]);
    }
    label = tomorrow ? (ja ? '明日' : 'Tomorrow') : ja ? '今日' : 'Today';
  }
  if (
    !rows.length ||
    rows.length > 8 ||
    rows.some(
      ([time, body]) =>
        !time ||
        typeof body !== 'string' ||
        !body.trim() ||
        Array.from(body).length > 100 ||
        /[\r\n]/.test(body),
    )
  )
    return null;
  return [label, ...rows.map(([time, body]) => time + ' ' + body)].join('\n');
}
