import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { day, iso, shift } from '../src/util.js';
import { configure, notify, schedule, tick } from '../src/checkins.js';
import { clearThread } from '../src/messages.js';
import { save } from '../src/sync.js';

function setup(t, time = '07:00', quiet_hours = []) {
  let at;
  const setTime = (clock, date = '2026-11-01') => {
    at = Date.parse(date + 'T' + clock + ':00+09:00');
  };
  setTime(time);
  t.mock.method(Date, 'now', () => at);
  const db = database();
  db.set('routine', { items: [], quiet_hours });
  const send = (reason, text, id = 'vipa:' + day() + ':' + reason, urgent = false) =>
    db.transaction(() => notify(db, { reason, text, request_id: id, urgent, evidence: 'test' }));
  const messages = () => db.all('select key,text from messages order by seq');
  let id = 0;
  const log = (kind, fields, date = day(), extra = {}) => {
    const row = {
      id: String(++id),
      kind,
      fields,
      ts: '10:00',
      ts_source: 'reported_at',
      text: 'test',
      ...extra,
    };
    db.run('insert into diary(id,day,body) values(?,?,?)', row.id, date, JSON.stringify(row));
  };
  return { db, send, setTime, messages, log };
}

test('early checks wait for the scheduled minute and use the latest records exactly once', (t) => {
  const { db, send, setTime, messages, log } = setup(t, '06:49', [['21:00', '07:00']]);
  assert.equal(send('morning', '早すぎる'), 'silent');
  setTime('06:50');
  assert.equal(send('morning', '晴れ'), 'deferred');
  assert.match(send('morning', '再送'), /^duplicate/);
  setTime('06:59');
  tick(db);
  assert.deepEqual(messages(), []);
  log('sleep', { duration_hours: 7 });
  setTime('07:00');
  tick(db);
  tick(db);
  assert.deepEqual(messages(), [{ key: 'daily:' + day() + ':morning', text: '晴れ' }]);

  setTime('13:58');
  assert.equal(send('meal_check', '朝食と昼食'), 'deferred');
  log('meal', { type: 'breakfast' });
  tick(db);
  assert.equal(messages().length, 1);
  setTime('14:00');
  tick(db);
  assert.match(send('meal_check', '昼食'), /^duplicate/);
  assert.equal(messages()[1].text, '昼食は何を食べましたか？');
});

test('early morning starts its quiet-hours allowance at the scheduled time', (t) => {
  const { db, send, setTime, messages } = setup(t, '06:50', [['07:00', '08:59']]);
  assert.equal(send('morning', '晴れ'), 'deferred');
  setTime('07:00');
  tick(db);
  assert.deepEqual(messages(), []);
  setTime('08:59');
  tick(db);
  assert.equal(messages().length, 1);
});

for (const change of ['unchanged', 'paused', 'moved', 'expired', 'cleared', 'quiet', 'late']) {
  test('early custom check at delivery time, ' + change, (t) => {
    const { db, send, setTime, messages } = setup(t);
    db.set('check_ids', { meal_check: 'meal' });
    const sync = (time) =>
      save(db, { observed_at: iso(), complete: true, tasks: time ? [{ id: 'meal', time }] : [] });
    if (change === 'expired') setTime('13:00', shift(day(), -7));
    sync('13:00');
    setTime('12:58');
    assert.equal(send('meal_check', '朝食'), 'deferred');
    setTime('12:59');
    if (change === 'unchanged') sync('13:00');
    if (change === 'paused') sync(null);
    if (change === 'moved') sync('12:59');
    if (change === 'cleared') clearThread(db);
    if (change === 'quiet') db.set('routine', { items: [], quiet_hours: [['13:00', '13:01']] });
    setTime(change === 'late' ? '13:30' : '13:00');
    tick(db);
    assert.equal(messages().length, change === 'unchanged' ? 1 : 0);
    setTime(change === 'late' ? '13:31' : '13:02');
    tick(db);
    assert.equal(messages().length, change === 'unchanged' ? 1 : 0);
  });
}

