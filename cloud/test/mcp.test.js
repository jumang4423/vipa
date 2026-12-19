import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import jpeg from 'jpeg-js';
import { database } from './helper.js';
import { callTool, mcp } from '../src/mcp.js';
import { dueJobs } from '../src/jobs.js';
import { restore, snapshot } from '../src/owner.js';
import { phone, submit } from '../src/phone.js';
import { envelope } from '../src/policy.js';
import { day, digest, iso, now, shift } from '../src/util.js';

const env = { ORIGIN: 'https://private.test' };
const access = 'synthetic-token';
const raw = '朝ごはんにバナナを食べました。';
const meal = {
  kind: 'meal',
  text: 'バナナ',
  kcal: 90,
  estimated: ['kcal'],
  fields: { type: 'breakfast', items: ['バナナ'] },
};
const change = {
  reason: 'plan_changed',
  text: '集合時刻が変更されました。',
  evidence: 'updated appointment',
};

function setup(t, clock = () => Date.parse('2026-12-19T12:00:00+09:00')) {
  t.mock.method(Date, 'now', clock);
  const db = database();
  db.set('active', true);
  db.run('insert into oauth values(?,?,?)', 'access:' + digest(access), '"owner"', now() / 1000 + 3600);
  function request(body, token = access) {
    return mcp(
      db,
      env,
      new Request(env.ORIGIN + '/mcp', {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: token ? { Authorization: 'Bearer ' + token } : {},
      }),
    );
  }
  let seq = 0;
  async function rpc(method, params = {}) {
    const id = ++seq;
    const response = await request({ jsonrpc: '2.0', id, method, params });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.id, id);
    return body;
  }
  async function blocks(name, args = {}) {
    const { result } = await rpc('tools/call', { name: 'vipa_' + name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return result.content;
  }
  const call = async (name, args) => JSON.parse((await blocks(name, args))[0].text);
  const read = (request_id) => call('criteria', { request_id });
  const receipt = (key) => envelope(db, key).split('Policy receipt: ').at(-1);
  const reset = () => phone(db, env, new Request(env.ORIGIN + '/api/reset', { method: 'POST' }));
  return { db, request, rpc, blocks, call, read, receipt, reset };
}

test('MCP authenticates before parsing, rejects malformed envelopes and ignores notifications', async (t) => {
  const { db, request, rpc } = setup(t);
  for (const token of ['', 'wrong']) {
    const result = await request('{', token);
    assert.equal(result.status, 401);
    assert.equal(
      result.headers.get('WWW-Authenticate'),
      'Bearer resource_metadata="' + env.ORIGIN + '/.well-known/oauth-protected-resource/mcp", scope="vipa"',
    );
  }
  assert.equal((await (await request('{')).json()).error.code, -32700);
  for (const bad of [{ jsonrpc: '1.0' }, { method: 7 }, { params: [] }, { params: null }, { id: {} }]) {
    const result = await (await request({ jsonrpc: '2.0', method: 'ping', id: 'a', ...bad })).json();
    assert.equal(result.error.code, -32600);
    assert.equal(result.id, null);
  }
  const notification = await request({
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name: 'vipa_criteria', arguments: { request_id: 'untrusted' } },
  });
  assert.equal(notification.status, 202);
  assert.equal(db.one('select count(*) n from policy_reads').n, 0);
  assert.equal((await rpc('unsupported')).error.code, -32601);
  db.run('update oauth set expires=0');
  assert.equal((await request({ jsonrpc: '2.0', method: 'ping', id: 0 })).status, 401);
});

