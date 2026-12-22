import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode } from 'fast-png';
import { database } from './helper.js';
import { phone } from '../src/phone.js';
import { day, digest, iso } from '../src/util.js';

const id = 'a'.repeat(24);
const block = 65536;
const voice = { GROQ_API_KEY: 'test-key' };

function client(t, env = {}) {
  const db = database();
  let at = Date.parse('2026-12-19T12:00:00+09:00');
  t.mock.method(Date, 'now', () => at);
  db.set('routine', { items: [{ at: '07:00', title: 'Breakfast' }], quiet_hours: [['21:00', '07:00']] });
  const url = (path) => 'https://phone.example.test/api/' + path;
  const get = async (path, listen, signal) =>
    (await phone(db, env, new Request(url(path), { signal }), listen)).json();
  const post = (path, body, key = id, headers = {}) =>
    phone(
      db,
      env,
      new Request(url(path), {
        method: 'POST',
        body,
        headers: { 'x-request-id': key, ...headers },
      }),
    );
  const text = (text, key) => post('in', JSON.stringify({ text }), key);
  const part = (audio, offset, key = id) =>
    post('voice', audio.subarray(offset, offset + block), key, {
      'X-Upload-Offset': offset,
      'X-Upload-Size': audio.length,
    });
  return {
    db,
    get,
    post,
    text,
    part,
    advance: (ms) => {
      at += ms;
    },
  };
}

function photo(caption, fill = 255) {
  const body = Buffer.from(caption);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(body.length);
  const image = encode({ width: 32, height: 48, data: new Uint8Array(32 * 48 * 4).fill(fill) });
  return Buffer.concat([size, body, image]);
}

test('health, routine and day expose only handset fields with explicit JST dates', async (t) => {
  const { db, get, advance } = client(t);
  const record = {
    id,
    kind: 'meal',
    text: '飯',
    ts: '11:00',
    kcal: 180,
    estimated: ['kcal'],
    fields: { type: 'breakfast' },
    source: { raw: 'private' },
    correction: { raw: 'private' },
  };
  db.run('insert into diary(id,day,body,rev) values(?,?,?,2)', id, day(), JSON.stringify(record));
  assert.deepEqual(await get('health'), { ok: true, stt: false, lan: [], version: 2 });
  assert.deepEqual((await get('schedule')).items, [{ at: '07:00', title: 'Breakfast' }]);
  const today = await get('day');
  assert.deepEqual(today, {
    date: '2026-12-19',
    entries: [{ id, kind: 'meal', text: '飯', ts: '11:00', kcal: 180, estimated: ['kcal'], rev: 2 }],
    kcal: 180,
    kcal_missing: 0,
  });
  advance(12 * 3600000);
  assert.deepEqual((await get('day')).entries, []);
  assert.deepEqual(await get('day?date=2026-12-19'), today);
  for (const date of ['2026-02-29', '2026-12-32', 'anything']) {
    await assert.rejects(get('day?date=' + date), { status: 422 });
  }
  await assert.rejects(get('missing'), { status: 404 });
});

test('concurrent text replay is atomic, rejects conflicts, and leaves quick answers in order', async (t) => {
  const { db, get, text, post } = client(t);
  db.run(
    "insert into diary(id,day,body) values('meal',?,?)",
    day(),
    JSON.stringify({ kind: 'meal', text: 'パン', ts: '11:40' }),
  );
  const responses = await Promise.all([text('今日の食事記録は？'), text(' 今日の食事記録は？ ')]);
  for (const response of responses) {
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, seq: 1 });
  }
  assert.deepEqual(
    (await get('thread')).messages.map((row) => row.text),
    ['今日の食事記録は？', '今日の食事記録\n11:40 パン'],
  );
  assert.equal((await get('out')).pending, null);
  await assert.rejects(text('changed'), { status: 409 });
  for (const raw of ['invalid JSON', 'null', '{}', '{"text":123}']) {
    await assert.rejects(post('in', raw), { status: 400 });
  }
  for (const invalid of ['', '   ', 'x'.repeat(8001)]) await assert.rejects(text(invalid), { status: 400 });
  for (const invalid of ['tiny', 'A'.repeat(24), 'x'.repeat(65)])
    await assert.rejects(text('test', invalid), { status: 400 });
  await text('VIPA ping', 'b'.repeat(24));
  await text('今日の食事記録は？', 'c'.repeat(24));
  assert.equal((await get('out')).pending, Date.now());
  assert.deepEqual(
    db.all('select stage from messages order by seq').map((m) => m.stage),
    ['done', 'done', 'dot', 'dot'],
  );
});