test('rescheduling frees only the unsent reservation, including before the next tick', (t) => {
  const { db, send, setTime, messages } = setup(t, '06:55');
  db.set('check_ids', { morning: 'wake' });
  const move = (time) => save(db, { complete: true, observed_at: iso(), tasks: [{ id: 'wake', time }] });
  move('07:00');
  assert.equal(send('morning', '古い'), 'deferred');
  setTime('06:56');
  move('06:59');
  assert.equal(send('morning', '新しい'), 'deferred');
  setTime('06:59');
  tick(db);
  move('08:00');
  setTime('08:00');
  assert.match(send('morning', '再送'), /^duplicate/);
  assert.deepEqual(
    messages().map((m) => m.text),
    ['新しい\n昨夜はどのくらい眠れましたか？'],
  );
});

for (const mode of ['early', 'before tick', 'overlapping window', 'legacy']) {
  test('moving a quiet morning frees only the unsent request, ' + mode, (t) => {
    const { db, send, setTime, messages } = setup(t, '06:58', [['07:00', '08:30']]);
    db.set('check_ids', { morning: 'wake' });
    const move = (time) => save(db, { complete: true, observed_at: iso(), tasks: [{ id: 'wake', time }] });
    move('07:00');
    if (mode !== 'early') setTime('07:06');
    assert.equal(send('morning', '古い'), 'deferred');
    setTime('07:07');
    tick(db);
    const pending = db.get('morning_pending');
    assert.ok(pending);
    if (mode === 'legacy') {
      delete pending.scheduled_at;
      db.set('morning_pending', pending);
    }
    setTime('07:10');
    const overlap = mode === 'overlapping window';
    move(overlap ? '07:05' : '09:00');
    if (mode !== 'before tick') tick(db);
    if (!overlap) setTime('09:00');
    assert.equal(send('morning', '新しい'), overlap ? 'deferred' : 'queued');
    setTime('09:01');
    tick(db);
    assert.equal(db.get('morning_pending'), null);
    move('09:02');
    setTime('09:02');
    assert.match(send('morning', '再送'), /^duplicate/);
    assert.deepEqual(
      messages().map((m) => m.text),
      ['新しい\n昨夜はどのくらい眠れましたか？'],
    );
  });
}

test('a late quiet morning survives an unchanged schedule sync and is cancelled by clearing', (t) => {
  const { db, send, setTime, messages } = setup(t, '07:12', [['07:00', '08:30']]);
  db.set('check_ids', { morning: 'wake' });
  const sync = (time) => save(db, { complete: true, observed_at: iso(), tasks: [{ id: 'wake', time }] });
  sync('07:00');
  assert.equal(send('morning', '晴れ'), 'deferred');
  setTime('07:14');
  sync('07:00');
  assert.match(send('morning', '再送'), /^duplicate/);
  tick(db);
  assert.equal(db.get('morning_pending').text, '晴れ');
  clearThread(db);
  setTime('08:30');
  sync('08:30');
  assert.match(send('morning', '再送'), /^duplicate/);
  tick(db);
  assert.deepEqual(messages(), []);
});

test('early checks cannot reach into tomorrow or extend the morning deadline', (t) => {
  const { db, send, setTime, messages } = setup(t, '06:59');
  assert.equal(send('morning', '晴れ'), 'deferred');
  setTime('07:15');
  tick(db);
  assert.deepEqual(messages(), []);
  setTime('23:59');
  db.set('check_ids', { evening: 'evening' });
  const tasks = [{ id: 'evening', next_run_at: '2026-11-02T00:02:00+09:00' }];
  save(db, { observed_at: iso(), complete: true, tasks });
  assert.equal(send('evening', '気分は？'), 'silent');
});

