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

test('post-clear backup retains history privately and restores current thread without credentials', async () => {
  const data = source();
  assert.deepEqual(data.state, { epoch: 2, routine: { items: [] } });
  assert.deepEqual(data.photos, [[1, '/9j/2Q==']]);
  assert.ok(!JSON.stringify(data).includes('private'));
  const db = database();
  restore(db, data);
  assert.deepEqual(snapshot(db), data);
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
