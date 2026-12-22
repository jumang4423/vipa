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
    'chat_task',
    'chat_task_status',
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
  for (const [name, field] of [['reply', 'text'], ['record', 'reply'], ['notify', 'text']]) {
    const tool = tools.find((t) => t.name === 'vipa_' + name);
    assert.match(tool.description, /Japanese Markdown/);
    assert.match(tool.inputSchema.properties[field].description, /Japanese Markdown/);
  }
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
  assert.match(JSON.parse(doc.text).criteria, /VIPA replies.*in concise Japanese Markdown/);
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

test('a plain link stays text, existing IDs and bounded base64 return real attachments', async (t) => {
  const { db, call, receipt } = setup(t);
  const upload = 'uploaded-jpeg-001';
  const padded = Buffer.alloc(75000);
  photo().copy(padded);
  for (const [request_id, fields] of [
    [upload, { text: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Apple.jpg' }],
    ['copy-upload-00001', { photo_id: upload }],
    ['base64-limit-0001', { photo_base64: padded.toString('base64') }],
    ['lossless-webp-001', { photo_base64: 'UklGRh4AAABXRUJQVlA4TBEAAAAvF8AHAAfQ//73v/+BiOh/AAA=' }],
  ]) {
    submit(db, request_id, 'Photo', request_id === upload ? photo() : null);
    await call('reply', { request_id, policy_receipt: receipt(request_id), text: 'Photo', ...fields });
    const row = db.one('select jpeg from photos join messages using(seq) where key=?', 'reply:' + request_id);
    if (request_id === upload) assert.equal(row, undefined);
    else {
      assert.ok(row.jpeg.length <= 24000);
      assert.equal(jpeg.decode(row.jpeg).width, request_id === 'lossless-webp-001' ? 24 : 64);
    }
  }
});

test('an explicit public photo reply reaches the phone without a previous upload', async (t) => {
  const { db, call, receipt } = setup(t);
  const request_id = 'apple-photo-000001';
  submit(db, request_id, 'Send a photo of an apple');
  const policy_receipt = receipt(request_id);
  const url = 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Apple.jpg';
  const send = (target, extra = {}) =>
    call('reply', { request_id, policy_receipt, text: '[[photo-url:' + target + ']] りんご', ...extra });
  const mock = t.mock.method(globalThis, 'fetch', async (target, init) => {
    assert.equal(target, url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers, undefined);
    return new Response(photo(), { headers: { 'Content-Type': 'image/jpeg' } });
  });
  for (const target of [
    'http://127.0.0.1/a.jpg',
    url.replace('.org/', '.org.example.com/'),
    url.replace('.org/', '.org@localhost/'),
    url + '?private=1',
    url.replace('a/ab/', 'a%2Fab/'),
    url.replace('commons/', 'commons/../'),
  ])
    await assert.rejects(send(target));
  await assert.rejects(send(url, { photo_base64: photo().toString('base64') }));
  assert.equal(mock.mock.callCount(), 0);
  for (const response of [
    Response.redirect(url),
    new Response('<html>'),
    new Response(photo(), { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '2000001' } }),
    new Response('invalid', { headers: { 'Content-Type': 'image/jpeg' } }),
    new Response(new Uint8Array(2000001), { headers: { 'Content-Type': 'image/png' } }),
  ]) {
    mock.mock.mockImplementationOnce(async () => response);
    await assert.rejects(send(url));
  }
  assert.equal(db.one('select count(*) n from messages').n, 1);
  assert.equal(await send(url), 'queued');
  const get = async (path) => (await phone(db, env, new Request(env.ORIGIN + '/api/' + path))).json();
  const reply = (await get('thread')).messages.at(-1);
  assert.equal(reply.text, 'りんご');
  assert.equal(reply.photo, 'reply:' + request_id);
  const bytes = Buffer.from((await get('photo/' + reply.photo)).jpeg, 'base64');
  assert.ok(bytes.length <= 24000);
  assert.equal(jpeg.decode(bytes).width, 64);
  await assert.rejects(send(url));
  assert.equal(mock.mock.callCount(), 6);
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
    { text: '[[photo-url:]]' },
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

test('ordinary chat needs its own policy read and respects offline mode', async (t) => {
  const { db, call, read } = setup(t);
  const request_id = 'chat:task:example-100';
  const args = { request_id, action: 'create', title: 'テスト' };
  db.set('tasksKey', 'private');
  db.set('tasksPollAt', now());
  db.set('tasksSnapshot', { as_of: iso(), open: [] });
  await read('chat:task:example-101');
  await assert.rejects(call('chat_task', args), /criteria/);
  const policy = await read(request_id);
  assert.match(policy.criteria, /vipa_chat_task/);
  db.set('active', false);
  await assert.rejects(call('chat_task', args), /offline/);
  db.set('active', true);
  assert.deepEqual(await call('chat_task', args), { status: 'pending' });
  assert.deepEqual(await call('chat_task_status', { request_id }), { status: 'pending' });
  assert.equal(db.one('select count(*) n from messages').n, 0);
});

test('only marked phone timetables derive arrival and post-walk differences', async (t) => {
  const { db, call, receipt } = setup(t);
  async function send(id, text) {
    submit(db, id, '鉄道経路');
    await call('reply', { request_id: id, policy_receipt: receipt(id), text });
    return db.one('select text from messages where key=?', 'reply:' + id).text;
  }
  const trip = [
    '**08:20→10:20 1,200円**',
    '### 最安',
    '08:20 甲 発',
    '> 本線',
    '10:20 乙 着',
    '---',
    '**08:23→10:00 2400円**',
    '### 最早',
    '09:11 丙 着',
    '> 徒歩 7分',
    '09:21 丁 徒歩着',
    '09:23 丁 発',
  ].join('\n');
  assert.equal(await send('rail-ordinary', trip), trip);
  const result = await send('rail-marked', '[[rail]]\n' + trip);
  assert.equal(result, trip.replace('### 最早', '前案比 **1,200円高・20分早着**\n### 最早')
    .replace('09:21 丁 徒歩着\n09:23 丁 発', '09:21着 09:23発 丁 **残2分**'));
});

test('rail calculations require explicit day rollover, station and valid times', async () => {
  const { timetable } = await import('../src/rail.js');
  const pair = '[[rail]]\n**23:30→翌00:05 500円**\n---\n**23:40→23:59 500円**';
  assert.match(timetable(pair), /同額・6分早着/);
  assert.doesNotMatch(timetable(pair.replace('翌', '')), /前案比/);
  assert.match(timetable('[[rail]]\n23:59 甲 徒歩着\n翌00:03 甲 発'), /残4分/);
  for (const end of ['00:03 甲 発', '翌00:03 乙 発', '翌00:06 甲 発', '翌00:60 甲 発']) {
    assert.doesNotMatch(timetable('[[rail]]\n23:59 甲 徒歩着\n' + end), /残/);
  }
  assert.throws(() => timetable('[[rail]]'));
});

test('a repeated long train comparison keeps both fares visible at the bottom', async () => {
  const { timetable } = await import('../src/rail.js');
  const old = [
    '**08:00→10:00 900円**', '### 最安・乗換1回', '08:00 甲 発', '> 本線',
    '08:15 乙 着', '> 徒歩 5分', '08:20 丙 徒歩着 **残3分**', '08:22 丙 発',
    '> 支線', '10:00 丁 着', '---', '**08:30→09:30 1400円**',
    '前案比 **500円高・30分早着**', '### 最早着', '08:30 甲 発', '> 特急', '09:30 丁 着',
  ].join('\n');
  const result = timetable(old);
  assert.equal(result, timetable('[[rail]]\n' + old));
  assert.match(result, /08:20着 08:22発 丙 \*\*残2分\*\*/);
  assert.ok(result.endsWith('最安 **08:00→10:00 900円**\n最早着 **08:30→09:30 1400円**\n前案比 **500円高・30分早着**'));
  assert.equal(timetable(result), result);
});

test('short comparisons share the same endpoints without repeating a heading', async () => {
  const { timetable } = await import('../src/rail.js');
  const rows = [
    '**07:00→08:00 500円**', '### 12/21 最安 甲→乙', '> 本線',
    '---', '**07:02→07:45 700円**', '### 最早着 甲→乙', '> 特急',
  ];
  const compact = timetable('[[rail]]\n' + rows.join('\n'));
  assert.equal(compact.split('甲→乙').length, 2);
  rows[5] = '### 12/22 最早着 甲→乙';
  assert.match(timetable('[[rail]]\n' + rows.join('\n')), /12\/22/);
  assert.match(compact, /700円\*\* 最早着\n前案比 \*\*200円高・15分早着/);
});

test('phone input errors give safe pre-write hints and one corrected submission commits once', async (t) => {
  const { db, call, receipt } = setup(t);
  const request_id = 'meal-validation-example';
  submit(db, request_id, raw);
  const args = { request_id, policy_receipt: receipt(request_id), reply: '記録しました。' };
  for (const [bad, hint] of [
    [{ kcal: '90 kcal' }, /Invalid kcal/],
    [{ estimated: true }, /Invalid estimated/],
    [{ ts: '20:43:28' }, /Invalid ts/],
    [{ fields: { items: [{ private: raw }] } }, /Invalid fields/],
    [{ secret_untrusted_name: raw }, /Invalid arguments/],
  ]) {
    await assert.rejects(call('record', { ...args, add: [{ ...meal, ...bad }] }), (error) => {
      assert.match(error.message, /^Rejected before write/);
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /secret_untrusted_name|バナナ|20:43:28/);
      return true;
    });
  }
  assert.equal(db.one('select count(*) n from diary').n, 0);
  assert.equal(db.one('select count(*) n from operations').n, 0);
  assert.equal(db.one('select count(*) n from messages').n, 1);
  const fixed = { ...args, add: [meal] };
  await call('record', fixed);
  await assert.rejects(call('record', fixed));
  assert.equal(db.one('select count(*) n from diary').n, 1);
  assert.equal(db.one('select count(*) n from operations').n, 1);
  assert.equal(db.one('select count(*) n from messages').n, 2);
});
