import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { phone } from '../src/phone.js';
import { callTool } from '../src/mcp.js';
import { owner, status } from '../src/owner.js';
import { dueJobs } from '../src/jobs.js';
import { nextMessage } from '../src/messages.js';

const id = crypto.randomUUID();
const request = (db, path, text, key = id) =>
  phone(
    db,
    {},
    new Request('https://phone.test/api/' + path, {
      method: text ? 'POST' : 'GET',
      headers: { 'x-request-id': key },
      body: text && JSON.stringify({ text }),
    }),
    async () => false,
  );
const get = async (db, path) => (await request(db, path)).json();

test('Cloud shutdown waits only for unanswered, unexpired SOS requests', async () => {
  const db = database();
  const stop = () => owner(db, {}, new Request('https://phone.test/owner/stop', { method: 'POST' }));
  db.set('active', true);
  db.run('INSERT INTO sos_requests(key,hash,ts) VALUES(?,?,?)', 'sos-one', 'hash', Date.now());
  await assert.rejects(stop(), { status: 409 });
  assert.equal(db.get('active'), true);
  db.run('UPDATE sos_requests SET answer=?', 'done');
  assert.equal((await stop()).status, 200);
  db.set('active', true);
  db.run('UPDATE sos_requests SET answer=NULL,ts=?', Date.now() - 360000);
  assert.equal((await stop()).status, 200);
  assert.equal(db.get('active'), false);
});

test('SOS replies are scoped to one request and never appear in chat or wake the inbox', async (t) => {
  const db = database();
  db.run(
    'INSERT INTO subscriptions VALUES(?,?,?,?)',
    'mock',
    'https://callback.chatgpt.com/events',
    'whsec_' + 'a'.repeat(32),
    Date.now() / 1000 + 1000,
  );
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    sent.push(JSON.parse(init.body).data);
    return new Response('ok');
  });
  db.post('a', 'assistant', 'ordinary');
  const before = await get(db, 'thread');
  const prompt = 'SOS｜test';
  assert.equal((await request(db, 'sos', prompt)).status, 202);
  await request(db, 'sos', prompt);
  assert.equal(sent.length, 1);
  await assert.rejects(request(db, 'sos', prompt + '2'), { status: 409 });
  await assert.rejects(request(db, 'in', 'SOS｜本人が話せないとき'), { status: 409 });
  await assert.rejects(request(db, 'sos', undefined, crypto.randomUUID()), { status: 404 });
  assert.deepEqual(await get(db, 'sos'), { answer: null });
  assert.deepEqual(await get(db, 'thread'), before);
  assert.equal(nextMessage(db), undefined);
  assert.equal(status(db, {}).pendingSos, true);
  const { request_id, policy } = sent[0];
  const args = { request_id, policy_receipt: policy.split('Policy receipt: ').at(-1), text: 'private' };
  await assert.rejects(callTool(db, {}, 'vipa_reply', { ...args, policy_receipt: 'wrong' }));
  await callTool(db, {}, 'vipa_reply', args);
  await assert.rejects(callTool(db, {}, 'vipa_reply', args));
  assert.deepEqual(await get(db, 'sos'), { answer: 'private' });
  assert.equal(status(db, {}).pendingSos, false);
  assert.deepEqual(await get(db, 'thread'), before);
  assert.deepEqual((await get(db, 'wait?since=1')).messages, []);
  assert.deepEqual((await get(db, 'out?since=1')).messages, []);
  assert.equal(db.one('SELECT count(*) n FROM messages').n, 1);
  db.run('UPDATE sos_requests SET ts=0');
  await assert.rejects(get(db, 'sos'), { status: 410 });
  dueJobs(db);
  assert.equal(db.one('SELECT count(*) n FROM sos_requests').n, 0);
});

test('SOS delivery failures do not enqueue chat messages', async () => {
  const db = database();
  await assert.rejects(request(db, 'sos', 'SOS｜test'), { status: 503 });
  assert.equal(db.one('SELECT count(*) n FROM messages').n, 0);
  assert.equal(db.one('SELECT count(*) n FROM sos_requests').n, 0);
});
