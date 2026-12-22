import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { apply, diary } from '../src/diary.js';
import { report, highlight } from '../src/reviews.js';
import { day, shift } from '../src/util.js';

const write = (db, key, changes, raw) => db.transaction(() => apply(db, key, changes, raw));
const encoded = (value) => '[[vipa]]' + JSON.stringify(value);
const meal = { kind: 'meal', text: 'カレー', fields: { type: 'lunch', taste: '普通' }, kcal: 620, p: 10 };

test('replay a receipt created by the original Python action model without another write', () => {
  const db = database();
  const legacy = { kind: 'meal', text: 'vegetables', kcal: 330, p: 6, ts: '12:30' };
  const hash = '0c87883f442d26eefd19da4da4471b095df570c49baf857e57df99f175202b14';
  const receipt = [{ ...legacy, id: 'migrated', rev: 1, date: '2026-12-18' }];
  db.run('INSERT INTO operations VALUES(?,?,?)', 'retry', hash, JSON.stringify(receipt));
  assert.deepEqual(write(db, 'retry', { add: [legacy] }), receipt);
  assert.equal(db.all('SELECT id FROM diary').length, 0);
});

test("queued reports keep the phone's JST day, split observations, and hide the original by default", () => {
  const db = database();
  const sent = Date.parse('2026-12-31T23:59:00+09:00');
  const key = sent + '-7e532169-beea-4d12-8261-2aef3997a893';
  const raw = '昨日は7時間寝た。昼はカレー。作曲したくなった。';
  db.run('INSERT INTO messages(key,role,text,ts) VALUES(?,?,?,?)', key, 'user', raw, sent + 180000);
  const saved = write(db, key, {
    add: [
      { kind: 'sleep', date: '2026-12-30', text: '7時間寝た', fields: { duration_hours: 7 } },
      {
        kind: 'health',
        text: encoded({
          kind: 'music',
          text: '作曲したくなった',
          fields: { creative_motivation: true, composed: null },
        }),
      },
      { kind: 'meal', text: encoded(meal) },
    ],
  });
  assert.deepEqual(
    saved.map((e) => e.date),
    ['2026-12-30', '2026-12-31', '2026-12-31'],
  );
  assert.equal(saved[1].ts, '23:59');
  assert.deepEqual(saved[1].fields, { creative_motivation: true });
  assert.ok(saved.every((e) => !('source' in e)));
  assert.ok(!JSON.stringify(diary(db, '2026-12-31')).includes(raw));
  const source = diary(db, '2026-12-31', true).entries[0].source;
  assert.deepEqual(source, { origin: 'phone', raw, reported_at: '2026-12-31T23:59:00+09:00' });
  assert.equal(diary(db, '2027-01-01').entries.length, 0);
});

test('retry, correction, move, stale edit and cancellation share one ledger', () => {
  const db = database();
  const raw = '昼にカレー。普通の味だった';
  const [a] = write(db, 'chat:first', { add: [meal] }, raw);
  assert.deepEqual(a.estimated, ['kcal', 'p']);
  assert.deepEqual(write(db, 'chat:first', { add: [meal], update: [] }, raw), [a]);
  assert.throws(() => write(db, 'chat:first', { add: [meal] }, 'other'), /already used/);
  const move = shift(a.date, -1);
  const patch = {
    id: a.id,
    rev: 1,
    text: encoded({ date: move, ts: '13:00', kcal: 550, clear: ['taste'], estimated: [] }),
  };
  const fix = '昨日の13時。味は取り消し。表示は550kcal';
  const [b] = write(db, 'fix', { update: [patch] }, fix);
  assert.deepEqual(b.fields, { type: 'lunch' });
  assert.deepEqual(b.estimated, ['p']);
  assert.equal(b.rev, 2);
  assert.equal(b.ts_source, undefined);
  assert.equal(b.ts, '13:00');
  assert.equal(b.correction, undefined);
  assert.deepEqual(diary(db, a.date), { date: a.date, entries: [], kcal: null, kcal_missing: 0 });
  assert.equal(diary(db, move).kcal, 550);
  const stored = diary(db, move, true).entries[0];
  assert.equal(stored.source.raw, raw);
  assert.equal(stored.source.origin, 'dot');
  assert.equal(stored.correction.raw, fix);
  assert.throws(() => write(db, 'stale', { update: [patch] }, fix), /missing or stale/);
  write(db, 'cancel', { delete: [{ id: b.id, rev: b.rev }] }, '取り消して');
  assert.equal(diary(db, move).entries.length, 0);
});

