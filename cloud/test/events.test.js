import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { database } from './helper.js';
import { events, deliver, replyGuide } from '../src/events.js';
import { requirePolicy } from '../src/policy.js';
import { now } from '../src/util.js';

const name = 'vipa.message.received';
const url = 'https://callback.chatgpt.com/events?a=1';
const secret = () => 'whsec_' + randomBytes(32).toString('base64');
const options = () => ({ name, arguments: {}, delivery: { mode: 'webhook', url, secret: secret() } });
const subscribe = (db, params) => events(db, 'events/subscribe', params);
const verify = (_, init) => Response.json({ challenge: JSON.parse(init.body).challenge });

function post(db, key, text = 'ごはん', jpeg = false) {
  const seq = db.post(key, 'user', text, 'dot');
  if (jpeg) db.run('insert into photos(seq,jpeg) values(?,?)', seq, Buffer.from('fake JPEG'));
  return db.one('select * from messages where seq=?', seq);
}

function signed(call, params, id) {
  const [target, { body, headers, method, redirect }] = call.arguments;
  assert.equal(target, params.delivery.url);
  assert.equal(method, 'POST');
  assert.equal(redirect, 'error');
  const h = new Headers(headers);
  assert.equal(h.get('x-mcp-subscription-id'), id);
  const timestamp = h.get('webhook-timestamp');
  const msgId = h.get('webhook-id');
  assert.match(timestamp, /^\d+$/);
  assert.ok(Math.abs(Number(timestamp) - now() / 1000) < 30);
  const sig = createHmac('sha256', Buffer.from(params.delivery.secret.slice(6), 'base64'))
    .update([msgId, timestamp, body].join('.'))
    .digest('base64');
  assert.equal(h.get('webhook-signature'), 'v1,' + sig);
  const obj = JSON.parse(body);
  if (obj.eventId) assert.equal(obj.eventId, msgId);
  else assert.match(msgId, /^[a-f0-9]{32}$/);
  return obj;
}

test('event inventory, verification, bounded retry cache and renewal after key rotation', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const listed = await events(db, 'events/list');
  assert.equal(listed.events.length, 1);
  assert.equal(listed.events[0].name, name);
  assert.deepEqual(listed.events[0].delivery, ['webhook']);
  const params = options();
  const first = await subscribe(db, params);
  assert.ok(!JSON.stringify(first).includes(params.delivery.secret));
  assert.ok(Date.parse(first.refreshBefore) > now() + 6 * 86400000);
  const check = signed(mock.mock.calls[0], params, first.id);
  assert.equal(check.type, 'verification');
  assert.match(check.challenge, /^[a-zA-Z0-9_-]{43}$/);
  assert.deepEqual(await subscribe(db, params), first);
  assert.equal(mock.mock.callCount(), 1);
  db.run('update subscriptions set expires=expires-601');
  assert.equal((await subscribe(db, params)).id, first.id);
  assert.notEqual(signed(mock.mock.calls[1], params, first.id).challenge, check.challenge);
  const second = await subscribe(db, options());
  assert.notEqual(second.id, first.id);
  await events(db, 'events/unsubscribe', { subscriptionId: first.id });
  assert.equal(db.one('select id from subscriptions').id, second.id);
  await events(db, 'events/unsubscribe', second);
  assert.equal(db.one('select id from subscriptions'), undefined);
  await assert.rejects(events(db, 'events/unknown'), /Unsupported/);
});

test('callbacks, secrets and filters are checked before sending a challenge', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const params = options();
  for (const candidate of [
    'http://callback.chatgpt.com/',
    'https://user@callback.chatgpt.com/',
    'https://callback.chatgpt.com@other.test/',
    'https://other.test/?callback.chatgpt.com',
    'https://callback.chatgpt.com.other.test',
    'https://callback.chatgpt.com:123/',
    'https://callback.chatgpt.com/#x',
    'https://127.0.0.1',
    'https://[::1]',
    'https://example.com\\@callback.openai.com',
    'https://notopenai.com/',
    'https://callback.openai.com\n/other',
    'https://callback.openai.com.:443/',
    {},
    null,
  ]) {
    await assert.rejects(
      subscribe(db, { ...params, delivery: { ...params.delivery, url: candidate } }),
      /host/,
    );
  }
  for (const value of [null, 'whsec_test', params.delivery.secret.slice(6), 'whsec_' + 'A'.repeat(88)]) {
    await assert.rejects(
      subscribe(db, { ...params, delivery: { ...params.delivery, secret: value } }),
      /key/,
    );
  }
  for (const patch of [{ name: 'other' }, { arguments: [] }, { arguments: { x: 1 } }, { delivery: {} }]) {
    await assert.rejects(subscribe(db, { ...params, ...patch }), /filter/);
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.equal(db.one('select id from subscriptions'), undefined);
});

test('failed and oversized challenges cannot replace a verified subscription or reveal a response', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const active = await subscribe(db, options());
  for (const failure of [
    () => new Response('private response'),
    () => new Response(null, { status: 204 }),
    () => Response.json({ challenge: 'wrong' }),
    () => Response.redirect('https://other.test/'),
    () => {
      throw new Error('private callback URL');
    },
    (_, init) => Response.json({ ...JSON.parse(init.body), padding: ' '.repeat(8192) }),
    (_, init) => Response.json(JSON.parse(init.body), { status: 401 }),
  ]) {
    mock.mock.mockImplementationOnce(failure);
    await assert.rejects(subscribe(db, options()), { message: 'Callback verification failed' });
    assert.equal(db.one('select id from subscriptions').id, active.id);
  }
});

