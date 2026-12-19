import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { approveTasks, readTasks, tasksSync } from '../src/tasks-sync.js';
import { digest, iso, now } from '../src/util.js';

const minute = 60_000;
const secret = () => crypto.randomUUID() + crypto.randomUUID();
const token = secret();
const unavailable = { status: 'unavailable' };
const sample = [
  { title: '最初', due: null },
  { title: '別件', due: '2028-02-29', deadline: '2028-03-01' },
];

function request(path, key = token, body = {}, method = 'POST') {
  return new Request('https://example.test/tasks/' + path, {
    method,
    headers: key ? { authorization: 'Bearer ' + key } : {},
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}
async function register(db, key) {
  return (await tasksSync(db, request('register', key))).json();
}
async function push(db, body, key) {
  return (await tasksSync(db, request('push', key, body))).json();
}
async function paired() {
  const db = database();
  db.set('tasksPairUntil', now() + 10 * minute);
  const { code } = await register(db);
  assert.equal(approveTasks(db, code), true);
  return db;
}

test('only POST requests with two consecutive v4 UUIDs can request pairing during an owner window', async () => {
  const db = database();
  await assert.rejects(register(db), { status: 403 });
  db.set('tasksPairUntil', now() + minute);
  await assert.rejects(tasksSync(db, request('other')), { status: 404 });
  await assert.rejects(tasksSync(db, request('register', token, {}, 'GET')), { status: 405 });
  for (const bad of [
    '',
    token.slice(0, 36),
    token + 'x',
    token.replaceAll('-', ''),
    'a'.repeat(72),
    token.slice(0, 14) + '3' + token.slice(15),
    token.slice(0, 55) + '0' + token.slice(56),
  ]) {
    await assert.rejects(register(db, bad), { status: 401 });
  }
  assert.deepEqual(db.all('select * from oauth'), []);
  const { code } = await register(db);
  assert.deepEqual({ code }, { code: digest(token).slice(0, 12) });
  assert.deepEqual(await register(db), { code });
  assert.equal(db.get('tasksKey'), null);
  const rows = db.all('select * from oauth');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].data, digest(token));
  assert.ok(!JSON.stringify(rows).includes(token));
  await assert.rejects(push(db, { as_of: iso(), open: sample }), { status: 401 });
  for (const bad of [null, [code], '*', code + '0', digest(secret()).slice(0, 12)]) {
    assert.throws(() => approveTasks(db, bad), { status: 400 });
  }
  assert.deepEqual(readTasks(db), unavailable);
});

test('approval binds a single digest, closes the window and leaves unrelated OAuth records alone', async () => {
  const db = database();
  const other = secret();
  db.set('tasksPairUntil', now() + 10 * minute);
  db.run('insert into oauth values(?,?,?)', 'access:test', '{}', now() / 1000 + 1000);
  const { code } = await register(db);
  const alt = await register(db, other);
  approveTasks(db, code);
  assert.equal(db.get('tasksKey'), digest(token));
  assert.equal(db.get('tasksPairUntil'), 0);
  assert.deepEqual(db.all('select key from oauth'), [{ key: 'access:test' }]);
  assert.deepEqual(await register(db), { paired: true });
  assert.throws(() => approveTasks(db, code), { status: 403 });
  db.set('tasksPairUntil', now() + minute);
  assert.throws(() => approveTasks(db, alt.code), { status: 403 });
  await assert.rejects(register(db, other), { status: 403 });
  await assert.rejects(push(db, { as_of: iso(), open: [] }, other), { status: 401 });
  assert.equal(db.get('tasksSnapshot'), null);
  assert.ok(!JSON.stringify(db.all('select * from state')).includes(token));
});