test('MCP advertises and negotiates the full VIPA tool and event surface', async (t) => {
  const { rpc } = setup(t);
  assert.deepEqual((await rpc('ping')).result, {});
  for (const version of ['2025-03-26', '2025-06-18', '2025-11-25', 'unknown']) {
    const { result } = await rpc('initialize', { protocolVersion: version });
    assert.equal(result.protocolVersion, version === 'unknown' ? '2025-11-25' : version);
    assert.deepEqual(result.capabilities, { tools: {}, events: {} });
    assert.equal(result.serverInfo.name, 'VIPA');
  }
  const { tools } = (await rpc('tools/list')).result;
  const expected = [
    'chat_record',
    'criteria',
    'day',
    'history',
    'notify',
    'photo',
    'record',
    'reply',
    'review',
    'routine',
    'schedule',
    'set_review',
    'sync_schedule',
    'task',
  ];
  assert.deepEqual(
    tools.map((x) => x.name).sort(),
    expected.map((x) => 'vipa_' + x),
  );
  assert.ok(tools.every((x) => x.inputSchema.additionalProperties === false));
  assert.equal(tools.find((x) => x.name === 'vipa_day').annotations.readOnlyHint, true);
  assert.equal(tools.find((x) => x.name === 'vipa_record').annotations.destructiveHint, true);
  const [{ name }] = (await rpc('events/list')).result.events;
  assert.equal(name, 'vipa.message.received');
  const delivery = {
    mode: 'webhook',
    url: 'https://callback.openai.com/events',
    secret: 'whsec_' + randomBytes(32).toString('base64'),
  };
  const mock = t.mock.method(globalThis, 'fetch', () => Response.json({ challenge: 'wrong' }));
  const failed = await rpc('events/subscribe', { name, delivery });
  assert.equal(failed.error.code, -32015);
  assert.equal(failed.error.data.reason, 'challenge_failed');
  assert.ok(!JSON.stringify(failed).includes(delivery.secret));
  mock.mock.mockImplementation((_, init) => Response.json({ challenge: JSON.parse(init.body).challenge }));
  const { result } = await rpc('events/subscribe', { name, delivery });
  assert.match(result.id, /^sub_/);
  assert.deepEqual((await rpc('events/unsubscribe', { id: result.id })).result, {});
});

test('tool errors do not reflect private arguments, unknown tools or malformed requests', async (t) => {
  const { db, rpc } = setup(t);
  const privateText = 'private observation to withhold';
  for (const [name, args] of [
    ['vipa_notify', { text: privateText }],
    ['vipa_reply', { request_id: 'one', text: '  ' }],
    ['vipa_history', { days: 46 }],
    ['vipa_day', { date: '2026-02-30' }],
    ['vipa_criteria', { request_id: privateText }],
    ['vipa_day', { extra: privateText }],
    ['vipa_record', { request_id: 'ID', add: [{ ...meal, kcal: '90' }] }],
    ['vipa_reply', null],
    ['toString', {}],
    ['__proto__', {}],
    [privateText, {}],
  ]) {
    const { result } = await rpc('tools/call', { name, arguments: args });
    assert.equal(result.isError, true);
    assert.ok(!JSON.stringify(result).includes(privateText));
  }
  assert.equal(db.one('select count(*) n from messages').n, 0);
  assert.equal(db.one('select count(*) n from policy_reads').n, 0);
});