test('a delayed challenge cannot undo a disconnect or overwrite a newer registration', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const first = await subscribe(db, options());
  mock.mock.mockImplementationOnce(async (...args) => {
    await events(db, 'events/unsubscribe', first);
    return verify(...args);
  });
  await assert.rejects(subscribe(db, options()), /Subscription changed/);
  assert.equal(db.one('select id from subscriptions'), undefined);
  let newer;
  mock.mock.mockImplementationOnce(async (...args) => {
    newer = await subscribe(db, options());
    return verify(...args);
  });
  await assert.rejects(subscribe(db, options()), /Subscription changed/);
  assert.equal(db.one('select id from subscriptions').id, newer.id);
});

test('retrying a signed event keeps the original time, request, reply context and receipt', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const params = options();
  params.delivery.url = 'https://callback.openai.com:443/webhook';
  const sub = await subscribe(db, params);
  mock.mock.mockImplementation(() => new Response(null, { status: 204 }));
  post(db, 'one', '朝'.repeat(900));
  const queued = now() - 1800000;
  const message = post(db, queued + '-' + crypto.randomUUID());
  post(db, 'three', 'later request');
  db.post('notice', 'assistant', 'unrelated notice');
  db.post('reply:one', 'assistant', 'prior answer');
  await deliver(db, message);
  await deliver(db, message);
  const event = signed(mock.mock.calls[1], params, sub.id);
  assert.deepEqual(signed(mock.mock.calls[2], params, sub.id), event);
  assert.equal(event.eventId, 'evt_' + message.key);
  assert.equal(event.name, name);
  assert.equal(Date.parse(event.timestamp), queued);
  assert.equal(event.data.request_id, message.key);
  assert.equal(event.data.text, message.text);
  assert.deepEqual(JSON.parse(event.data.recent), [
    { role: 'user', text: '朝'.repeat(500) },
    { role: 'assistant', text: 'prior answer' },
  ]);
  requirePolicy(db, message.key, false, event.data.policy.split('Policy receipt: ').at(-1));
});

test('photo events keep JPEGs off the webhook and expose only uploads from the current thread', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  await subscribe(db, options());
  const original = post(db, 'upload', '昨日', true);
  await deliver(db, original);
  const first = JSON.parse(mock.mock.calls[1].arguments[1].body).data;
  assert.match(first.text, /vipa_criteria/);
  assert.ok(first.text.endsWith('昨日'));
  assert.equal(first.policy, undefined);
  assert.doesNotMatch(JSON.stringify(first), /fake JPEG/);
  const seq = db.post('reply:upload', 'assistant', 'Preview');
  db.run('insert into photos(seq,jpeg) values(?,?)', seq, Buffer.from('preview'));
  db.run('insert into photo_sources values(?,?,?)', seq, original.key, 'one');
  const next = post(db, 'text');
  post(db, 'future', 'after', true);
  await deliver(db, next);
  const { policy, recent } = JSON.parse(mock.mock.calls[2].arguments[1].body).data;
  assert.match(policy, /\[\[story:/);
  assert.match(policy, /Latest phone upload ID: upload/);
  assert.equal(JSON.parse(recent)[0].photo_id, 'upload');
  assert.equal(JSON.parse(recent)[1].source_photo_id, 'upload');
  assert.equal(JSON.parse(recent)[1].overlay, 'one');
  for (let i = 0; i < 8; i++) post(db, 'another' + i);
  const latest = post(db, 'last');
  assert.match(replyGuide(db, latest.key), /Latest phone upload ID: future/);
  await deliver(db, latest);
  assert.equal(JSON.parse(JSON.parse(mock.mock.calls[3].arguments[1].body).data.recent).length, 6);
  await deliver(db, post(db, 'ping', 'VIPA ping'));
  const ping = JSON.parse(mock.mock.calls[4].arguments[1].body).data;
  assert.equal(ping.recent, '[]');
  assert.doesNotMatch(ping.policy, /Latest phone upload ID/);
  db.set('epoch', 2);
  assert.equal(replyGuide(db, latest.key), '');
  assert.equal(replyGuide(db, post(db, 'clean').key), '');
});

test('delivery rechecks active subscription, current epoch, stage and destination', async (t) => {
  const db = database();
  const mock = t.mock.method(globalThis, 'fetch', verify);
  const message = post(db, 'message');
  await assert.rejects(deliver(db, message), /subscription/);
  await subscribe(db, options());
  db.set('inline_policy', false);
  await deliver(db, message);
  assert.equal(JSON.parse(mock.mock.calls[1].arguments[1].body).data.policy, undefined);
  mock.mock.mockImplementationOnce(() => new Response('private', { status: 500 }));
  await assert.rejects(deliver(db, message), { message: 'Event delivery failed' });
  db.run("update subscriptions set url='http://example.test/'");
  await assert.rejects(deliver(db, message), /host/);
  db.run('update subscriptions set expires=0');
  await assert.rejects(deliver(db, message), /subscription/);
  db.run("update messages set stage='closed'");
  await deliver(db, message);
  const later = post(db, 'later');
  db.set('epoch', 2);
  await deliver(db, later);
  assert.equal(mock.mock.callCount(), 3);
});
