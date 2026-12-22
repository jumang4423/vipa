import { expireTask, expireChatTasks } from './task-actions.js';
import { now } from './util.js';
import { calendarAlerts, refreshCalendar } from './calendar.js';
import { deliver } from './events.js';
import { tick } from './checkins.js';
import { nextMessage } from './messages.js';

export { nextMessage };

const retry = [5, 15, 30, 60];
function markWaiting(db, m) {
  db.run("UPDATE messages SET stage='waiting',wake=? WHERE key=? AND stage='dot'", now() / 1000 + 300, m.key);
}
function recorded(db, m) {
  return db.one('SELECT 1 FROM operations WHERE key=?', m.key);
}
function close(db, m, reason, text) {
  db.post(reason + ':' + m.key, 'assistant', text);
  db.run("UPDATE messages SET stage='closed' WHERE key=?", m.key);
}
export async function work(db) {
  const m = nextMessage(db);
  if (!m || m.wake * 1000 > now()) return;
  if (m.stage === 'task') return db.transaction(() => expireTask(db, m));
  if (m.stage === 'waiting') {
    db.transaction(() => close(db, m, 'timeout', 'No reply received from Dot.'));
    return;
  }
  if (recorded(db, m)) return markWaiting(db, m);
  // Persist a short lease first. After eviction the same signed event ID can be retried.
  db.run('UPDATE messages SET wake=? WHERE key=?', now() / 1000 + 30, m.key);
  try {
    await deliver(db, m);
    markWaiting(db, m);
  } catch {
    db.transaction(() => {
      if (m.epoch !== db.epoch() || !db.one("SELECT 1 FROM messages WHERE key=? AND stage='dot'", m.key))
        return;
      if (recorded(db, m)) return markWaiting(db, m);
      if (m.tries >= retry.length)
        return close(db, m, 'failed', 'Could not confirm the update. Check your records.');
      db.run('UPDATE messages SET tries=tries+1,wake=? WHERE key=?', now() / 1000 + retry[m.tries], m.key);
    });
  }
}

export function nextWake(db) {
  const at = now();
  const due = db.one('SELECT min(at) AS due FROM alarms WHERE sent=0').due;
  const head = nextMessage(db);
  const next = Math.min(
    (Math.floor(at / 60000) + 1) * 60000,
    due == null ? Infinity : due * 1000,
    head ? head.wake * 1000 : Infinity,
  );
  return Math.max(Math.ceil(next), at + 10);
}

export async function refresh(db, env) {
  const urls = JSON.parse(env.ICS_URLS || '[]');
  if (urls.length) await refreshCalendar(db, urls, JSON.parse(env.ICS_NAMES || '[]'));
}
export function dueJobs(db) {
  const at = now();
  db.transaction(() => {
    for (const row of db.all('SELECT * FROM alarms WHERE sent=0 AND at<=?', at / 1000)) {
      db.post('alarm:' + row.key, 'assistant', row.text);
      db.run('UPDATE alarms SET sent=1 WHERE key=?', row.key);
    }
    if (db.get('minute') === Math.floor(at / 60000)) return;
    db.set('minute', Math.floor(at / 60000));
    db.run(
      'DELETE FROM chunks WHERE key IN (SELECT key FROM chunks GROUP BY key HAVING max(ts)<?)',
      at - 86400000,
    );
    db.run('DELETE FROM sos_requests WHERE ts<=?', at - 600000);
    expireChatTasks(db);
    calendarAlerts(db);
    tick(db);
  });
}
