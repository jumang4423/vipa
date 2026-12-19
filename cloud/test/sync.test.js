import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { bundle, save } from '../src/sync.js';
import { digest, iso } from '../src/util.js';

function setup(t, time = '14:00') {
  let at = Date.parse('2026-12-10T' + time + ':00+09:00');
  t.mock.method(Date, 'now', () => at);
  const db = database();
  db.set('routine', { items: [] });
  return {
    db,
    advance: (ms) => {
      at += ms;
    },
  };
}

const snapshot = (tasks) => ({ observed_at: iso(), tasks, complete: true });
const delay = (db) => (bundle(db).next_sync_at - Date.now()) / 60000;

test('atomic snapshot replacement, idempotent replay, deletion and stale rejection', (t) => {
  const { db, advance } = setup(t);
  const initial = snapshot([{ id: 'private', time: '14:05' }]);
  assert.deepEqual(save(db, initial), { active: 1, observed_at: initial.observed_at });
  assert.equal(save(db, initial), 'unchanged');
  assert.equal(delay(db), 8);
  assert.ok(!JSON.stringify(bundle(db)).includes('private'));
  advance(1000);
  save(db, snapshot([]));
  assert.equal(delay(db), 10);
  assert.throws(() => save(db, initial), /Stale/);
  assert.deepEqual(db.get('dot_schedule').tasks, []);
});

test('rejects malformed times, partial, stale or duplicate snapshots without replacing a good one', (t) => {
  const { db } = setup(t);
  const task = { id: 'a', time: '14:01' };
  const initial = snapshot([task]);
  save(db, initial);
  for (const bad of [
    { complete: false },
    { observed_at: '2026-12-10T14:00:00' },
    { observed_at: iso(Date.now() + 61000) },
    { observed_at: iso(Date.now() - 601000) },
    { tasks: [task, task] },
    { tasks: [{ id: 'a' }] },
    { tasks: [{ id: 'a', time: '24:00' }] },
    { tasks: [{ ...task, weekdays: [0] }] },
    { tasks: [{ ...task, weekdays: [1, 1] }] },
    { tasks: [{ ...task, next_run_at: iso() }] },
    { tasks: [{ id: 'a', next_run_at: '2026-12-10T14:01' }] },
  ])
    assert.throws(() => save(db, { ...initial, ...bad }));
  assert.deepEqual(db.get('dot_schedule'), initial);
});

for (const [time, timing, minutes] of [
  ['23:58', { time: '00:02', weekdays: [5] }, 7],
  ['00:00', { time: '23:59', weekdays: [3] }, 2],
  ['23:58', { time: '00:02', weekdays: [4] }, 10],
  ['14:00', { next_run_at: '2026-12-10T05:06:00Z' }, 9],
  ['14:00', { next_run_at: '2026-12-10T05:07:00Z' }, 10],
  ['14:00', { next_run_at: '2026-12-10T05:08:00Z' }, 10],
  ['14:00', { next_run_at: '2026-12-09T05:08:00Z' }, 10],
  ['14:00', { next_run_at: '2026-12-10T04:57:10Z' }, 1],
  ['14:00', { time: '14:00' }, 3],
])
  test('JST wake timing at ' + time + ' for ' + JSON.stringify(timing), (t) => {
    const { db } = setup(t, time);
    save(db, snapshot([{ id: 'a', ...timing }]));
    assert.equal(delay(db), minutes);
  });

test('newer actual delivery is a short-lived wake hint until a newer complete snapshot', (t) => {
  const { db, advance } = setup(t);
  save(db, snapshot([{ id: 'a', time: '16:00' }]));
  advance(300000);
  db.post('daily:2026-12-10:morning', 'assistant', 'test');
  advance(86400000 - 300000);
  assert.equal(delay(db), 8);
  save(db, snapshot([]));
  assert.equal(delay(db), 10);
  db.set('dot_schedule', {
    observed_at: iso(Date.now() - 86400000 * 8),
    complete: true,
    tasks: [{ id: 'b', time: '14:02' }],
  });
  advance(86400000 * 3);
  assert.equal(delay(db), 10);
});

test('compact delta, moved and cancelled events, and reminders when calendar is corrupt', (t) => {
  const { db } = setup(t);
  const start = Date.now() + 50 * 60000;
  const event = (uid, time) => ({
    uid,
    start: iso(time),
    end: iso(time + 3600000),
    summary: 'Meeting',
    all_day: false,
  });
  const meeting = event('a', start);
  db.set('calendar', { events: [meeting, event('b', start + 86400000), { ...meeting, all_day: true }] });
  const first = bundle(db);
  assert.equal(first.plan.alerts.length, 2);
  assert.deepEqual(Object.keys(first.plan.days), ['2026-12-10', '2026-12-11']);
  const old = first.plan.alerts[0];
  assert.equal(old.at, Date.now() + 1200000);
  assert.equal(bundle(db, first.revision).plan, undefined);
  db.set('calendar', { events: [event('a', start + 1200000)] });
  const history = [{ calendar: true, alert_id: old.id }];
  const moved = bundle(db, first.revision, history);
  assert.equal(history[0].quiet, true);
  assert.notEqual(moved.plan.alerts[0].id, old.id);
  db.set('calendar', { events: [] });
  assert.deepEqual(bundle(db, moved.revision).plan.alerts, []);
  db.run("insert into alarms values('a', ?, 'test', 0)", start / 1000);
  db.set('calendar', { events: null });
  assert.deepEqual(bundle(db).reminders, [{ id: digest('alarm:a'), at: start, text: 'test' }]);
});

test('quiet calendar alerts stay in plan without disturbing explicit reminders', (t) => {
  const { db } = setup(t, '07:20');
  db.set('routine', { items: [], quiet_hours: [['07:15', '08:30']] });
  db.set('calendar', {
    events: [
      {
        uid: 'x',
        start: iso(Date.now() + 2400000),
        end: iso(Date.now() + 5400000),
        all_day: false,
        summary: 'meeting',
      },
    ],
  });
  db.run("insert into alarms values('a', ?, 'alarm', 0)", Date.now() / 1000 + 600);
  const { plan } = bundle(db);
  assert.deepEqual(
    plan.alerts.map((a) => a.text),
    ['alarm'],
  );
  assert.equal(plan.days['2026-12-10'].items[0].title, 'meeting');
});