test('a record batch, reminders, operation receipt and confirmation commit or roll back together', async (t) => {
  const { db, call, receipt } = setup(t);
  const request_id = 'queued-meal';
  submit(db, request_id, raw);
  const policy_receipt = receipt(request_id);
  const action = {
    request_id,
    policy_receipt,
    add: [meal],
    reply: '約90 kcal',
    remind: [{ at: iso(now() + 600_000), text: '確認' }],
  };
  await assert.rejects(call('record', { ...action, policy_receipt: 'a'.repeat(24) }));
  await assert.rejects(call('record', { ...action, delete: [{ id: 'stale', rev: 1 }] }));
  db.run(
    "create trigger refuse before insert on messages when new.role='assistant' begin select raise(abort,'undo'); end",
  );
  await assert.rejects(call('record', action));
  db.run('drop trigger refuse');
  for (const table of ['diary', 'operations', 'alarms'])
    assert.equal(db.one('select count(*) n from ' + table).n, 0);
  assert.deepEqual(db.all('select role,stage from messages'), [{ role: 'user', stage: 'dot' }]);
  const batch = await Promise.allSettled(Array.from({ length: 12 }, () => call('record', action)));
  const successes = batch.filter((r) => r.status === 'fulfilled');
  assert.equal(successes.length, 1);
  assert.equal(successes[0].value.reply, 'queued');
  assert.equal(successes[0].value.records.length, 2);
  for (const table of ['diary', 'operations', 'alarms'])
    assert.equal(db.one('select count(*) n from ' + table).n, 1);
  assert.deepEqual(db.all("select text from messages where role='assistant'"), [{ text: action.reply }]);
  assert.equal((await call('day')).kcal, 90);
  assert.equal((await call('day')).entries[0].source, undefined);
  assert.equal((await call('day', { include_source: true })).entries[0].source.raw, raw);
  await assert.rejects(call('reply', { request_id, policy_receipt, text: 'again' }));
});

test('policy reads, retry-safe writes, chat corrections and phone replies stay scoped to their own turn', async (t) => {
  const { db, call, read, reset } = setup(t);
  const request_id = 'phone-1';
  submit(db, request_id, raw);
  submit(db, 'phone-2', '予定は？');
  const batch = { request_id, add: [meal] };
  await assert.rejects(call('record', batch));
  const docs = await read(request_id);
  assert.match(docs.philosophy, /Cloudflare/);
  assert.ok(docs.criteria && docs.revision);
  await assert.rejects(call('reply', { request_id: 'phone-2', text: 'other' }));
  await assert.rejects(call('notify', { request_id, ...change }));
  const [saved] = await call('record', batch);
  assert.deepEqual(await call('record', batch), [saved]);
  await assert.rejects(call('record', { ...batch, add: [{ ...meal, kcal: 500 }] }));
  assert.equal(await call('reply', { request_id, text: '記録しました。' }), 'queued');

  const chat = {
    request_id: 'chat:correct-01',
    raw: 'バナナを二本に訂正して',
    update: [{ id: saved.id, rev: saved.rev, kcal: 180, estimated: ['kcal'] }],
  };
  await assert.rejects(call('chat_record', chat));
  await read(chat.request_id);
  await assert.rejects(call('chat_record', { ...chat, remind: [] }));
  await assert.rejects(call('notify', { request_id: chat.request_id, ...change }));
  await assert.rejects(call('reply', { request_id: chat.request_id, text: 'no' }));
  const [updated] = await call('chat_record', chat);
  assert.equal(updated.rev, 2);
  assert.equal(db.one("select count(*) n from messages where role='assistant'").n, 1);
  const history = await call('history', { days: 2 });
  assert.deepEqual(
    history.map((d) => d.date),
    [day(), shift(day(), -1)],
  );
  assert.equal(history[0].kcal, 180);
  assert.equal(history[0].entries[0].correction, undefined);
  const detail = (await call('day', { include_source: true })).entries[0];
  assert.equal(detail.source.origin, 'phone');
  assert.equal(detail.correction.origin, 'dot');
  assert.equal(detail.correction.raw, chat.raw);
  await read('phone-2');
  await reset();
  await assert.rejects(call('reply', { request_id: 'phone-2', text: 'late answer' }));
  assert.equal((await call('day')).kcal, 180);
});

