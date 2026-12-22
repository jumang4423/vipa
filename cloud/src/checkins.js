// Dot owns the four timed checks. VIPA applies delivery policy and runs private reviews.
import { day, digest, dump, iso, now, shift } from './util.js';
import { quiet, schedule as routine } from './calendar.js';
import { DAILY, due, snapshot, TIME } from './sync.js';
import { diary } from './diary.js';
import { hasPending } from './messages.js';
import { highlight, report } from './reviews.js';

function sent(db, key) {
  return db.one('SELECT 1 FROM messages WHERE key=?', key) || db.retired(key);
}

const CHECKS = { morning: '07:00', meal_check: '14:00', nutrition: '18:00', evening: '19:00' };
const REVIEWS = { daily: '21:00', weekly: '17:00', monthly: '17:00' };
const MORNING = '昨夜はどのくらい眠れましたか？';
const MOOD = '今日はどんな気分でしたか？';
const MUSIC = '今日、音楽はどんなふうに聞こえましたか？';
const EXTRA = [
  [MUSIC, 'music', ['enjoyment', 'detail', 'immersion']],
  ['今日、ご飯はおいしかったですか？', 'meal', ['taste', 'satisfaction']],
  ['今日は自然に何か作りたくなりましたか？', 'music', ['creative_motivation']],
  ['今日は何もしていない時間をどう感じましたか？', 'mood', ['idle_comfort']],
  ['今日は心が大きく動いたことがありましたか？', 'mood', ['reaction', 'stability']],
  ['今日は気持ちに余裕がありましたか？', 'mood', ['calm', 'urgency']],
];
const LABELS = {
  breakfast: /朝食|朝ご飯|朝ごはん|朝は|breakfast/i,
  lunch: /昼食|昼ご飯|昼ごはん|昼は|lunch/i,
  dinner: /夕食|夕飯|晩ご飯|晩ごはん|dinner/i,
  snack: /間食|おやつ|snack/i,
};
const DUPLICATE = 'duplicate: no new message queued';
const MINUTE = 60_000;
const clip = (text, n = 180) => Array.from(text).slice(0, n).join('');

export { hasPending as pending };

function plan(db) {
  return (
    db.get('reviews') ?? {
      rev: 0,
      jobs: Object.fromEntries(
        Object.entries(REVIEWS).map(([period, time]) => [period, { time, enabled: false }]),
      ),
    }
  );
}

export function schedule(db) {
  return {
    timezone: 'Asia/Tokyo',
    timed_owner: 'Dot Scheduled',
    scheduling_policy: {
      required_owner: 'main_dot',
      instructions: "Create and manage the VIPA inbox and scheduled checks in the owner's main Dot only. Verify ownership there. Never substitute ordinary ChatGPT.",
      ownership_verified_by_server: false,
    },
    timed_snapshot: snapshot(db),
    task_ids: db.get('check_ids', {}),
    local_reviews: plan(db),
    quiet_hours: routine(db, day(), { events: [] }).quiet_hours ?? [],
  };
}

export function configure(db, { period, rev, enabled, time }) {
  const current = plan(db);
  if (rev !== current.rev) throw new Error('Read vipa_schedule again before editing');
  if (time == null && enabled == null) throw new Error('Specify time or enabled');
  if (
    !Object.hasOwn(REVIEWS, period) ||
    (time != null && !TIME.test(time)) ||
    (enabled != null && typeof enabled !== 'boolean')
  )
    throw new Error('Invalid review settings');
  if (time != null) current.jobs[period].time = time;
  if (enabled != null) current.jobs[period].enabled = enabled;
  current.rev++;
  db.set('reviews', current);
  return current;
}

function missing(entries) {
  const slots = new Set(['breakfast', 'lunch', 'dinner']);
  for (const entry of entries) {
    if (entry.kind !== 'meal') continue;
    if (entry.fields?.type) {
      slots.delete(entry.fields.type);
      continue;
    }
    const named = Object.keys(LABELS).filter((slot) => LABELS[slot].test(entry.text));
    if (named.length) {
      for (const slot of named) slots.delete(slot);
    } else if (!entry.ts_source && entry.ts) {
      // Only legacy records or explicitly reported times may infer a slot.
      const hour = Number(entry.ts.slice(0, 2));
      if (hour >= 4 && hour < 11) slots.delete('breakfast');
      if (hour >= 11 && hour < 16) slots.delete('lunch');
      if (hour >= 17) slots.delete('dinner');
    }
  }
  return slots;
}

