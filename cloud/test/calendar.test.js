import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { calendarAlerts, quiet, refreshCalendar, schedule } from '../src/calendar.js';
import { bundle } from '../src/sync.js';
import { digest } from '../src/util.js';

const urls = [1, 2].map(
  (i) => 'https://calendar.google.com/calendar/ical/' + i + '/private-example/basic.ics',
);
const event = (uid, fields) => ['BEGIN:VEVENT', 'UID:' + uid, fields, 'END:VEVENT'].join('\r\n');
const calendar = (...events) => ['BEGIN:VCALENDAR', ...events, 'END:VCALENDAR'].join('\r\n');

function setup(t, date, bodies) {
  let at = Date.parse(date + '+09:00');
  t.mock.method(Date, 'now', () => at);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    const body = bodies[urls.indexOf(String(url))];
    if (body instanceof Error) throw body;
    return new Response(body);
  });
  const db = database();
  db.set('routine', { items: [{ at: '07:00', title: 'Breakfast' }] });
  return {
    db,
    advance: (ms) => {
      at += ms;
    },
  };
}

test('recurring meetings remain in wall time over DST and across a rolling seven-day horizon', async (t) => {
  const feeds = [
    calendar(
      event(
        'repeat',
        'DTSTART;TZID=America/New_York:20260301T090000\nDTEND;TZID=America/New_York:20260301T100000\nRRULE:FREQ=WEEKLY;COUNT=3',
      ),
    ),
  ];
  const { db, advance } = setup(t, '2026-03-01T22:30', feeds);
  await refreshCalendar(db, urls.slice(0, 1));
  assert.deepEqual(
    db.get('calendar').events.map((e) => e.start),
    ['2026-03-01T23:00:00+09:00', '2026-03-08T22:00:00+09:00'],
  );
  assert.equal(schedule(db, '2026-03-01').items[1].until, '24:00');
  advance(7 * 86400000);
  await refreshCalendar(db, urls.slice(0, 1));
  assert.deepEqual(
    db.get('calendar').events.map((e) => e.start),
    ['2026-03-08T22:00:00+09:00', '2026-03-15T22:00:00+09:00'],
  );
});

test('moved and cancelled occurrences, EXDATEs, folded lines, all-day events, feed isolation', async (t) => {
  const series = event(
    'weekly',
    'DTSTART:20261210T150000\nDTEND:20261210T160000\nRRULE:FREQ=DAILY;COUNT=5\nEXDATE:20261213T150000,20261214T150000',
  );
  const feeds = [
    calendar(
      series,
      event('weekly', 'RECURRENCE-ID:20261211T150000\nSTATUS:CANCELLED'),
      event(
        'weekly',
        'RECURRENCE-ID:20261212T150000\nDTSTART:20261212T180000\nDTEND:20261212T190000\nSUMMARY:Moved',
      ),
      event('day', 'DTSTART;VALUE=DATE:20261210\nDTEND;VALUE=DATE:20261211'),
    ),
    calendar(
      event(
        'weekly',
        'DTSTART:20261211T060000Z\nDTEND:20261211T070000Z\nSUMMARY:A\\,B\n  C\nLOCATION:Room\\nA',
      ),
    ),
  ];
  const { db } = setup(t, '2026-12-10T00:00', feeds);
  await refreshCalendar(db, urls, ['Home', 'Office']);
  const events = db.get('calendar').events;
  assert.equal(events.length, 4);
  assert.equal(events[0].all_day, true);
  assert.equal(events[3].start, '2026-12-12T18:00:00+09:00');
  assert.equal(schedule(db, '2026-12-10').items.length, 2);
  assert.equal(schedule(db, '2026-12-10').items[1].accent, 'blue');
  assert.deepEqual(schedule(db, '2026-12-11').items[1], {
    at: '15:00',
    until: '16:00',
    title: 'A,B C',
    note: 'Room A',
    cal: true,
    src: 'office',
    accent: 'orange',
  });
  assert.equal(db.get('routine').items.length, 1);
});

test('duplicate feeds yield one alert with legacy identity, matching handset and history', async (t) => {
  const body = calendar(
    event('meeting', 'DTSTART:20261210T143000\nSUMMARY:Briefing\nLOCATION:Room A'),
    event('day', 'DTSTART;VALUE=DATE:20261210\nDTEND;VALUE=DATE:20261211'),
  );
  const { db, advance } = setup(t, '2026-12-10T13:59', [body, body]);
  await refreshCalendar(db, urls);
  calendarAlerts(db);
  assert.equal(db.all('select * from messages').length, 0);
  advance(60000);
  calendarAlerts(db);
  calendarAlerts(db);
  const rows = db.all('select key,text from messages');
  assert.deepEqual(rows, [{ key: 'event:meeting@2026-12-10T14:30:00+09:00', text: '14:30 Briefing Room A' }]);
  const [alert] = bundle(db).plan.alerts;
  assert.equal(alert.id, digest(rows[0].key));
  assert.ok(db.get('notified')['meeting@2026-12-10T14:30:00+09:00']);
});