test('routine, schedule sync, reviews and proactive notices retain distinct permissions', async (t) => {
  const { db, call, read } = setup(t);
  db.set('routine', { items: [{ at: '08:00', title: '予定' }], quiet_hours: [['21:00', '07:00']] });
  const routine = await call('routine', { include_tasks: false });
  assert.equal(routine.items[0].title, '予定');
  assert.ok(!Object.hasOwn(routine, 'google_tasks'));
  const snapshot = { complete: true, observed_at: iso(), tasks: [{ id: 'morning', time: '07:00' }] };
  await assert.rejects(call('sync_schedule', { ...snapshot, complete: false }));
  assert.equal((await call('sync_schedule', snapshot)).active, 1);
  assert.equal(await call('sync_schedule', snapshot), 'unchanged');
  const schedule = await call('schedule');
  assert.deepEqual(schedule.timed_snapshot, snapshot);
  assert.deepEqual(schedule.quiet_hours, routine.quiet_hours);
  const patch = {
    request_id: 'schedule:weekly-edit',
    rev: schedule.local_reviews.rev,
    period: 'weekly',
    enabled: true,
    time: '16:00',
  };
  await assert.rejects(call('set_review', patch));
  await read(patch.request_id);
  assert.equal((await call('set_review', patch)).jobs.weekly.time, '16:00');
  await assert.rejects(call('set_review', patch));
  for (const period of ['daily', 'weekly', 'monthly'])
    assert.equal((await call('review', { period })).period, period);
  await assert.rejects(call('review', { period: 'daily', end: shift(day(), 1) }));
  const notice = { request_id: 'notice-01', ...change };
  await assert.rejects(call('notify', notice));
  await read(notice.request_id);
  await assert.rejects(call('notify', { ...notice, evidence: '   ' }));
  assert.equal(await call('notify', notice), 'queued');
  assert.match(await call('notify', notice), /^duplicate/);
  assert.equal(db.one('select count(*) n from messages').n, 1);
});

test('06:58 MCP check survives transfer and reaches the phone once after quiet hours', async (t) => {
  const due = Date.parse('2026-12-19T07:00:00+09:00');
  let at = due - 120000;
  const { db, read, call } = setup(t, () => at);
  db.set('routine', { items: [], quiet_hours: [['21:00', '07:00']] });
  db.set('check_ids', { morning: 'wake' });
  await call('sync_schedule', { complete: true, observed_at: iso(), tasks: [{ id: 'wake', time: '07:00' }] });
  const notice = {
    request_id: 'vipa:' + day() + ':morning',
    reason: 'morning',
    text: '晴れ',
    evidence: 'test',
  };
  await assert.rejects(call('notify', notice));
  await read(notice.request_id);
  assert.equal(await call('notify', notice), 'deferred');
  assert.match(await call('notify', notice), /^duplicate/);
  const target = database();
  restore(target, snapshot(db));
  const inbox = async () => {
    const url = env.ORIGIN + '/api/wait?since=0&timeout=0';
    return (await (await phone(target, env, new Request(url))).json()).messages;
  };
  at = due - 1;
  dueJobs(target);
  assert.deepEqual(await inbox(), []);
  at = due;
  dueJobs(target);
  at += 180000;
  dueJobs(target);
  const messages = await inbox();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].ts, due);
  assert.match(messages[0].text, /晴れ/);
  assert.ok(!messages[0].quiet);
});

function photo() {
  const width = 64,
    height = 48;
  return jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4, 170) }, 72).data;
}