function compose(db, reason, text, date) {
  const entries = diary(db, date).entries;
  if (reason === 'morning') {
    const lines = text.split(/\r?\n/).filter((line) => !/[?？]|眠れ|睡眠|寝ました/.test(line));
    if (!entries.some((e) => e.kind === 'sleep')) {
      const facts = clip(lines.slice(0, 2).join('\n'), 179 - MORNING.length).trim();
      return (facts + '\n' + MORNING).trim();
    }
    const facts = lines.slice(0, 3).join('\n').trim();
    return facts === 'おはようございます。' ? '' : facts;
  }
  if (reason === 'nutrition') {
    const ate = entries.some((e) => e.kind === 'meal' && !e.fields?.skipped);
    return ate && missing(entries).has('dinner') ? text : '';
  }
  if (reason === 'meal_check') {
    const absent = missing(entries);
    const names = [];
    if (absent.has('breakfast') && text.includes('朝食')) names.push('朝食');
    if (absent.has('lunch') && text.includes('昼食')) names.push('昼食');
    return names.length ? names.join('と') + 'は何を食べましたか？' : '';
  }

  const covered = (kind, fields) =>
    entries.some(
      (e) =>
        e.kind === kind &&
        (!e.fields || !Object.keys(e.fields).length || fields.some((f) => Object.hasOwn(e.fields, f))),
    );
  const questions = covered('mood', ['mood']) ? [] : [MOOD];
  const prior = db.one('select text from messages where key=?', 'daily:' + shift(date, -1) + ':evening');
  for (const [question, kind, fields] of EXTRA) {
    if (text.includes(question) && !covered(kind, fields) && !prior?.text.includes(question)) {
      questions.push(question);
      break;
    }
  }
  return questions.join('\n');
}

function scheduledAt(db, reason, at, id) {
  const current = id && snapshot(db, at);
  const task = current ? current.tasks.find((task) => task.id === id) : { time: CHECKS[reason] };
  return task ? due(task, day(at)) : NaN;
}

function inWindow(reason, elapsed) {
  return elapsed >= 0 && elapsed < (reason === 'morning' ? 15 : 30) * MINUTE;
}

function publish(db, reason, item, at, scheduled) {
  const date = day(at);
  const settings = routine(db, date, { events: [] });
  if (settings.routine_status || hasPending(db)) return 'silent';
  if (quiet(at, settings) || quiet(Date.parse(item.at), settings)) {
    if (reason !== 'morning') return 'silent';
    db.set('morning_pending', { ...item, scheduled_at: iso(scheduled) });
    return 'deferred';
  }
  const body = compose(db, reason, item.text, date);
  if (!body) return 'silent';
  db.post(item.key, 'assistant', clip(body));
  return 'queued';
}

function deliver(db, { reason, text, request_id }, key, at) {
  if (request_id !== 'vipa:' + day(at) + ':' + reason) return 'silent';
  const id = db.get('check_ids', {})[reason] ?? null;
  const scheduled = scheduledAt(db, reason, at, id);
  const item = { key, text, at: iso(at), epoch: db.epoch(), task_id: id };
  if (inWindow(reason, at - scheduled)) return publish(db, reason, item, at, scheduled);
  if (!(scheduled > at && scheduled <= at + 10 * MINUTE && day(scheduled) === day(at))) return 'silent';
  // Scheduled can start early. Keep the proposal, not a precomposed message.
  item.at = iso(scheduled);
  db.set('early_checks', { ...db.get('early_checks', {}), [reason]: item });
  return 'deferred';
}