test('mixed batch validation rolls back new records and preserves legacy keys on valid edits', () => {
  const db = database();
  const original = { id: 'old', kind: 'meal', text: 'スープ', ts: '12:10', kcal: 200, other: 'preserve' };
  db.run('INSERT INTO diary(id,day,body) VALUES(?,?,?)', 'old', day(), JSON.stringify(original));
  const target = { id: 'old', rev: 1 };
  for (const invalid of [
    { fields: { composed: false } },
    { date: shift(day(), 1) },
    { estimated: ['p'], kcal: 210 },
    { clear: ['source'] },
    { clear: ['kcal'], kcal: 0 },
    { date: '2023-02-29' },
    {},
  ]) {
    assert.throws(() => write(db, 'bad', { add: [meal], update: [{ ...target, ...invalid }] }, '訂正'));
  }
  assert.deepEqual(diary(db, day()).entries, [{ ...original, rev: 1 }]);
  const [edited] = write(db, 'ok', { update: [{ ...target, clear: ['kcal'] }] }, 'カロリー不明');
  assert.equal(edited.other, 'preserve');
  assert.equal(edited.ts, '12:10');
  assert.equal(edited.kcal, undefined);
  assert.equal(diary(db, day()).kcal_missing, 1);
});

test('same text in distinct meal and meditation slots is valid, duplicating a slot is not', () => {
  for (const [kind, first, second] of [
    ['meal', { type: 'breakfast' }, { type: 'lunch' }],
    ['meditation', { morning_minutes: 60 }, { evening_minutes: 60 }],
  ]) {
    const db = database();
    const add = [first, second].map((fields) => ({ kind, text: '同じ内容', fields }));
    const [one] = write(db, 'slots', { add });
    assert.throws(() => write(db, 'again', { add: [add[1]] }), /already recorded/);
    assert.throws(
      () => write(db, 'collision', { update: [{ id: one.id, rev: 1, fields: second }] }),
      /already recorded/,
    );
  }
});

test('skipped meals, explicit negatives, unknowns and zero stay distinct', () => {
  const db = database();
  const [music, activity] = write(db, 'a', {
    add: [
      { kind: 'music', text: '作曲しなかった', fields: { composed: false, enjoyment: null } },
      { kind: 'activity', text: 'SNSなし', fields: { sns_minutes: 0, ai_minutes: null } },
      { kind: 'meal', text: '朝食なし', fields: { type: 'breakfast', skipped: true } },
      { kind: 'meal', text: 'お茶', kcal: 0, estimated: [] },
      { kind: 'meal', text: 'パン' },
    ],
  });
  assert.deepEqual(music.fields, { composed: false });
  assert.deepEqual(activity.fields, { sns_minutes: 0 });
  assert.equal(diary(db, music.date).kcal, 0);
  assert.equal(diary(db, music.date).kcal_missing, 1);
});

test('reject malformed fields and embedded edits, never parse reported words as tool input', () => {
  const db = database();
  for (const [kind, fields] of [
    ['music', { enjoyment: 9 }],
    ['music', { composed: 'false' }],
    ['music', { detail: '' }],
    ['sleep', { duration_hours: false }],
    ['sleep', { duration_hours: 25 }],
    ['sleep', { bedtime: '24:01' }],
    ['meal', { type: 'dinner', items: [4] }],
    ['meal', { type: 'dinner', items: ['パン'], skipped: true }],
    ['meditation', { morning_minutes: 900, evening_minutes: 900 }],
    ['activity', { sns_minutes: -1 }],
  ])
    assert.throws(() => write(db, 'bad', { add: [{ kind, text: 'test', fields }] }));
  for (const payload of [
    { id: 'other', rev: 9 },
    { text: '[[vipa]]{}' },
    { request_id: 'different' },
    { kind: 'meal', kcal: -1 },
    { text: 'x', source: { raw: 'override' } },
    { text: 'x', ts: '24:00' },
  ])
    assert.throws(() => write(db, 'bad', { add: [{ kind: 'health', text: encoded(payload) }] }));
  for (const raw of [
    '7時間寝たら音楽が楽しくなる？',
    'もし8時間寝ていたら',
    '昔は8時間寝ていた',
    '昨日は8時間寝た',
    'If I got eight hours of sleep',
  ]) {
    assert.throws(() => write(db, 'bad', { add: [meal] }, raw));
  }
  const [valid] = write(db, 'ok', { add: [meal] }, encoded({ kind: 'mood', text: 'different' }));
  assert.equal(valid.kind, 'meal');
});