test('history and polling cursors paginate without gaps and rewind after restore', async (t) => {
  const { db, get } = client(t);
  for (let i = 1; i <= 102; i++) db.post('key-' + i, 'assistant', 'n' + i);
  const page = await get('thread');
  assert.equal(page.more, true);
  assert.equal(page.messages.length, 16);
  assert.equal(page.messages[0].seq, 87);
  assert.equal(page.messages.at(-1).seq, 102);
  assert.equal((await get('thread?before=87')).messages.at(-1).seq, 86);
  const first = await get('thread?before=17');
  assert.equal(first.more, false);
  assert.equal(first.messages[0].seq, 1);
  const batch = await get('out?since=0');
  assert.equal(batch.last, 100);
  assert.equal(batch.messages.length, 100);
  assert.ok(!('plan' in batch));
  assert.deepEqual(
    (await get('wait?since=100')).messages.map((m) => m.seq),
    [101, 102],
  );
  assert.deepEqual(await get('wait?since=110&timeout=245'), {
    messages: [],
    pending: null,
    last: 102,
    rewind: true,
  });
  await assert.rejects(get('thread?before=-1'), { status: 422 });
  await assert.rejects(get('wait?since=bad'), { status: 422 });
});

test('long polling clamps deadlines, wakes concurrent listeners, and respects cancellation', async (t) => {
  const { db, get } = client(t);
  const signals = [];
  const calls = [];
  const listen = (ms, signal) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ ms, resolve });
    signals.push(signal);
    return promise;
  };
  const first = get('wait?timeout=999', listen);
  const second = get('wait?timeout=230', listen);
  assert.deepEqual(
    calls.map((x) => x.ms),
    [245000, 230000],
  );
  assert.ok(signals.every((signal) => !signal.aborted));
  db.post('one', 'assistant', 'answer');
  for (const call of calls) call.resolve(true);
  for (const result of await Promise.all([first, second])) {
    assert.deepEqual(
      result.messages.map((m) => m.text),
      ['answer'],
    );
  }
  const cancelled = await get('wait?since=1&timeout=5', listen, AbortSignal.abort());
  assert.equal(calls.length, 2);
  assert.deepEqual(cancelled.messages, []);
  const timeout = await get('wait?since=1&timeout=5', async () => false);
  assert.deepEqual(timeout.messages, []);
  assert.equal(timeout.last, 1);
});

test('message wire strips keys, honours quiet times and preserves alarm and event identities', async (t) => {
  const { db, get, advance } = client(t);
  const event = {
    uid: 'e',
    start: iso(Date.now() + 50 * 60000),
    end: iso(Date.now() + 80 * 60000),
    summary: 'Meeting',
  };
  const key = 'event:e@' + event.start;
  db.set('calendar', { events: [event] });
  for (const name of ['daily:today:meal_check', 'alarm:one', key, 'reply:probe-test', 'reply:direct']) {
    db.post(name, 'assistant', 'note');
  }
  advance(30 * 60000);
  const result = await get('wait?plan=');
  assert.ok(result.messages.every((m) => !('key' in m) && !('epoch' in m) && !('stage' in m)));
  assert.equal(result.messages[0].quiet, true);
  assert.equal(result.messages[1].alert_id, digest('alarm:one'));
  assert.equal(result.messages[2].calendar, true);
  assert.equal(result.messages[2].alert_id, result.plan.alerts[0].id);
  assert.equal(result.messages[2].quiet, undefined);
  assert.equal(result.messages[3].quiet, true);
  assert.equal(result.messages[4].quiet, undefined);
  assert.equal((await get('thread?plan=' + result.revision)).plan, undefined);
  db.set('calendar', { events: [] });
  const cancelled = await get('wait?plan=' + result.revision);
  assert.deepEqual(cancelled.plan.alerts, []);
  assert.equal(cancelled.messages[2].quiet, true);
  advance(9 * 3600000);
  for (const name of ['notice:quiet', 'urgent:notice:urgent', 'reply:answer'])
    db.post(name, 'assistant', 'night');
  advance(10 * 3600000);
  assert.deepEqual(
    (await get('out?since=5')).messages.map((m) => !!m.quiet),
    [true, false, false],
  );
});