test('one row per raw feed, reused until content changes, fallback bound to the correct URL', async (t) => {
  const bodies = ['one', 'two'].map((uid, i) =>
    calendar(event(uid, 'DTSTAMP:20261209T143000Z\nDTSTART:20261210T1' + i + '3000\nSUMMARY:' + uid)),
  );
  const { db, advance } = setup(t, '2026-12-10T10:00', bodies);
  await refreshCalendar(db, urls);
  const stored = db.get('ical:0');
  const initial = db.get('calendar');
  assert.ok(stored.includes('SUMMARY:one'));
  assert.equal(initial.events.length, 2);
  assert.ok(!JSON.stringify(initial).includes('private-example'));
  bodies[0] = bodies[0].replace('143000Z', '143100Z');
  bodies[1] = 'Maintenance';
  advance(300000);
  await refreshCalendar(db, urls);
  const updated = db.get('calendar');
  assert.equal(db.get('ical:0'), stored);
  assert.equal(updated.feeds[0].at, Date.now());
  assert.equal(updated.feeds[1].at, initial.feeds[1].at);
  assert.deepEqual(updated.events, initial.events);
  bodies[0] = calendar();
  bodies[1] = new Error('Private error');
  await refreshCalendar(db, urls);
  assert.deepEqual(
    db.get('calendar').events.map((e) => e.uid),
    ['two'],
  );
  await refreshCalendar(db, [urls[0], urls[1] + '?changed=1']);
  assert.deepEqual(db.get('calendar').events, []);
  assert.equal(schedule(db, '2026-12-10').calendar_status, 'unavailable');
});

test('only accepts direct HTTPS Google Calendar feeds', async (t) => {
  const { db } = setup(t, '2026-12-10T10:00', []);
  await refreshCalendar(db, [
    'http://calendar.google.com/calendar/ical/value',
    'https://calendar.google.com.attacker.example/calendar/ical/value',
    'https://example.com/',
    'https://user@calendar.google.com/calendar/ical/value',
    'https://calendar.google.com:8843/calendar/ical/value',
    'https://calendar.google.com/calendar/ical/../other',
    'not a url',
  ]);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(db.get('calendar').events, []);
});

test('quiet hours in Japan, including midnight and malformed configuration', () => {
  const routine = { quiet_hours: [['21:00', '07:00'], ['07:15', '08:30'], ['00:00', '24:00'], null] };
  for (const [time, expected] of Object.entries({
    '06:59': true,
    '07:00': false,
    '07:14': false,
    '07:15': true,
    '08:29': true,
    '08:30': false,
    '20:59': false,
    '21:00': true,
    '00:00': true,
  }))
    assert.equal(quiet(Date.parse('2026-12-10T' + time + '+09:00'), routine), expected);
});

test('a matching legacy Google source reuses imported ICS after an offline cutover without claiming freshness', async (t) => {
  const { db } = setup(t, '2026-12-10T10:00', [new Error('offline'), new Error('offline')]);
  db.set('calendar', { sources: [digest(urls[0]), digest('stale-url')], events: [] });
  db.set('ical:0', calendar(event('active', 'DTSTART:20261210T102000\nSUMMARY:work')));
  db.set('ical:1', calendar(event('stale', 'DTSTART:20261210T101500\nSUMMARY:old feed')));
  await refreshCalendar(db, urls);
  assert.deepEqual(
    db.get('calendar').events.map((e) => e.uid),
    ['active'],
  );
  assert.equal(db.get('calendar').feeds[0].at, null);
  assert.equal(schedule(db, '2026-12-10').calendar_status, 'unavailable');
  calendarAlerts(db);
  assert.equal(db.one('select text from messages').text, '10:20 work');
});

test('a cold import with just now.json keeps matching events on upstream failure', async (t) => {
  const { db } = setup(t, '2026-12-10T10:00', [new Error('offline')]);
  const item = { uid: 'x', feed: 0, start: '2026-12-10T10:00:00+09:00', end: '2026-12-10T11:00:00+09:00' };
  db.set('calendar', { sources: [digest(urls[0])], events: [item] });
  await refreshCalendar(db, urls.slice(0, 1));
  assert.equal(db.get('calendar').events[0].uid, 'x');
});

test('history filtering keeps long meetings already in progress and rules from previous years', async (t) => {
  const body = calendar(
    event('earlier', 'DTSTART:20251210T100000Z\nDTEND:20251210T110000Z'),
    event('annual', 'DTSTART:20241210T100000Z\nDTEND:20241210T110000Z\nRRULE:FREQ=YEARLY;COUNT=3'),
    event('ongoing', 'DTSTART:20261201T100000Z\nDTEND:20261211T100000Z'),
    event('later', 'DTSTART:20271210T100000Z\nDTEND:20271210T110000Z'),
  );
  const { db } = setup(t, '2026-12-10T10:00', [body]);
  await refreshCalendar(db, urls.slice(0, 1));
  assert.deepEqual(
    db.get('calendar').events.map((e) => e.uid),
    ['ongoing', 'annual'],
  );
});

test('finished meetings survive the old cache cutoff until midnight in Japan', async (t) => {
  const body = calendar(
    event('morning', 'DTSTART:20261219T010000Z\nDTEND:20261219T020000Z\nSUMMARY:Morning'),
    event('tomorrow', 'DTSTART:20261220T180000\nDTEND:20261220T190000\nSUMMARY:Next'),
  );
  const { db, advance } = setup(t, '2026-12-19T23:59', [body]);
  const source = urls.slice(0, 1);
  await refreshCalendar(db, source);
  // Upgrade from a cache truncated by the old six-hour filter.
  const old = db.get('calendar');
  delete old.feeds[0].from;
  old.feeds[0].instances.shift();
  db.set('calendar', old);
  await refreshCalendar(db, source);
  const { plan, revision } = bundle(db);
  const today = plan.days['2026-12-19'];
  assert.deepEqual(
    today.items.map((e) => e.title),
    ['Breakfast', 'Morning'],
  );
  assert.equal(plan.alerts.length, 1);
  assert.equal(bundle(db, revision).plan, undefined);
  advance(60000);
  await refreshCalendar(db, source);
  const next = bundle(db, revision).plan.days['2026-12-20'];
  assert.deepEqual(
    next.items.map((e) => e.title),
    ['Breakfast', 'Next'],
  );
  assert.ok(!db.get('calendar').events.some((e) => e.uid === 'morning'));
});