test('MCP photos, Story overlays and edits use the original upload, with no access after clear', async (t) => {
  const { db, call, blocks, reset } = setup(t);
  const upload = 'sample-photo-00001';
  const original = photo();
  submit(db, upload, '写真を見せて', original);
  const [doc, attachment] = await blocks('criteria', { request_id: upload });
  assert.ok(JSON.parse(doc.text).photo_replies.includes(upload));
  assert.deepEqual(attachment, { type: 'image', mimeType: 'image/jpeg', data: original.toString('base64') });
  assert.deepEqual(await blocks('photo', { request_id: upload }), [attachment]);
  assert.equal(
    await call('reply', { request_id: upload, text: '[[story-text:' + upload + ']] おはよう' }),
    'queued',
  );
  const sources = () =>
    db.all(`select m.text,p.jpeg,s.source_key,s.overlay
    from messages m join photos p using(seq) join photo_sources s using(seq) order by seq`);
  const [first] = sources();
  assert.equal(first.source_key, upload);
  assert.equal(first.overlay, 'おはよう');
  assert.equal(first.text, 'Story preview');
  assert.ok(first.jpeg.byteLength <= 24000);
  const decoded = jpeg.decode(first.jpeg);
  assert.deepEqual([decoded.width, decoded.height], [270, 480]);
  assert.equal((await blocks('criteria', { request_id: upload })).length, 1);
  for (let i = 0; i < 7; i++) db.post('notice:' + i, 'assistant', 'previous');
  const edit = 'sample-photo-edit';
  submit(db, edit, '文字を上に移動して');
  const [metadata] = await blocks('criteria', { request_id: edit });
  assert.ok(JSON.parse(metadata.text).photo_replies.includes(upload));
  await assert.rejects(
    call('reply', { request_id: edit, text: '[[story-top:' + upload + ']]' + 'a'.repeat(201) }),
  );
  assert.equal(
    await call('reply', { request_id: edit, text: '[[story-top:' + upload + ']]おはよう' }),
    'queued',
  );
  const second = sources()[1];
  assert.equal(second.source_key, upload);
  assert.equal(second.overlay, first.overlay);
  assert.notDeepEqual(second.jpeg, first.jpeg);
  assert.deepEqual(await blocks('photo', { request_id: upload }), [attachment]);
  await reset();
  await assert.rejects(blocks('photo', { request_id: upload }));
  const next = 'new-photo-request';
  submit(db, next, '写真を見せて');
  assert.equal((await call('criteria', { request_id: next })).photo_replies, '');
  await assert.rejects(call('reply', { request_id: next, text: '[[photo:' + upload + ']]' }));
  await assert.rejects(call('reply', { request_id: next, text: 'Photo', photo_id: upload }));
  assert.equal(sources().length, 2);
});

test('invalid attachments do not close the turn, and only one competing image reply commits', async (t) => {
  const { db, read, call } = setup(t);
  const request_id = 'photo-request-0001';
  const upload = 'later-upload-0001';
  const bytes = photo();
  const photo_base64 = bytes.toString('base64');
  submit(db, request_id, '写真');
  submit(db, upload, '写真', bytes);
  await read(request_id);
  for (const args of [
    { text: '[[photo:bad]]' },
    { text: '[[story:' + upload + ']]' },
    { text: 'photo', photo_id: upload },
    { text: 'photo', photo_base64: 'invalid!' },
    { text: 'photo', photo_base64: 'YmFk' },
    { text: 'photo', photo_base64, photo_id: upload },
    { text: '[[photo:' + upload + ']]', photo_base64 },
  ])
    await assert.rejects(call('reply', { request_id, ...args }));
  assert.equal(db.one('select stage from messages where key=?', request_id).stage, 'dot');
  const responses = await Promise.allSettled(
    ['one', 'two'].map((text) => callTool(db, env, 'vipa_reply', { request_id, text, photo_base64 })),
  );
  assert.equal(responses.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(db.one("select count(*) n from messages where role='assistant'").n, 1);
  assert.equal(db.one('select count(*) n from photos').n, 2);
});

test('clearing a thread while an image is rendering prevents late replies and attachments', async (t) => {
  const { db, read, reset } = setup(t);
  const request_id = 'upload-with-text-01';
  submit(db, request_id, '文字入れ', photo());
  await read(request_id);
  const pending = callTool(db, env, 'vipa_reply', {
    request_id,
    text: '[[story-text:' + request_id + ']]送信しない',
  });
  await reset();
  await assert.rejects(pending);
  assert.equal(db.one("select count(*) n from messages where role='assistant'").n, 0);
  assert.equal(db.one('select count(*) n from photos').n, 1);
  assert.equal(db.one('select count(*) n from photo_sources').n, 0);
});