test('photo replays validate byte length and content, and clear deletes conversation data', async (t) => {
  const { db, get, post, text } = client(t);
  const raw = photo('朝食 🍙');
  for (const invalid of [Buffer.from([0, 2, 0]), Buffer.alloc(48003)]) {
    await assert.rejects(post('photo', invalid), { status: 400 });
  }
  for (const invalid of [Buffer.from([0, 0, 0]), Buffer.from([0, 1, 255, 0])]) {
    await assert.rejects(post('photo', invalid), { status: 422 });
  }
  const results = await Promise.all([post('photo', raw), post('photo', raw)]);
  for (const response of results) {
    assert.equal(response.status, 202);
    assert.equal((await response.json()).seq, 1);
  }
  await assert.rejects(post('photo', photo('another caption')), { status: 409 });
  await assert.rejects(post('photo', photo('朝食 🍙', 0)), { status: 409 });
  await assert.rejects(text('朝食 🍙'), { status: 409 });
  const [item] = (await get('thread')).messages;
  assert.equal(item.text, '朝食 🍙');
  assert.equal(item.photo, id);
  assert.ok(!('jpeg' in item));
  const preview = Buffer.from((await get('photo/' + id)).jpeg, 'base64');
  assert.deepEqual([...preview.subarray(0, 2)], [255, 216]);
  assert.ok(preview.length <= 24000);
  db.post('old', 'user', 'pending', 'waiting');
  db.run("insert into alarms values('one',?,'reminder',0)", Date.now() / 1000 + 3600);
  db.run("insert into diary(id,day,body) values('a',?,'{}')", day());
  const epoch = db.epoch();
  assert.deepEqual(await (await post('reset')).json(), { ok: true });
  assert.equal(db.epoch(), epoch + 1);
  assert.equal(db.one('select count(*) n from messages').n, 0);
  assert.equal(db.one('select count(*) n from photos').n, 0);
  assert.equal((await get('out?since=2')).rewind, undefined);
  await assert.rejects(get('photo/' + id), { status: 404 });
  // A lost acknowledgement after a clear must not resurrect the attachment.
  assert.equal((await (await post('photo', raw)).json()).seq, 1);
  const after = await get('thread?plan=');
  assert.deepEqual(after.messages, []);
  assert.equal(after.pending, null);
  assert.equal(after.plan.alerts[0].text, 'reminder');
  assert.equal((await get('day')).entries.length, 1);
});

test('captions transcribe without posting, and language selection preserves bilingual dictation', async (t) => {
  const { post, get } = client(t, voice);
  const audio = Buffer.alloc(2400, 42);
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: '  今日の lunch  ' }));
  await assert.rejects(post('caption', audio.subarray(0, 1199)), { status: 400 });
  assert.equal(mock.mock.callCount(), 0);
  const draft = await post('caption', audio);
  assert.deepEqual(await draft.json(), { text: '今日の lunch' });
  assert.deepEqual((await get('thread')).messages, []);
  const [url, options] = mock.mock.calls[0].arguments;
  assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer test-key');
  assert.equal(options.body.get('model'), 'whisper-large-v3-turbo');
  assert.equal(options.body.get('response_format'), 'verbose_json');
  assert.match(options.body.get('prompt'), /こんにちは。 Hello/);
  assert.equal(options.body.get('language'), null);
  assert.deepEqual(Buffer.from(await options.body.get('file').arrayBuffer()), audio);
  for (const language of ['en', 'ja']) {
    await phone(
      database(),
      { ...voice, LANGUAGE: language },
      new Request('https://phone.example.test/api/caption', { method: 'POST', body: audio }),
    );
    const form = mock.mock.calls.at(-1).arguments[1].body;
    assert.equal(form.get('language'), language);
    assert.equal(form.get('prompt'), null);
  }
  await post('photo', photo('今日の lunch 🍜'));
  assert.deepEqual(
    (await get('thread')).messages.map((m) => m.text),
    ['今日の lunch 🍜'],
  );
});