export function notify(db, params) {
  const { reason, request_id, text, urgent } = params;
  if (/^(chat|schedule):/.test(request_id))
    throw new Error('A diary or review settings request cannot send a notice');
  const at = now();
  const daily = DAILY.includes(reason);
  if (daily) reconcileEarly(db, at, false);
  if (reason === 'morning') reconcileMorning(db, at, false);
  const token = digest(request_id);
  if (db.one('select 1 from notices where token=?', token)) return DUPLICATE;
  const normalized = text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
  if (
    /フォロワー|ランキング|ストリーク|いいね数|おすすめ|通知はありません|記録済みです|followers|leaderboard|follower count|like count|no notifications|already recorded/.test(
      normalized,
    )
  )
    return 'silent';

  const date = day(at);
  let key;
  if (daily) {
    if (reason === 'meal_check') {
      const absent = missing(diary(db, date).entries);
      if (!absent.has('breakfast') && !absent.has('lunch')) return 'silent';
    }
    const oldHour = { morning: '7', meal_check: '14', evening: '19' }[reason];
    if (oldHour && sent(db, 'daily:' + date + ':' + oldHour))
      return DUPLICATE;
    key = 'daily:' + date + ':' + reason;
  } else {
    key =
      text === 'VIPA · Delivery test'
        ? 'delivery-test:' + token
        : 'notice:' + date + ':' + digest(normalized);
  }
  if (sent(db, key) || sent(db, 'urgent:' + key)) return DUPLICATE;
  if (urgent && key.startsWith('notice:')) key = 'urgent:' + key;
  const result = daily ? deliver(db, params, key, at) : 'queued';
  if (result !== 'silent') {
    if (!daily) db.post(key, 'assistant', text);
    db.run('insert into notices values(?,?)', token, at / 1000);
  }
  return result;
}

function reconcileEarly(db, at, release) {
  const checks = db.get('early_checks');
  if (!checks) return;
  const ids = db.get('check_ids', {});
  let changed = false;
  for (const [reason, item] of Object.entries(checks)) {
    const start = Date.parse(item.at);
    const current = item.epoch === db.epoch() && item.key === 'daily:' + day(at) + ':' + reason;
    const moved =
      item.task_id !== (ids[reason] ?? null) || start !== scheduledAt(db, reason, at, item.task_id);
    if (current && moved) {
      // Release only an unsent reservation. A replacement run can use today's ID.
      db.run('delete from notices where token=?', digest('vipa:' + day(at) + ':' + reason));
    } else if (current) {
      if (!release || at < start) continue;
      if (inWindow(reason, at - start)) publish(db, reason, item, at, start);
    }
    delete checks[reason];
    changed = true;
  }
  if (!changed) return;
  if (Object.keys(checks).length) db.set('early_checks', checks);
  else db.run("delete from state where k='early_checks'");
}

function reconcileMorning(db, at, release) {
  const item = db.get('morning_pending');
  if (!item) return;
  const start = Date.parse(item.at);
  const date = day(at);
  const id = db.get('check_ids', {}).morning ?? null;
  const scheduled = scheduledAt(db, 'morning', at, id);
  const current =
    item.epoch === db.epoch() && day(start) === date && item.key === 'daily:' + date + ':morning';
  // Older reservations stored only the arrival time, which can be up to 15 minutes late.
  const sameTime = item.scheduled_at
    ? Date.parse(item.scheduled_at) === scheduled
    : inWindow('morning', start - scheduled);
  if (current && (!sameTime || (Object.hasOwn(item, 'task_id') && item.task_id !== id))) {
    db.run('delete from notices where token=?', digest('vipa:' + date + ':morning'));
  } else if (current && start <= at && at < start + 120 * MINUTE) {
    if (!release) return;
    const settings = routine(db, date, { events: [] });
    if (settings.routine_status || quiet(at, settings) || hasPending(db)) return;
    const text = compose(db, 'morning', item.text, date);
    if (text) db.post(item.key, 'assistant', clip(text));
  }
  db.run("delete from state where k='morning_pending'");
}

export function tick(db) {
  const at = now();
  const date = day(at);
  reconcileEarly(db, at, true);
  reconcileMorning(db, at, true);
  for (const [period, job] of Object.entries(plan(db).jobs)) {
    if (
      !job.enabled ||
      (period === 'weekly' && new Date(date + 'T00:00Z').getUTCDay() !== 0) ||
      (period === 'monthly' && !date.endsWith('-01'))
    )
      continue;
    const scheduled = due(job, date);
    const marker = 'review:' + period;
    if (at < scheduled || db.get(marker) === date) continue;
    const result = report(db, period, date);
    db.run('insert or replace into review_cache values(?,?,?)', period, date, dump(result));
    db.set(marker, date);
    if (period !== 'weekly' || at - scheduled >= 30 * MINUTE) continue;
    const settings = routine(db, date, { events: [] });
    const text = highlight(result);
    if (text && !settings.routine_status && !quiet(at, settings) && !hasPending(db)) {
      db.post('daily:' + date + ':weekly', 'assistant', text);
    }
  }
}