test('pending codes expire at the earlier of ten minutes and the owner window, even on retries', async (t) => {
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  for (const duration of [2, 20]) {
    const db = database();
    db.set('tasksPairUntil', at + duration * minute);
    const { code } = await register(db);
    at += Math.min(10, duration) * minute - 1;
    assert.deepEqual(await register(db), { code });
    at++;
    db.set('tasksPairUntil', at + minute);
    assert.throws(() => approveTasks(db, code), { status: 400 });
    assert.equal(db.get('tasksKey'), null);
  }
});

test('new snapshots replace all previous items, allow an empty list and reject conflicting or regressive timestamps', async (t) => {
  const at = Date.now();
  t.mock.method(Date, 'now', () => at);
  const db = await paired();
  const data = { as_of: new Date(at).toISOString(), open: sample };
  assert.deepEqual(await push(db, data), { ok: true });
  assert.deepEqual(await push(db, data), { ok: true });
  assert.deepEqual(readTasks(db), data);
  await assert.rejects(push(db, { as_of: iso(at - 1), open: [] }), { status: 409 });
  await assert.rejects(push(db, { as_of: iso(at), open: [] }), { status: 409 });
  assert.deepEqual(readTasks(db), data);
  const empty = { as_of: iso(at + 1), open: [] };
  assert.deepEqual(await push(db, empty), { ok: true });
  assert.deepEqual(readTasks(db), empty);
  assert.ok(!JSON.stringify(db.all('select * from state')).includes('最初'));
});

test('accepts a five-minute clock skew and expires after fifteen minutes from observation', async (t) => {
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  const db = await paired();
  for (const delta of [-5 * minute - 1, 5 * minute + 1]) {
    await assert.rejects(push(db, { as_of: iso(at + delta), open: [] }), { status: 400 });
  }
  await push(db, { as_of: iso(at - 5 * minute), open: [] });
  const latest = { as_of: iso(at + 5 * minute), open: sample };
  await push(db, latest);
  assert.deepEqual(readTasks(db), latest);
  at += 20 * minute;
  assert.deepEqual(readTasks(db), latest);
  at++;
  assert.deepEqual(readTasks(db), unavailable);
});

test('reject malformed timestamps, unexpected properties or invalid task dates without replacing good data', async () => {
  const db = await paired();
  const as_of = iso();
  const data = { as_of, open: [{ title: '🌊'.repeat(350), due: null }] };
  await push(db, data);
  const bad = [
    null,
    [],
    { as_of },
    { open: [] },
    { as_of, open: {} },
    { ...data, notes: 'private' },
    { ...data, as_of: now() },
    { ...data, as_of: as_of.slice(0, 19) },
    { ...data, as_of: '2027-02-29T00:00:00Z' },
  ];
  for (const item of [
    null,
    {},
    { title: 'a' },
    { title: 1, due: null },
    { title: 'b', due: '2027-02-29' },
    { title: 'c', due: as_of },
    { title: 'd', due: null, deadline: null },
    { ...sample[0], deadline: '2026-04-31' },
    { ...sample[0], notes: 'private' },
    { title: '🌊'.repeat(351), due: null },
  ]) {
    bad.push({ as_of, open: [sample[0], item] });
  }
  for (const body of bad) await assert.rejects(push(db, body), { status: 400 });
  const malformed = request('push');
  malformed.json = async () => {
    throw new SyntaxError();
  };
  await assert.rejects(tasksSync(db, malformed), { status: 400 });
  assert.deepEqual(readTasks(db), data);
});

test('revocation while a push is reading the body prevents the write and leaves no visible stale list', async () => {
  const db = await paired();
  await push(db, { as_of: iso(now() - 1000), open: sample });
  const incoming = request('push', token, { as_of: iso(), open: [] });
  const pending = tasksSync(db, incoming);
  db.set('tasksKey', null);
  await assert.rejects(pending, { status: 401 });
  assert.deepEqual(readTasks(db), unavailable);
  db.set('tasksPairUntil', now() + minute);
  approveTasks(db, (await register(db, secret())).code);
  assert.equal(db.get('tasksSnapshot'), null);
});