test('reminders require offset and future time and commit with all changes exactly once', (t) => {
  const db = database();
  const at = '2027-01-02T12:00:00+09:00';
  t.mock.method(Date, 'now', () => Date.parse(at) - 60000);
  for (const invalid of ['2027-01-02T12:00:00', '2027-01-01T12:00:00+09:00', '2027-02-29T12:00:00Z']) {
    assert.throws(() => write(db, 'x', { add: [meal], remind: [{ at: invalid, text: 'test' }] }));
  }
  assert.equal(diary(db, day()).entries.length, 0);
  const changes = { add: [meal], remind: [{ at, text: 'test' }] };
  assert.throws(() => write(db, 'chat', changes, 'record'));
  const result = write(db, 'phone', changes);
  assert.deepEqual(result[1], changes.remind[0]);
  assert.deepEqual(write(db, 'phone', changes), result);
  assert.deepEqual(db.all('SELECT key,at FROM alarms'), [{ key: 'phone:0', at: Date.parse(at) / 1000 }]);
});

const end = '2026-01-04';
function seed(db, ago, kind, fields, extra = {}) {
  const id = crypto.randomUUID();
  const body = { id, kind, text: kind, ts: '12:00', fields, ...extra };
  db.run('INSERT INTO diary(id,day,body) VALUES(?,?,?)', id, shift(end, -ago), JSON.stringify(body));
  return id;
}

test('daily review excludes conflicts, estimates and private source while preserving duplicate references', () => {
  const db = database();
  const first = seed(
    db,
    0,
    'sleep',
    { duration_hours: 7, quality: 'high' },
    { text: ' Ｓｌｅｅｐ ', source: { raw: 'private' }, estimated: ['quality'] },
  );
  const second = seed(db, 0, 'sleep', { duration_hours: 5 });
  seed(db, 0, 'meditation', { morning_minutes: 60 });
  seed(db, 0, 'meditation', { evening_minutes: 30 });
  seed(db, 0, 'music', { creative_motivation: false });
  seed(db, 1, 'mood', { mood: 'high' });
  const daily = report(db, 'daily', end);
  assert.deepEqual(daily.possible_duplicates, [[first, second]]);
  assert.deepEqual(daily.multiple_values, ['sleep.duration_hours']);
  assert.equal(daily.estimates_excluded, 1);
  assert.equal(daily.signals['sleep.quality'], undefined);
  assert.equal(daily.signals['sleep.duration_hours'], undefined);
  assert.equal(daily.signals['music.creative_motivation'], false);
  assert.equal(daily.signals['meditation.logged_minutes'], 90);
  assert.equal(daily.notes.mood, undefined);
  assert.ok(!JSON.stringify(daily).includes('private'));
});

test('sparse monthly windows use actual calendar gaps and exclude future entries', () => {
  const db = database();
  assert.equal(report(db, 'monthly', end).windows.all, null);
  assert.throws(() => report(db, 'monthly', '0001-03-30'));
  assert.throws(() => report(db, 'weekly', '2026-02-29'));
  seed(db, 0, 'music', { enjoyment: '心地よかったかもしれない' });
  seed(db, 2, 'music', { enjoyment: 'low' });
  seed(db, 4, 'sleep', { duration_hours: 5 });
  seed(db, 29, 'sleep', { duration_hours: 7 });
  seed(db, 30, 'sleep', { duration_hours: 9 });
  seed(db, 89, 'activity', { ai_minutes: 0 });
  seed(db, 90, 'activity', { ai_minutes: 30 });
  seed(db, -1, 'activity', { ai_minutes: 200 });
  const { last_30, last_90, all } = report(db, 'monthly', end).windows;
  assert.equal(last_30.logged_days, 4);
  assert.deepEqual(last_30.observations['sleep.duration_hours'], { days: 2, median: 6 });
  assert.deepEqual(last_30.associations['sleep.duration_hours × music.enjoyment'], { paired_days: [0, 0] });
  assert.deepEqual(last_90.observations['activity.ai_minutes'], { days: 1, median: 0 });
  assert.deepEqual(all.observations['activity.ai_minutes'], { days: 2, median: 15 });
  assert.equal(all.days, 91);
});

