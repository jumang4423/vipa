import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { digest, dump, now } from '../src/util.js';
import { readPolicy, fetchPolicy, envelope, requirePolicy } from '../src/policy.js';

const extract = (text) => text.split('Policy receipt: ').at(-1);

test('cloud rules are versioned from both documents, with an accurate storage location', () => {
  const { criteria, philosophy, revision } = readPolicy();
  assert.equal(revision, digest(dump({ criteria, philosophy })).slice(0, 16));
  assert.match(philosophy, /Cloudflare Durable Object/);
  assert.match(philosophy, /thinking stays at home/);
  assert.doesNotMatch(philosophy, /default Mac path/);
  assert.doesNotMatch(criteria, /the Mac/i);
  assert.match(criteria, /the VIPA server/i);
  assert.match(criteria, /Use the event timestamp in Japan/);
  const doc = fetchPolicy(database(), 'example');
  doc.philosophy = 'changed';
  assert.equal(readPolicy().philosophy, philosophy);
});

test('reading criteria authorizes only the same open phone request in the same epoch', () => {
  const db = database();
  db.post('one', 'user', 'text', 'dot');
  db.post('two', 'user', 'text', 'waiting');
  assert.throws(() => requirePolicy(db, 'one'), /criteria/);
  assert.deepEqual(fetchPolicy(db, 'one'), readPolicy());
  assert.equal(db.one('select token from policy_reads').token, digest('one'));
  requirePolicy(db, 'one');
  assert.throws(() => requirePolicy(db, 'two'), /criteria/);
  assert.throws(() => requirePolicy(db, 'one', true), /phone request/);
  db.run("update messages set stage='waiting' where key='one'");
  requirePolicy(db, 'one');
  db.run("update messages set stage='done' where key='one'");
  assert.throws(() => requirePolicy(db, 'one'), /open phone request/);
  fetchPolicy(db, 'two');
  db.set('epoch', 2);
  assert.throws(() => requirePolicy(db, 'two'), /open phone request/);
  assert.throws(() => requirePolicy(db, 'two', true), /phone request/);
});

test('expired, superseded and early policy reads are refused', () => {
  const db = database();
  db.post('one', 'user', 'text', 'waiting');
  fetchPolicy(db, 'one');
  db.run('update policy_reads set started=started-5');
  assert.throws(() => requirePolicy(db, 'one'), /open phone request/);
  fetchPolicy(db, 'one');
  db.run("update policy_reads set revision='changed'");
  assert.throws(() => requirePolicy(db, 'one'), /criteria/);
  fetchPolicy(db, 'one');
  db.run('update policy_reads set expires=?', now() / 1000);
  assert.throws(() => requirePolicy(db, 'one'), /criteria/);
  fetchPolicy(db, 'scheduled');
  requirePolicy(db, 'scheduled', true);
  assert.throws(() => requirePolicy(db, 'scheduled'), /open phone request/);
  assert.equal(db.one('select count(*) n from policy_reads').n, 1);
});

test('an inline receipt proves the exact document revision and request, never a notice', () => {
  const db = database();
  db.post('one', 'user', 'food', 'dot');
  db.post('two', 'user', 'food', 'dot');
  const first = envelope(db, 'one');
  const receipt = extract(first);
  assert.match(receipt, /^[0-9a-f]{24}$/);
  assert.equal(
    first,
    [readPolicy().criteria, readPolicy().philosophy, 'Policy receipt: ' + receipt].join('\n\n'),
  );
  const row = db.one('select * from event_policy');
  assert.equal(row.token, digest('one'));
  assert.equal(envelope(db, 'one'), first);
  assert.equal(db.one('select expires from event_policy').expires, row.expires);
  assert.throws(() => requirePolicy(db, 'one'), /criteria/);
  assert.throws(() => requirePolicy(db, 'one', true, receipt), /criteria/);
  assert.throws(() => requirePolicy(db, 'two', false, receipt), /receipt/);
  assert.throws(() => requirePolicy(db, 'one', false, 'bad'), /receipt/);
  requirePolicy(db, 'one', false, receipt);
  db.run("update event_policy set revision='changed'");
  assert.throws(() => requirePolicy(db, 'one', false, receipt), /receipt/);
  const next = extract(envelope(db, 'one'));
  assert.notEqual(next, receipt);
  db.run('update event_policy set expires=0');
  assert.throws(() => requirePolicy(db, 'one', false, next), /receipt/);
  fetchPolicy(db, 'one');
  requirePolicy(db, 'one');
  assert.throws(() => requirePolicy(db, 'one', false, ''), /receipt/);
  const renewed = extract(envelope(db, 'one'));
  db.run("update messages set stage='done'");
  assert.throws(() => requirePolicy(db, 'one', false, renewed), /receipt/);
});
