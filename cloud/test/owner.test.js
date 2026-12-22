import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { restore, snapshot } from '../src/owner.js';
import { phone } from '../src/phone.js';

function source() {
  const db = database();
  db.set('routine', { items: [] });
  db.set('tasksKey', 'private');
  db.set('tasksSnapshot', { open: [] });
  db.set('ical:0', 'personal calendar feed');
  db.run("insert into oauth values('test','private',1)");
  db.run("insert into subscriptions values('a','b','c',1)");
  const earlier = db.post('earlier-id', 'user', 'cleared', 'closed');
  db.run('insert into photos values(?,?)', earlier, new Uint8Array([255, 216, 255, 217]));
  db.set('epoch', 2);
  db.post('now', 'assistant', 'visible');
  return snapshot(db);
}

test('legacy restore purges previous epochs and preserves retries across a second restore', async () => {
  const data = source();
  assert.deepEqual(data.state, { epoch: 2, routine: { items: [] } });
  assert.deepEqual(data.photos, [[1, '/9j/2Q==']]);
  assert.ok(!JSON.stringify(data).includes('private'));
  const db = database();
  restore(db, data);
  const clean = snapshot(db);
  assert.deepEqual(clean.messages, data.messages.slice(1));
  assert.deepEqual(clean.photos, []);
  assert.equal(clean.cleared.length, 1);
  assert.ok(!JSON.stringify(clean).includes('earlier-id'));
  const copy = database();
  restore(copy, clean);
  assert.deepEqual(snapshot(copy), clean);
  assert.equal(copy.post('earlier-id', 'user', 'retry'), 1);
  assert.deepEqual(snapshot(copy), clean);
  assert.throws(() => restore(db, data));
  const get = (path) => phone(db, {}, new Request('https://example.test/api/' + path));
  const { messages } = await (await get('thread')).json();
  assert.deepEqual(
    messages.map((m) => m.text),
    ['visible'],
  );
  await assert.rejects(get('photo/earlier-id'), { status: 404 });
  assert.equal(db.post('next', 'user', 'after restore'), 3);
});

test('migration rejects an unfinished or future thread and rolls back late SQL errors', () => {
  const db = database();
  for (const epoch of [0, 3, -1, 1.5]) {
    const data = source();
    data.messages[0][2] = epoch;
    assert.throws(() => restore(db, data), { status: 409 });
  }
  const data = source();
  data.messages[0][6] = 'waiting';
  assert.throws(() => restore(db, data), { status: 409 });
  data.messages[0][6] = 'closed';
  data.notices = [
    ['same', 1],
    ['same', 2],
  ];
  assert.throws(() => restore(db, data));
  assert.equal(db.get('installed'), null);
  assert.equal(db.epoch(), 1);
  assert.equal(snapshot(db).messages.length, 0);
  restore(db, source());
});

test('upgrade purges only earlier epochs and survives eviction and export', async () => {
  const { setup } = await import('../src/db.js');
  const { digest } = await import('../src/util.js');
  const db = database();
  db.set('routine', { items: [] });
  db.set('taskJob', { chat: true, id: 'work' });
  db.run("insert into sos_requests values('sos-live','hash',1,'answer')");
  db.run("insert into review_cache values('daily','2026-01-01','body')");
  for (let i = 1; i <= 200; i++) {
    db.set('epoch', i);
    const key = 'upload-' + i;
    const seq = db.post(key, 'user', 'message ' + i);
    db.run('insert into photos values(?,?)', seq, new Uint8Array([i]));
    db.run('insert into photo_sources values(?,?,?)', seq, key, 'overlay ' + i);
    db.run('insert into event_policy values(?,?,?,?)', digest(key), 'rev', 'proof', 1);
  }
  const current = snapshot(db);
  const live = setup(db.storage);
  const clean = snapshot(live);
  for (const table of ['messages','photos','photo_sources'])
    assert.deepEqual(clean[table], current[table].slice(-1));
  assert.equal(clean.cleared.length, 199);
  assert.deepEqual(snapshot(setup(db.storage)), clean);
  assert.equal(live.one('select count(*) n from event_policy').n, 1);
  assert.equal(live.one('select token from event_policy').token, digest('upload-200'));
  assert.equal(live.one('select answer from sos_requests').answer, 'answer');
  assert.equal(live.one('select body from review_cache').body, 'body');
  assert.equal(live.get('taskJob').id, 'work');
});