test('same-day and next-day associations preserve reverse results, ties and missing outcomes', () => {
  const db = database();
  for (let i = 0; i < 21; i++) {
    seed(db, i, 'activity', { social: i >= 7 });
    if (i < 12) seed(db, i, 'mood', { mood: 'high' });
    if (i < 14) {
      seed(db, i, 'sleep', { duration_hours: i % 2 ? 8 : 5 });
      seed(db, i, 'music', { enjoyment: i % 2 ? 'low' : 'very_high' });
    }
  }
  const pairs = report(db, 'monthly', end).windows.all.associations;
  const pair = pairs['sleep.duration_hours × music.enjoyment'];
  assert.deepEqual(pair.paired_days, [14, 13]);
  assert.equal(pair.same_day.above, 6.5);
  assert.deepEqual(pair.same_day.upper, { days: 7, high_or_true: 0 });
  assert.deepEqual(pair.same_day.lower, { days: 7, high_or_true: 7 });
  assert.deepEqual(pair.next_day.upper, { days: 7, high_or_true: 7 });
  assert.deepEqual(pairs['activity.social × mood.mood'].same_day.upper, {
    days: 5,
    high_or_true: 5,
    missing_outcomes: 9,
  });
});

test('meal satisfaction counts distinct days only, using the same meal', () => {
  const db = database();
  for (let i = 0; i < 7; i++) {
    seed(db, i, 'meal', { items: ['ご飯', 'ご飯'], satisfaction: 'high' });
    seed(db, i, 'meal', { items: ['パン'], satisfaction: 'neutral' });
    seed(db, i, 'meal', { items: ['みそ汁'] });
  }
  seed(db, 0, 'meal', { items: ['パン'], satisfaction: 'very_high' });
  const { recent, prior } = report(db, 'weekly', end).windows;
  assert.equal(prior, null);
  assert.deepEqual(recent.meal_satisfaction_by_item, {
    ご飯: { days: 7, high_or_true: 7 },
    パン: { days: 6, high_or_true: 0 },
  });
});

test('only substantial weekly shifts versus both prior weeks produce a highlight', () => {
  for (const reverse of [true, false]) {
    const db = database();
    for (let i = 0; i < 21; i++) {
      seed(db, i, 'music', { creative_motivation: i < 7 !== reverse });
      if (i === 18) assert.equal(highlight(report(db, 'weekly', end)), null);
    }
    const weekly = report(db, 'weekly', end);
    assert.equal(weekly.shift.field, 'music.creative_motivation');
    assert.match(highlight(weekly), /7日中.*14日中/);
    assert.equal(highlight(report(db, 'monthly', end)), null);
    db.run(`UPDATE diary SET body=json_set(body,'$.estimated',json('["creative_motivation"]'))`);
    assert.equal(highlight(report(db, 'weekly', end)), null);
  }
});

test('comparisons in meal reports are distinct from standing instructions', () => {
  const db = database();
  for (const raw of ['いつも書き言葉でメモして', 'いつもより短い書き言葉でメモして']) {
    assert.throws(() => write(db, 'preference', { add: [meal] }, raw), /preference/);
  }
  const raw = 'いつもより多めの昼食、カレー620kcalをメモして';
  const [entry] = write(db, 'report', { add: [meal] }, raw);
  assert.equal(entry.kcal, 620);
  assert.equal(diary(db, entry.date, true).entries[0].source.raw, raw);
});

test('voice instructions cannot become meals, actual reports retain the original and estimate provenance', () => {
  const db = database();
  for (const raw of ['毎回この形で記録するようにメモして。', '食事の記録は要点だけを短い書き言葉で。', '記録の書式を撤回して', 'ええと、次から記録するときは短くまとめて保存するようにお願いします。']) {
    db.run('INSERT INTO messages(key,role,text,ts) VALUES(?,?,?,?)', raw, 'user', raw, Date.now());
    assert.throws(() => write(db, raw, { add: [meal] }), /preference/);
  }
  assert.equal(db.all('SELECT id FROM diary').length, 0);
  const raw = '毎回短い書き言葉で。えっと昼にカレー、表示は620kcal。';
  const [entry] = write(db, 'mixed', { add: [{ ...meal, text: '昼食 カレー', estimated: ['p'] }] }, raw);
  assert.equal(entry.text, '昼食 カレー');
  assert.equal(entry.kcal, 620);
  assert.deepEqual(entry.estimated, ['p']);
  assert.equal(diary(db, entry.date, true).entries[0].source.raw, raw);
});
