import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { nextMessage, nextWake, dueJobs, refresh, work } from '../src/jobs.js';
import { phone } from '../src/phone.js';
import { clearThread, hasPending, openRequest, pending } from '../src/messages.js';
import { day, iso } from '../src/util.js';

const first = 'a'.repeat(24);
const second = 'b'.repeat(24);
const block = 65536;
const ok = () => new Response(null, { status: 204 });

function setup(t, respond = ok) {
  const db = database();
  let at = Date.parse('2026-12-19T12:00:00+09:00');
  t.mock.method(Date, 'now', () => at);
  const mock = t.mock.method(globalThis, 'fetch', respond);
  db.set('routine', { items: [] });
  db.run(
    'insert into subscriptions values(?,?,?,?)',
    'subscription',
    'https://callback.chatgpt.com/events',
    'whsec_' + Buffer.alloc(32, 1).toString('base64'),
    at / 1000 + 7 * 86400,
  );
  const row = (key) => db.one('select * from messages where key=?', key);
  const sent = () => mock.mock.calls.map((call) => JSON.parse(call.arguments[1].body));
  const post = (id = first, stage = 'dot') => db.post(id, 'user', 'message ' + id, stage);
  const recorded = () => db.run('insert into operations values(?,?,?)', first, 'saved', '[]');
  const replies = () =>
    db.all("select key from messages where role='assistant' order by seq").map((r) => r.key);
  return {
    db,
    mock,
    sent,
    row,
    post,
    recorded,
    replies,
    advance: (ms) => {
      at += ms;
    },
  };
}

test('legacy work and task changes block shortcuts without granting Dot a second reply', (t) => {
  const { db, post, advance, row } = setup(t);
  const start = Date.now();
  post('legacy', 'codex');
  advance(1000);
  post('google', 'task');
  post(first, 'waiting');
  post(second);
  post('answered', 'done');
  assert.equal(hasPending(db), true);
  assert.equal(pending(db), start);
  assert.equal(nextMessage(db).key, 'google');
  assert.equal(openRequest(db, 'legacy'), undefined);
  assert.equal(openRequest(db, 'google'), undefined);
  assert.equal(openRequest(db, first).stage, 'waiting');
  assert.equal(openRequest(db, second).stage, 'dot');
  clearThread(db);
  for (const key of ['legacy', 'google', first, second]) assert.equal(row(key).stage, 'closed');
  assert.equal(row('answered').stage, 'done');
  assert.equal(nextMessage(db), undefined);
  assert.equal(hasPending(db), false);
});

test('one in-flight dispatch leases the head of the queue and later turns await its response', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { db, sent, post, advance, row } = setup(t, () => promise);
  post();
  post(second);
  const firstRun = work(db);
  assert.equal(nextWake(db), Date.now() + 30000);
  await Promise.all([work(db), work(db)]);
  assert.deepEqual(
    sent().map((e) => e.data.request_id),
    [first],
  );
  assert.equal(sent()[0].data.recent, '[]');
  resolve(ok());
  await firstRun;
  assert.equal(row(first).stage, 'waiting');
  assert.equal(row(first).wake, Date.now() / 1000 + 300);
  advance(120000);
  await work(db);
  assert.equal(sent().length, 1);
  db.post('reply:' + first, 'assistant', 'first answer');
  db.run("update messages set stage='done' where key=?", first);
  assert.equal(nextMessage(db).key, second);
  await work(db);
  assert.deepEqual(
    sent().map((e) => e.data.request_id),
    [first, second],
  );
  assert.deepEqual(
    JSON.parse(sent()[1].data.recent).map((m) => m.text),
    ['message ' + first, 'first answer'],
  );
});

test('an unconfirmed dispatch retries on the same ID and receipt, then closes once', async (t) => {
  const { db, post, sent, advance, replies, row } = setup(t, () => new Response('upstream', { status: 503 }));
  post();
  for (const [i, seconds] of [5, 15, 30, 60].entries()) {
    await work(db);
    const head = nextMessage(db);
    assert.equal(head.tries, i + 1);
    assert.equal(head.wake, Date.now() / 1000 + seconds);
    advance(seconds * 1000 - 1);
    await work(db);
    assert.equal(sent().length, i + 1);
    assert.deepEqual(replies(), []);
    advance(1);
  }
  await Promise.all([work(db), work(db)]);
  assert.equal(sent().length, 5);
  for (const body of sent()) assert.deepEqual(body, sent()[0]);
  assert.equal(sent()[0].eventId, 'evt_' + first);
  assert.equal(row(first).stage, 'closed');
  assert.deepEqual(replies(), ['failed:' + first]);
  assert.equal(nextMessage(db), undefined);
  assert.ok(!row('failed:' + first).text.includes('upstream'));
});