test('disabled voice never contacts Groq', async (t) => {
  const { post } = client(t);
  const mock = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  for (const path of ['caption', 'voice'])
    await assert.rejects(post(path, Buffer.alloc(2400)), { status: 422 });
  assert.equal(mock.mock.callCount(), 0);
});

test('voice offset recovery preserves identical parts and retries transient transcription failures exactly once', async (t) => {
  const { db, get, part, post } = client(t, voice);
  const audio = Buffer.concat([Buffer.alloc(block, 1), Buffer.alloc(block, 2), Buffer.from('tail')]);
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'voice' }));
  mock.mock.mockImplementationOnce(() => new Response('busy', { status: 503 }));
  assert.deepEqual(await (await part(audio, block)).json(), { offset: 0 });
  const first = await part(audio, 0);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('X-Upload-Offset'), String(block));
  const wrong = Buffer.from(audio);
  wrong[0]++;
  await assert.rejects(part(wrong, 0), { status: 409 });
  await assert.rejects(part(audio.subarray(0, -1), 0), { status: 409 });
  for (const [offset, size] of [
    [1, audio.length],
    ['x', audio.length],
    [0, 14000001],
    [0, block],
  ]) {
    await assert.rejects(
      post('voice', Buffer.alloc(1), id, { 'X-Upload-Offset': offset, 'X-Upload-Size': size }),
      { status: 400 },
    );
  }
  assert.deepEqual(await (await part(audio, block)).json(), { offset: 2 * block });
  assert.deepEqual(await (await part(audio, 0)).json(), { offset: 2 * block });
  assert.equal(mock.mock.callCount(), 0);
  await assert.rejects(part(audio, 2 * block), { status: 502 });
  assert.equal(db.all('select pos from chunks').length, 3);
  assert.equal((await get('thread')).messages.length, 0);
  for (const offset of [0, 0, 2 * block]) {
    const response = await part(audio, offset);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, seq: 1 });
  }
  assert.equal(mock.mock.callCount(), 2);
  for (const call of mock.mock.calls) {
    const bytes = await call.arguments[1].body.get('file').arrayBuffer();
    assert.deepEqual(Buffer.from(bytes), audio);
  }
  assert.equal(db.all('select * from chunks').length, 0);
  assert.deepEqual(
    (await get('thread')).messages.map((m) => m.text),
    ['voice'],
  );
});

test('unclear voice is terminal, cleans staged bytes and never creates a message', async (t) => {
  const { db, part } = client(t, voice);
  const audio = Buffer.alloc(block + 9, 1);
  const mock = t.mock.method(globalThis, 'fetch', () => assert.fail('missing transcription fixture'));
  for (const data of [
    { text: '  ' },
    { text: '...' },
    { text: 'ご視聴ありがとうございました。' },
    { text: 'quiet', segments: [{ no_speech_prob: 0.99 }, { no_speech_prob: 0.8 }] },
  ]) {
    mock.mock.mockImplementationOnce(() => Response.json(data));
    await part(audio, 0);
    await assert.rejects(part(audio, block), { status: 422 });
    assert.equal(db.one('select * from chunks'), undefined);
    assert.equal(db.one('select * from messages'), undefined);
  }
});