test('morning check filters supplied questions and rechecks after quiet hours', (t) => {
  const { db, send, setTime, messages, log } = setup(t, '07:00', [['06:45', '08:30']]);
  assert.equal(send('morning', '晴れ', 'vipa:2026-10-31:morning'), 'silent');
  assert.equal(send('morning', '雨です。\n眠れましたか？'), 'deferred');
  assert.match(send('morning', '再送'), /^duplicate/);
  setTime('08:29');
  log('sleep', { duration_hours: 7 });
  tick(db);
  assert.equal(messages().length, 0);
  setTime('08:30');
  tick(db);
  tick(db);
  assert.deepEqual(
    messages().map((m) => m.text),
    ['雨です。'],
  );
  assert.equal(db.get('morning_pending'), null);
});

test('morning asks about unreported sleep and ignores expired deferred requests', (t) => {
  const { db, send, setTime, messages } = setup(t, '07:00', [['07:00', '08:00']]);
  assert.equal(send('morning', '晴れ'), 'deferred');
  setTime('09:01');
  tick(db);
  assert.equal(messages().length, 0);
  assert.equal(db.get('morning_pending'), null);
  db.set('routine', { items: [] });
  setTime('07:00', '2026-11-02');
  assert.equal(send('morning', '晴れ'), 'queued');
  assert.equal(messages()[0].text, '晴れ\n昨夜はどのくらい眠れましたか？');
});

test('meal check respects late, bundled, skipped meals and distinguishes snacks', (t) => {
  const { log, send, messages, setTime } = setup(t, '14:01');
  log('meal', { type: 'breakfast', skipped: true });
  log('meal', { type: 'snack' });
  assert.equal(send('meal_check', '朝食と昼食'), 'queued');
  assert.equal(messages()[0].text, '昼食は何を食べましたか？');
  setTime('14:10', '2026-11-02');
  log('meal', {}, day(), { text: '朝食、遅めの昼食' });
  assert.equal(send('meal_check', '朝食と昼食'), 'silent');
  setTime('14:00', '2026-11-03');
  log('meal', {}, day(), { ts_source: null, ts: '12:00' });
  assert.equal(send('meal_check', '朝食と昼食'), 'queued');
  assert.equal(messages().at(-1).text, '朝食は何を食べましたか？');
});

test('late, quiet, pending and post-dinner checks are suppressed', (t) => {
  const { db, send, setTime, log, messages } = setup(t, '14:30', [['18:45', '20:15']]);
  assert.equal(send('meal_check', '朝食'), 'silent');
  setTime('18:00');
  log('meal', { type: 'lunch', skipped: true });
  assert.equal(send('nutrition', '食事'), 'silent');
  log('meal', { type: 'dinner' });
  assert.equal(send('nutrition', '食事'), 'silent');
  setTime('19:00');
  assert.equal(send('evening', '気分は？', undefined, true), 'silent');
  setTime('18:05', '2026-11-02');
  log('meal', { type: 'breakfast' });
  db.post('pending', 'user', 'edit', 'waiting');
  assert.equal(send('nutrition', '食事'), 'silent');
  db.run("update messages set stage='done'");
  assert.equal(send('nutrition', '食事'), 'queued');
  assert.equal(messages().length, 2);
});

test('evening asks one optional question, respecting yesterday and the latest reports', (t) => {
  const { send, messages, setTime, log } = setup(t, '19:00');
  const mood = '今日はどんな気分でしたか？';
  const music = '今日、音楽はどんなふうに聞こえましたか？';
  const text = mood + '\n' + music;
  assert.equal(send('evening', text), 'queued');
  assert.equal(messages()[0].text, text);
  assert.match(send('evening', 'other'), /^duplicate/);
  setTime('19:00', '2026-11-02');
  assert.equal(send('evening', text), 'queued');
  assert.equal(messages()[1].text, mood);
  setTime('19:00', '2026-11-03');
  log('music', { enjoyment: 'high' });
  log('mood', { mood: 'neutral' });
  assert.equal(send('evening', text), 'silent');
  setTime('19:00', '2026-11-04');
  log('mood', { mood: 'neutral' });
  assert.equal(send('evening', text), 'queued');
  assert.equal(messages().at(-1).text, music);
});