test('a provider recovery stops delivery retries and a waiting turn times out once after five minutes', async (t) => {
  const { db, post, mock, sent, advance, replies, row } = setup(t);
  post();
  mock.mock.mockImplementationOnce(() => {
    throw new Error('lost ACK');
  });
  await work(db);
  advance(5000);
  await work(db);
  assert.equal(row(first).stage, 'waiting');
  advance(299999);
  await work(db);
  assert.deepEqual(replies(), []);
  advance(1);
  await Promise.all([work(db), work(db)]);
  assert.equal(sent().length, 2);
  assert.equal(row(first).stage, 'closed');
  assert.deepEqual(replies(), ['timeout:' + first]);
});

test('a previously persisted side effect prevents delivery even on a fresh invocation', async (t) => {
  const { db, post, recorded, mock, advance, replies } = setup(t);
  post();
  recorded();
  await work(db);
  assert.equal(nextMessage(db).stage, 'waiting');
  advance(300000);
  await work(db);
  assert.deepEqual(replies(), ['timeout:' + first]);
  assert.equal(mock.mock.callCount(), 0);
});

test('a record committed while the acknowledgement was lost prevents a second dispatch', async (t) => {
  const dispatch = Promise.withResolvers();
  const { db, post, recorded, sent, advance, replies } = setup(t, () => dispatch.promise);
  post();
  const run = work(db);
  assert.equal(sent().length, 1);
  recorded();
  dispatch.reject(new Error('lost ACK'));
  await run;
  assert.equal(nextMessage(db).stage, 'waiting');
  advance(200000);
  await work(db);
  assert.equal(sent().length, 1);
  assert.deepEqual(replies(), []);
});

for (const acknowledged of [true, false]) {
  test('a reply racing a ' + (acknowledged ? 'successful' : 'failed') + ' webhook stays final', async (t) => {
    const dispatch = Promise.withResolvers();
    const { db, post, recorded, sent, advance, replies, row } = setup(t, () => dispatch.promise);
    post();
    const run = work(db);
    assert.equal(sent().length, 1);
    db.transaction(() => {
      recorded();
      db.post('reply:' + first, 'assistant', 'saved');
      db.run("update messages set stage='done' where key=?", first);
    });
    dispatch.resolve(acknowledged ? ok() : new Response('', { status: 500 }));
    await run;
    advance(301000);
    await work(db);
    assert.equal(row(first).stage, 'done');
    assert.equal(row(first).tries, 0);
    assert.deepEqual(replies(), ['reply:' + first]);
    assert.equal(sent().length, 1);
  });

  test(
    'a clear during a ' + (acknowledged ? 'successful' : 'failed') + ' webhook cannot reopen the old epoch',
    async (t) => {
      const dispatch = Promise.withResolvers();
      const { db, post, sent, advance, replies, row } = setup(t, () => dispatch.promise);
      post();
      const run = work(db);
      assert.equal(sent().length, 1);
      const reset = new Request('https://phone.example.test/api/reset', { method: 'POST' });
      await phone(db, {}, reset);
      dispatch.resolve(acknowledged ? ok() : new Response('', { status: 500 }));
      await run;
      advance(301000);
      await work(db);
      assert.equal(row(first).stage, 'closed');
      assert.equal(nextMessage(db), undefined);
      assert.deepEqual(replies(), []);
      assert.equal(sent().length, 1);
    },
  );
}

test('expired subscription is retried only after backoff with a valid replacement', async (t) => {
  const { db, post, advance, mock } = setup(t);
  post();
  db.run('update subscriptions set expires=?', Date.now() / 1000);
  await work(db);
  assert.equal(mock.mock.callCount(), 0);
  assert.equal(nextMessage(db).tries, 1);
  db.run('update subscriptions set expires=?', Date.now() / 1000 + 3600);
  await work(db);
  assert.equal(mock.mock.callCount(), 0);
  advance(5000);
  await work(db);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(nextMessage(db).stage, 'waiting');
});