test('concurrent identical voice uploads share transcription and reject conflicting audio', async (t) => {
  const { db, post } = client(t, voice);
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  const provider = t.mock.method(globalThis, 'fetch', async () => {
    started.resolve();
    await promise;
    return Response.json({ text: '聞こえた' });
  });
  const send = () => post('voice', Buffer.alloc(2400, 1));
  const first = send();
  await started.promise;
  const second = send();
  const conflict = post('voice', Buffer.alloc(2400, 2)).catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  resolve();
  assert.equal((await conflict).status, 409);
  for (const response of await Promise.all([first, second])) assert.equal((await response.json()).seq, 1);
  assert.equal(provider.mock.callCount(), 1);
  assert.deepEqual(db.all('select text,stage from messages'), [{ text: '聞こえた', stage: 'dot' }]);
});

test('clear during multipart transcription blocks the old result and all its in-flight retries', async (t) => {
  const { db, get, post, part, text } = client(t, voice);
  const started = Promise.withResolvers(),
    provider = Promise.withResolvers();
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    started.resolve();
    return provider.promise;
  });
  const audio = Buffer.alloc(block + 2400, 2);
  await part(audio, 0);
  const first = part(audio, block);
  await started.promise;
  const replay = part(audio, 0);
  await new Promise((resolve) => setImmediate(resolve));
  await post('reset');
  await text('new thread', 'b'.repeat(24));
  provider.resolve(Response.json({ text: 'old thread' }));
  await Promise.all([first, replay].map((response) => assert.rejects(response, { status: 409 })));
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(db.one('select * from chunks'), undefined);
  assert.deepEqual(
    (await get('thread')).messages.map((row) => row.text),
    ['new thread'],
  );
});

test('clear while a text or photo body is arriving cannot write across the epoch boundary', async (t) => {
  const { db, post } = client(t);
  for (const [path, body] of [
    ['in', Buffer.from('{"text":"earlier"}')],
    ['photo', photo('earlier')],
  ]) {
    const request = new Request('https://phone.example.test/api/' + path, {
      method: 'POST',
      headers: { 'X-Request-ID': id },
      body,
    });
    const release = Promise.withResolvers();
    const read = request.arrayBuffer.bind(request);
    t.mock.method(request, 'arrayBuffer', async () => {
      await release.promise;
      return read();
    });
    const pending = phone(db, {}, request);
    await post('reset');
    release.resolve();
    await assert.rejects(pending, { status: 409 });
  }
  assert.equal(db.one('select * from messages'), undefined);
  assert.equal(db.one('select * from photos'), undefined);
});

test('one failed concurrent transcription releases its lease for an exact retry', async (t) => {
  const { post } = client(t, voice);
  const provider = Promise.withResolvers();
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ text: 'retry' }));
  mock.mock.mockImplementationOnce(() => provider.promise);
  const send = () => post('voice', Buffer.alloc(2400, 3));
  const concurrent = [send(), send()];
  await new Promise((resolve) => setImmediate(resolve));
  provider.resolve(new Response('busy', { status: 503 }));
  await Promise.all(concurrent.map((response) => assert.rejects(response, { status: 502 })));
  assert.equal(mock.mock.callCount(), 1);
  const retry = await send();
  assert.equal(retry.status, 202);
  assert.equal(mock.mock.callCount(), 2);
});

test('clear drops partial uploads and preserves the cursor across empty restores', async (t) => {
  const { snapshot, restore } = await import('../src/owner.js');
  const { db, post, get, text } = client(t, voice);
  db.set('routine', {items: []});
  db.run('insert into chunks values(?,?,?,?,?)', id, 0, 100000, new Uint8Array([1]), Date.now());
  db.post('before', 'user', 'private');
  await post('reset');
  await post('reset');
  assert.equal(db.one('select * from chunks'), undefined);
  await assert.rejects(text('late'), {status:409});
  assert.deepEqual((await get('thread')).messages, []);
  const fresh = database();
  restore(fresh, snapshot(db));
  assert.equal(fresh.post('after', 'user', 'new'), 2);
});