test('synced times, off days, missing and paused checks never start an independent timer', (t) => {
  const { db, send, messages, setTime } = setup(t, '13:00');
  db.set('check_ids', { meal_check: 'meal' });
  for (const [i, tasks] of [
    [],
    [{ id: 'meal', time: '13:00', weekdays: [1] }],
    [{ id: 'meal', next_run_at: '2026-11-02T13:00:00+09:00' }],
    [{ id: 'meal', time: '13:00' }],
  ].entries()) {
    setTime('13:0' + i);
    save(db, { observed_at: iso(), complete: true, tasks });
    tick(db);
    assert.equal(messages().length, 0);
    assert.equal(send('meal_check', '朝食'), i === 3 ? 'queued' : 'silent');
  }
});

test('notifications isolate chat and review changes, deduplicate request and body, and block comparisons', (t) => {
  const { db, send, messages } = setup(t);
  for (const id of ['chat:owner-001', 'schedule:owner-001']) {
    assert.throws(() => send('deadline', 'test', id), /cannot send/);
  }
  assert.equal(send('commitment', 'ＦＯＬＬＯＷＥＲＳ 300', 'bad'), 'silent');
  assert.equal(send('deadline', 'Call by noon', 'one', true), 'queued');
  assert.match(messages()[0].key, /^urgent:notice:/);
  assert.match(send('deadline', 'CALL   by noon', 'two'), /^duplicate/);
  assert.match(send('deadline', 'edited body', 'one'), /^duplicate/);
  db.post('daily:' + day() + ':7', 'assistant', 'legacy');
  assert.match(send('morning', 'test'), /^duplicate/);
  for (const id of ['probe-a', 'probe-b'])
    assert.equal(send('deadline', 'VIPA · Delivery test', id), 'queued');
});

test('settings use optimistic concurrency and daily/monthly reviews stay private', (t) => {
  const { db, setTime, messages } = setup(t, '17:01');
  assert.equal(schedule(db).local_reviews.rev, 0);
  assert.throws(() => configure(db, { rev: 0, period: 'daily' }), /Specify/);
  assert.throws(() => configure(db, { rev: 0, period: 'daily', time: '25:00' }), /Invalid/);
  for (const [rev, period] of ['daily', 'weekly', 'monthly'].entries()) {
    const params = { rev, period, enabled: true };
    assert.equal(configure(db, params).rev, rev + 1);
    assert.throws(() => configure(db, params), /again/);
  }
  tick(db);
  assert.equal(db.all('select * from review_cache').length, 2);
  setTime('21:00');
  tick(db);
  tick(db);
  assert.equal(db.all('select * from review_cache').length, 3);
  assert.deepEqual(messages(), []);
});

for (const time of ['17:02', '19:00'])
  test('weekly highlight exactly once if timely at ' + time, (t) => {
    const { db, log, messages } = setup(t, time);
    configure(db, { rev: 0, enabled: true, period: 'weekly' });
    for (let ago = 0; ago < 21; ago++) log('music', { creative_motivation: ago < 7 }, shift(day(), -ago));
    tick(db);
    tick(db);
    assert.equal(messages().length, time === '17:02' ? 1 : 0);
    if (messages().length) assert.match(messages()[0].text, /7日中7日/);
  });

test('migrating Dinner to the main Dot needs a matching ID and emits only once', (t) => {
  const { db, send, log, messages } = setup(t, '18:00');
  const settings = schedule(db);
  assert.equal(settings.scheduling_policy.required_owner, 'main_dot');
  assert.equal(settings.scheduling_policy.ownership_verified_by_server, false);
  db.set('check_ids', { nutrition: 'old' });
  save(db, { complete: true, observed_at: iso(), tasks: [{ id: 'new', time: '18:00' }] });
  log('meal', { type: 'lunch' });
  assert.equal(send('nutrition', '夕食案'), 'silent');
  db.set('check_ids', { nutrition: 'new' });
  assert.equal(send('nutrition', '夕食案'), 'queued');
  assert.match(send('nutrition', '再送'), /^duplicate/);
  assert.equal(messages().length, 1);
  assert.deepEqual(schedule(db).local_reviews, settings.local_reviews);
});
