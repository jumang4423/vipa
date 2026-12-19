// The Scheduled snapshot is a hint for waking the handset, never a source of jobs.
import { clock, day, digest, dump, now, shift } from './util.js';
import { eventKey, eventText, quiet, schedule } from './calendar.js';

export const DAILY = ['morning', 'meal_check', 'nutrition', 'evening'];
const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
export const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function zoned(value) {
  return (
    typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value))
  );
}

// Also validate snapshots restored from disk before using them as wake hints.
function valid(snapshot) {
  if (
    snapshot?.complete !== true ||
    !zoned(snapshot.observed_at) ||
    !Array.isArray(snapshot.tasks) ||
    snapshot.tasks.length > 64
  )
    return false;
  const ids = new Set();
  for (const task of snapshot.tasks) {
    if (!task || typeof task.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(task.id) || ids.has(task.id))
      return false;
    ids.add(task.id);
    const { time, weekdays, next_run_at } = task;
    if (next_run_at != null) {
      if (time != null || weekdays != null || !zoned(next_run_at)) return false;
    } else {
      if (!TIME.test(time)) return false;
      if (
        weekdays != null &&
        (!Array.isArray(weekdays) ||
          weekdays.length === 0 ||
          new Set(weekdays).size !== weekdays.length ||
          !weekdays.every((n) => Number.isInteger(n) && n >= 1 && n <= 7))
      )
        return false;
    }
  }
  return true;
}

export function snapshot(db, at = null) {
  const value = db.get('dot_schedule');
  if (!valid(value)) return null;
  if (at != null) {
    const age = at - Date.parse(value.observed_at);
    if (age < -MINUTE || age >= 7 * DAY) return null;
  }
  return value;
}

export function save(db, value) {
  if (!valid(value)) throw new Error('Invalid timed schedule');
  const observed = Date.parse(value.observed_at);
  const age = now() - observed;
  if (age < -MINUTE || age > 10 * MINUTE) throw new Error('Read a fresh schedule before syncing');
  const prior = snapshot(db);
  if (prior && Date.parse(prior.observed_at) >= observed) {
    if (dump(prior) === dump(value)) return 'unchanged';
    throw new Error('Stale schedule snapshot');
  }
  db.set('dot_schedule', value);
  return { active: value.tasks.length, observed_at: value.observed_at };
}

export function due(task, date) {
  const weekday = new Date(date + 'T00:00Z').getUTCDay() || 7;
  if (task.weekdays && !task.weekdays.includes(weekday)) return NaN;
  return Date.parse(task.next_run_at ?? date + 'T' + task.time + ':00+09:00');
}

function nextSync(db, at) {
  let target = at + 10 * MINUTE;
  const current = snapshot(db, at);
  const tasks = [...(current?.tasks ?? [])];
  const today = day(at);
  // A newer actual delivery can correct tomorrow's wake time after a direct edit.
  const since = Math.max(at - 2 * DAY, current ? Date.parse(current.observed_at) : 0);
  for (const reason of DAILY) {
    const previous = db.one(
      'select max(ts) as ts from messages where key glob ? and ts>?',
      'daily:????-??-??:' + reason,
      since,
    );
    if (previous?.ts != null && day(previous.ts) < today) tasks.push({ time: clock(previous.ts) });
  }
  const dates = [shift(today, -1), today, shift(today, 1)];
  for (const task of tasks) {
    const runs = task.next_run_at ? [Date.parse(task.next_run_at)] : dates.map((date) => due(task, date));
    for (const run of runs) {
      const wake = run + 3 * MINUTE;
      if (wake > at && wake < target) target = Math.max(wake, at + MINUTE);
    }
  }
  return target;
}

export function bundle(db, revision, messages = []) {
  const at = now();
  const result = { server_ms: at, next_sync_at: nextSync(db, at) };
  const reminders = db.all('select * from alarms where sent=0 order by at,key').map((row) => ({
    id: digest('alarm:' + row.key),
    at: Math.trunc(row.at * 1000),
    text: row.text,
  }));
  const alerts = [...reminders];
  try {
    const calendar = db.get('calendar', { events: [] });
    const today = day(at);
    const days = {};
    for (const date of [today, shift(today, 1)]) days[date] = schedule(db, date, calendar);
    for (const event of calendar.events) {
      const start = Date.parse(event.start);
      if (!Number.isFinite(start)) throw new Error('Invalid calendar time');
      const routine = days[day(start)];
      if (event.all_day || start <= at || !routine) continue;
      const dueAt = start - 30 * MINUTE;
      if (quiet(dueAt, routine) || (dueAt <= at && quiet(at, routine))) continue;
      alerts.push({ id: digest(eventKey(event)), at: dueAt, until: start, text: eventText(event) });
    }
    // Keep history but suppress vibration for a cancelled, moved or expired event.
    const active = new Set(alerts.filter((item) => item.until).map((item) => item.id));
    for (const msg of messages) {
      if (msg.calendar && !active.has(msg.alert_id)) msg.quiet = true;
    }
    const plan = { days, alerts };
    result.revision = digest(dump(plan)).slice(0, 24);
    if (result.revision !== revision) result.plan = plan;
  } catch {
    // A corrupt feed must not wipe the last good plan or hide explicit reminders.
    result.reminders = reminders;
  }
  return result;
}