test('the earliest pending turn, minute tick or explicit alarm wakes the object', (t) => {
  const { db, post, advance, replies } = setup(t);
  const start = Date.now();
  assert.equal(nextWake(db), start + 60000);
  advance(5000);
  db.run("insert into alarms values ('done',?,'delivered',1)", start / 1000);
  db.run("insert into alarms values ('one',?,'first',0)", start / 1000 + 10);
  db.run("insert into alarms values ('two',?,'second',0)", start / 1000 + 18);
  assert.equal(nextWake(db), start + 10000);
  dueJobs(db);
  assert.deepEqual(replies(), []);
  advance(5000);
  dueJobs(db);
  dueJobs(db);
  assert.deepEqual(replies(), ['alarm:one']);
  assert.equal(nextWake(db), start + 18000);
  advance(8000);
  dueJobs(db);
  assert.deepEqual(replies(), ['alarm:one', 'alarm:two']);
  assert.equal(nextWake(db), start + 60000);
  post();
  assert.equal(nextWake(db), Date.now() + 10);
  db.run('update messages set wake=? where key=?', start / 1000 + 45, first);
  assert.equal(nextWake(db), start + 45000);
});

test('failed alarm delivery rolls back every alarm in the transaction', (t) => {
  const { db, replies } = setup(t);
  db.run("insert into alarms values ('one',1,'first',0),('two',2,'second',0)");
  db.post('alarm:two', 'assistant', 'conflicting history');
  assert.throws(() => dueJobs(db), /request id reused/);
  assert.equal(db.one('select sum(sent) n from alarms').n, 0);
  assert.deepEqual(replies(), ['alarm:two']);
  assert.equal(db.get('minute'), null);
});

test('complete stale upload expiry never punches holes in a resumed voice note', async (t) => {
  const { db, mock, advance } = setup(t, () => Response.json({ text: 'resumed' }));
  const audio = Buffer.concat([Buffer.alloc(block, 1), Buffer.alloc(block, 2), Buffer.alloc(2400, 3)]);
  const upload = (key, pos) =>
    phone(
      db,
      { GROQ_API_KEY: 'test' },
      new Request('https://phone.example.test/api/voice', {
        method: 'POST',
        body: audio.subarray(pos, pos + block),
        headers: { 'x-request-id': key, 'x-upload-offset': pos, 'x-upload-size': audio.length },
      }),
    );
  await upload(first, 0);
  await upload(second, 0);
  advance(600000);
  await upload(first, block);
  advance(86000000);
  dueJobs(db);
  assert.deepEqual(db.all('select key,pos from chunks order by pos'), [
    { key: first, pos: 0 },
    { key: first, pos: block },
  ]);
  assert.equal((await upload(first, 2 * block)).status, 202);
  assert.equal(mock.mock.callCount(), 1);
  const file = mock.mock.calls[0].arguments[1].body.get('file');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio);
  assert.equal(db.one('select 1 from chunks'), undefined);
  assert.deepEqual(await (await upload(second, block)).json(), { offset: 0 });
});

test('minute jobs update only once while calendar changes and reminders remain independent', async (t) => {
  const body = [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT',
    'UID:daily',
    'SUMMARY:test',
    'DTSTART:20261219T123000',
    'DTEND:20261219T130000',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const { db, mock, advance, replies } = setup(t, () => new Response(body));
  await refresh(db, {});
  assert.equal(mock.mock.callCount(), 0);
  await refresh(db, {
    ICS_URLS: '["https://calendar.google.com/calendar/ical/1/basic.ics"]',
    ICS_NAMES: '["home"]',
  });
  assert.equal(db.get('calendar').events[0].name, 'home');
  db.set('reviews', { rev: 1, jobs: { daily: { time: '12:00', enabled: true } } });
  dueJobs(db);
  const eventId = 'event:daily@' + iso(Date.now() + 1800000);
  assert.deepEqual(replies(), [eventId]);
  assert.equal(db.get('review:daily'), day());
  assert.equal(db.all('select * from review_cache').length, 1);
  const minute = db.get('minute');
  db.run("insert into alarms values ('one',?,'urgent',0)", Date.now() / 1000 + 5);
  advance(5000);
  dueJobs(db);
  assert.equal(db.get('minute'), minute);
  assert.deepEqual(replies(), [eventId, 'alarm:one']);
  advance(60000);
  dueJobs(db);
  assert.equal(db.get('minute'), minute + 1);
  assert.deepEqual(replies(), [eventId, 'alarm:one']);
});
