// End-to-end with the actual deployment bundle, isolated SQLite and synthetic services.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import jpeg from 'jpeg-js';
import { encode } from 'fast-png';

const publicImage = 'https://www.aomori-ringo.or.jp/kids/wp-content/uploads/2022/04/wesefuji.png';

const root = resolve(import.meta.dirname, '..');
const origin = 'https://worker.test';
const ownerKey = 'test-owner';
const phoneKey = 'test-phone';
const digest = (value) => createHash('sha256').update(value).digest('hex');

function bundle(temp, outboundService) {
  // No live bindings, Wrangler credentials, local deployment state or environment files.
  const dir = join(temp, 'cloud');
  mkdirSync(dir);
  for (const file of [
    'src',
    'generated',
    'package.json',
    'wrangler.jsonc',
    '../server/schema.sql',
    '../server/criteria.md',
    '../server/philosophy.md',
  ]) {
    cpSync(join(root, file), join(dir, file), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  execFileSync(
    process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', 'dist'],
    {
      cwd: dir,
      timeout: 30000,
      env: {
        PATH: process.env.PATH,
        HOME: temp,
        TMPDIR: temp,
        CI: 'true',
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_HIDE_BANNER: 'true',
        WRANGLER_SEND_ERROR_REPORTS: 'false',
        WRANGLER_WRITE_LOGS: 'false',
        WRANGLER_NO_SKILLS_UPDATE_PROMPTS: 'true',
      },
    },
  );
  const config = JSON.parse(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8'));
  const dist = join(dir, 'dist');
  const modules = [{ path: join(dist, 'worker.js'), type: 'ESModule' }];
  for (const file of readdirSync(dist)) {
    if (file.endsWith('.wasm')) modules.push({ path: join(dist, file), type: 'CompiledWasm' });
    if (/-(criteria\.md|philosophy\.md|schema\.sql|extensions\.sql)$/.test(file))
      modules.push({ path: join(dist, file), type: 'Text' });
  }
  const [{ name, class_name }] = config.durable_objects.bindings;
  return new Miniflare(
    convertV4MiniflareOptions({
      modulesRoot: dist,
      modules,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      cf: false,
      host: '127.0.0.1',
      durableObjects: { [name]: { className: class_name, useSQLite: true } },
      durableObjectsPersist: join(temp, 'storage'),
      bindings: {
        ORIGIN: origin,
        OWNER_TOKEN: ownerKey,
        PHONE_TOKEN: phoneKey,
        GROQ_API_KEY: 'synthetic',
        ICS_URLS: JSON.stringify(['https://calendar.google.com/calendar/ical/synthetic/basic.ics']),
      },
      outboundService,
    }),
  );
}

function services() {
  const hooks = [];
  const key = randomBytes(32);
  const delivery = {
    mode: 'webhook',
    url: 'https://mock.chatgpt.com/callback',
    secret: 'whsec_' + key.toString('base64'),
  };
  const start = Math.floor(Date.now() / 1000 + 7200) * 1000;
  const stamp = (time) => new Date(time).toISOString().slice(0, 19).replaceAll(/[-:]/g, '') + 'Z';
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:sample',
    'SUMMARY:予定',
    'DTSTART:' + stamp(start),
    'DTEND:' + stamp(start + 1800000),
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  // Every outgoing Worker request is handled here, including alarm deliveries.
  const outbound = async (request) => {
    if (request.url === publicImage) {
      assert.equal(request.headers.has('authorization'), false);
      const data = new Uint8Array(600 * 450 * 4).fill(255);
      return new Response(encode({ width: 600, height: 450, data }), {
        headers: { 'Content-Type': 'image/png' },
      });
    }
    if (request.url === delivery.url) {
      const body = await request.text();
      const h = request.headers;
      const id = h.get('webhook-id');
      const signature = createHmac('sha256', key)
        .update([id, h.get('webhook-timestamp'), body].join('.'))
        .digest('base64');
      if (h.get('webhook-signature') !== 'v1,' + signature) return new Response(null, { status: 401 });
      const event = JSON.parse(body);
      if (event.type === 'verification') return Response.json({ challenge: event.challenge });
      if (event.eventId !== id) return new Response(null, { status: 400 });
      hooks.push(event);
      return new Response(null, { status: 204 });
    }
    if (request.url === 'https://calendar.google.com/calendar/ical/synthetic/basic.ics')
      return new Response(ics);
    if (request.url === 'https://api.groq.com/openai/v1/audio/transcriptions') {
      const form = await request.formData();
      if (form.get('model') === 'whisper-large-v3-turbo' && form.get('file')?.size === 2048)
        return Response.json({ text: '音声メモ' });
      if (form.get('file')?.size === 2049) return Response.json({ text: 'お茶を買うタスクを追加して' });
      if (form.get('file')?.size === 2050) return Response.json({ text: 'お茶を買うタスクを削除して' });
      if (form.get('file')?.size === 2051) return Response.json({ text: 'はい、削除してください。' });
    }
    return new Response(null, { status: 403 });
  };
  return { hooks, start, delivery, outbound };
}

function client(mf) {
  async function request(path, { token, body, headers = {}, status = 200 } = {}) {
    const response = await mf.dispatchFetch(origin + path, {
      redirect: 'manual',
      method: body === undefined ? 'GET' : 'POST',
      body,
      headers: { ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    });
    assert.equal(response.status, status, path.split('?')[0] + ' HTTP ' + response.status);
    return response;
  }
  const json = async (...args) => (await request(...args)).json();
  const owner = (name, body = '{}', status = 200) =>
    json('/owner/' + name, {
      body,
      token: ownerKey,
      status,
      headers: name === 'import' ? { 'X-Vipa-Digest': digest(body) } : {},
    });
  const phone = (name, body, id, status) =>
    json('/api/' + name, {
      body,
      token: phoneKey,
      status,
      headers: id ? { 'X-Request-Id': id } : {},
    });
  const form = (path, values, status = 200) =>
    request(path, {
      body: new URLSearchParams(values).toString(),
      status,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    });
  return { request, json, form, owner, phone };
}

async function connect({ request, json, form, owner }) {
  const uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const { client_id } = await json('/register', {
    body: JSON.stringify({ redirect_uris: [uri] }),
    headers: { 'Content-Type': 'application/json' },
    status: 201,
  });
  const verifier = randomBytes(48).toString('base64url');
  const query = {
    client_id,
    redirect_uri: uri,
    state: 'test',
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
  const page = await request('/authorize?' + new URLSearchParams(query));
  assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  const ref = (await page.text()).match(/name=ref value="([^"]+)"/)[1];
  await form('/finish', { ref }, 400);
  await owner('approve', 'bad', 400);
  await owner('approve', digest(ref).slice(0, 12));
  const result = await form('/finish', { ref }, 303);
  const target = new URL(result.headers.get('location'));
  assert.equal(target.origin + target.pathname, uri);
  const grant = {
    grant_type: 'authorization_code',
    client_id,
    code: target.searchParams.get('code'),
    code_verifier: verifier,
    redirect_uri: uri,
  };
  await form('/token', { ...grant, code_verifier: 'wrong' }, 400);
  const { access_token } = await (await form('/token', grant)).json();
  await form('/token', grant, 400);
  let id = 0;
  async function rpc(method, params = {}) {
    const packet = await json('/mcp', {
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }),
      token: access_token,
      headers: { 'Content-Type': 'application/json' },
    });
    assert.ok(!packet.error, method);
    return packet.result;
  }
  const tool = (name, args = {}) => rpc('tools/call', { name: 'vipa_' + name, arguments: args });
  const call = async (name, args) => {
    const result = await tool(name, args);
    assert.ok(!result.isError, name);
    return JSON.parse(result.content[0].text);
  };
  return { rpc, tool, call };
}

async function until(fn, detail) {
  const limit = Date.now() + 8000;
  while (Date.now() < limit) {
    const value = await fn();
    if (value) return value;
    await sleep(75);
  }
  assert.fail('Timed out waiting for ' + detail);
}

test(
  'isolated deployment bundle handles owner transfer, OAuth, MCP, alarms and phone traffic',
  { timeout: 60000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'vipa-cloud-test-'));
    let mf;
    t.after(async () => {
      try {
        await mf?.dispose();
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
    const { outbound, hooks, delivery, start } = services();
    mf = bundle(temp, outbound);
    const api = client(mf);
    const { json, owner, phone } = api;
    await json('/owner/export', { token: phoneKey, body: '{}', status: 401 });
    await json('/owner/routine', { token: phoneKey, body: '{}', status: 401 });
    await json('/api/health', { token: ownerKey, status: 401 });
    await json('/mcp', { token: phoneKey, body: '{}', status: 401 });
    await json('/owner/status', {
      token: ownerKey,
      body: '{}',
      headers: { Origin: 'https://elsewhere.test' },
      status: 403,
    });
    assert.equal((await owner('status')).installed, false);
    await owner('start', '{}', 409);

    const oldPhoto = jpeg.encode({ width: 16, height: 16, data: Buffer.alloc(1024, 170) }).data;
    const food = { id: 'old', kind: 'meal', text: '以前の記録', kcal: 340, ts: '12:30' };
    const snapshot = {
      version: 1,
      state: { epoch: 4, routine: { items: [] } },
      diary: [['old', '2020-01-02', JSON.stringify(food), 2, 0]],
      messages: [[10, 'old-photo-000001', 4, 'user', '写真', Date.now() - 86400000, 'done', 0, 0]],
      photos: [[10, oldPhoto.toString('base64')]],
      photo_sources: [],
      operations: [],
      notices: [],
      alarms: [['due', Math.floor(Date.now() / 1000) - 2, '保存済み', 0]],
    };
    const data = JSON.stringify(snapshot);
    await json('/owner/import', { token: ownerKey, body: data, status: 400 });
    await owner('import', data.replace('"done"', '"waiting"'), 409);
    assert.equal((await owner('import', data)).installed, true);
    assert.deepEqual(await owner('export'), { ...snapshot, cleared: [] });
    await owner('import', data, 409);
    const draft = await owner('routine');
    await owner('routine', JSON.stringify(draft), 409);
    await owner('start', '{}', 409);
    await phone('in', '{}', 'inactive-request', 503);

    const { rpc, tool, call } = await connect(api);
    assert.equal((await rpc('initialize')).serverInfo.name, 'VIPA');
    const prior = await owner('reviews', '{}');
    await owner('reviews', '{"links":{"morning":"a"}}');
    assert.deepEqual((await call('schedule')).task_ids, { morning: 'a' });
    await owner('reviews', '{"links":{"meal_check":"b","evening":"e"}}');
    for (const links of [null, [], {}, { other: 'X' }, { morning: 'b' }, { evening: 'a b' }]) {
      await owner('reviews', JSON.stringify({ links, enabled: true }), 400);
    }
    await owner('reviews', '{"links":{"morning":"x"},"ids":["M","L","D","E"]}', 400);
    assert.deepEqual((await call('schedule')).task_ids, { morning: 'a', meal_check: 'b', evening: 'e' });
    assert.deepEqual(await owner('reviews', '{}'), prior);
    await owner('reviews', '{"ids":["a","b","a","d"]}', 400);
    await owner('reviews', '{"enabled":0}', 400);
    const plan = await owner('reviews', '{"ids":["M","L","D","E"],"enabled":true}');
    assert.equal(plan.rev, prior.rev + 1);
    assert.ok(Object.values(plan.jobs).every((job) => job.enabled));
    assert.deepEqual((await call('schedule')).task_ids, {
      morning: 'M',
      meal_check: 'L',
      nutrition: 'D',
      evening: 'E',
    });
    await owner('reviews', '{"enabled":false}');
    const sub = await rpc('events/subscribe', { name: 'vipa.message.received', delivery });
    assert.equal((await owner('start')).active, true);
    await owner('refresh');
    const thread = await until(async () => {
      const result = await phone('thread?plan=fresh');
      return result.messages.some((m) => m.text === '保存済み') && result;
    }, 'restored reminder');
    assert.equal(thread.messages.filter((m) => m.text === '保存済み').length, 1);
    assert.ok(thread.plan.alerts.some((a) => a.until === start && a.at === start - 1800000));
    const idle = await phone('wait?since=0&timeout=0&plan=' + thread.revision);
    assert.equal(idle.next_sync_at - idle.server_ms, 600000);
    assert.equal(idle.plan, undefined);
    // The editable daily plan excludes the newly fetched calendar.
    assert.deepEqual(await owner('routine'), draft);
    const item = { at: '07:10', title: '朝食', note: '朝の予定' };
    const hours = [
      ['21:00', '07:00'],
      ['07:10', '08:00'],
    ];
    for (const invalid of [
      { quiet_hours: [['07:00', '07:00']] },
      { quiet_hours: [['07:00', '24:00']] },
      { quiet_hours: ['07:00'] },
      { items: [{ ...item, cal: true }] },
      { items: [{ ...item, at: '07:65' }] },
      { items: [{ ...item, title: ' ' }] },
      { calendar: {} },
    ]) {
      await owner('routine', JSON.stringify({ ...draft, ...invalid }), 400);
    }
    assert.deepEqual(await owner('routine'), draft);
    const edited = { ...draft, items: [item], quiet_hours: hours };
    assert.deepEqual(await owner('routine', JSON.stringify(edited)), { items: 1, quiet_hours: 2 });
    await owner('routine', JSON.stringify(draft), 409);
    assert.deepEqual((await call('schedule')).quiet_hours, hours);
    const updated = await phone('thread?plan=' + thread.revision);
    assert.ok(Object.values(updated.plan.days).every((d) => d.items.some((i) => i.title === item.title)));
    assert.ok(Object.values(updated.plan.days).some((d) => d.items.some((i) => i.cal)));
    const fresh = await owner('routine');
    assert.deepEqual(fresh.items, [item]);
    await owner('routine', JSON.stringify({ ...draft, revision: fresh.revision }));
    const timing = {
      complete: true,
      observed_at: new Date().toISOString(),
      tasks: [{ id: 'morning', time: '07:00' }],
    };
    assert.equal((await call('sync_schedule', timing)).active, 1);
    assert.deepEqual((await call('schedule')).timed_snapshot, timing);
    assert.equal((await call('day', { date: '2020-01-02' })).entries[0].rev, 2);
    await phone('api-missing', undefined, undefined, 404);

    // The private script can exchange Google Tasks data only. It can't read the diary or invoke MCP.
    const script = randomUUID() + randomUUID();
    const push = {
      token: script,
      body: JSON.stringify({ as_of: new Date().toISOString(), open: [{ title: 'Tea', due: null }] }),
    };
    await json('/tasks/register', { token: script, body: '{}', status: 403 });
    await owner('tasks-open');
    const { code } = await json('/tasks/register', { token: script, body: '{}' });
    await json('/tasks/push', { ...push, status: 401 });
    assert.equal((await owner('tasks-approve', code)).tasks, true);
    assert.deepEqual(await json('/tasks/register', { token: script, body: '{}' }), { paired: true });
    await json('/owner/export', { token: script, body: '{}', status: 401 });
    await json('/tasks/push', push);
    assert.deepEqual((await call('routine')).google_tasks, JSON.parse(push.body));
    assert.ok(!('google_tasks' in (await call('routine', { include_tasks: false }))));
    const pull = { token: script, body: '{}' };
    assert.equal((await owner('status')).taskWrites, false);
    assert.deepEqual(await json('/tasks/pull', pull), {});
    assert.equal((await owner('status')).taskWrites, true);
    await json('/tasks/result', { ...pull, status: 400 });
    // Exercise the same path as handset dictation with mocked speech and Google responses.
    const spoken = async (id, size, change) => {
      const audio = Buffer.alloc(size);
      const { seq } = await phone('voice', audio, id, 202);
      assert.equal((await phone('voice', audio, id, 202)).seq, seq);
      if (change) {
        const { data } = await until(() => hooks.find((h) => h.data.request_id === id), 'spoken task');
        assert.match(data.policy, /vipa_task/);
        assert.match(data.text, /お茶/);
        await call('task', {
          request_id: id,
          policy_receipt: data.policy.split('Policy receipt: ').at(-1),
          ...change,
        });
      }
      return seq;
    };
    const change = { action: 'create', title: 'お茶を買う' };
    const spokenSeq = await spoken('voice-task-add-0001', 2049, change);
    const { job } = await json('/tasks/pull', pull);
    assert.deepEqual(job, { id: job.id, ...change });
    await owner('tasks-revoke', '{}', 409);
    const savedTask = { title: change.title, due: null, ref: '1'.repeat(24) };
    const done = async (id, open) =>
      json('/tasks/result', {
        token: script,
        body: JSON.stringify({
          id,
          status: 'ok',
          snapshot: { as_of: new Date().toISOString(), open },
        }),
      });
    const commit = async (id) => json('/tasks/commit', { token: script, body: JSON.stringify({ id }) });
    assert.deepEqual(await commit(job.id), { ok: true });
    await done(job.id, [savedTask]);
    assert.match((await phone('wait?since=' + spokenSeq + '&timeout=0')).messages[0].text, /追加/);
    const ref = (await call('routine')).google_tasks.open[0].ref;
    const asking = await spoken('voice-task-delete-0001', 2050, { action: 'delete', ref });
    assert.match((await phone('wait?since=' + asking + '&timeout=0')).messages[0].text, /はい、削除して/);
    assert.deepEqual(await json('/tasks/pull', pull), {});
    const confirming = await spoken('voice-task-yes-0001', 2051);
    const { job: remove } = await json('/tasks/pull', pull);
    assert.deepEqual(remove, { id: remove.id, action: 'delete', ref });
    assert.deepEqual(await json('/tasks/pull', pull), {});
    await commit(remove.id);
    await done(remove.id, []);
    assert.match((await phone('wait?since=' + confirming + '&timeout=0')).messages[0].text, /削除しました/);
    // An ordinary MCP chat changes the same list without creating a phone turn.
    const chat = { request_id: 'chat:task:worker-test-01' };
    const beforeChat = (await owner('status')).messages;
    const capability = (await call('routine')).google_tasks_chat;
    assert.equal(capability.tool, 'vipa_chat_task');
    assert.equal(capability.browser_required, false);
    assert.equal(capability.busy, false);
    await call('criteria', chat);
    const chatArgs = { ...chat, ...change, deadline: '2030-01-01' };
    assert.equal((await call('chat_task', chatArgs)).status, 'pending');
    assert.equal((await call('routine')).google_tasks_chat.busy, true);
    await owner('stop', '{}', 409);
    const { job: chatJob } = await json('/tasks/pull', pull);
    assert.deepEqual(chatJob, { ...change, deadline: chatArgs.deadline, id: chatJob.id });
    await commit(chatJob.id);
    await done(chatJob.id, [{ ...savedTask, deadline: chatArgs.deadline }]);
    assert.equal((await call('chat_task_status', chat)).status, 'ok');
    assert.equal((await call('chat_task', chatArgs)).status, 'ok');
    assert.deepEqual(await json('/tasks/pull', pull), {});
    assert.equal((await owner('status')).messages, beforeChat);
    assert.equal((await owner('tasks-revoke')).tasks, false);
    assert.equal((await call('routine')).google_tasks_chat, undefined);
    await json('/tasks/pull', { ...pull, status: 401 });
    await json('/tasks/result', { ...pull, status: 401 });
    assert.equal((await owner('status')).taskWrites, false);
    assert.equal((await call('routine')).google_tasks.status, 'unavailable');
    await json('/tasks/push', { ...push, status: 401 });

    const request_id = 'cloud-meal-000001';
    const body = JSON.stringify({ text: 'ご飯を食べました' });
    const { seq } = await phone('in', body, request_id, 202);
    assert.equal((await phone('in', body, request_id, 202)).seq, seq);
    await phone('in', '{"text":"other"}', request_id, 409);
    await owner('stop', '{}', 409);
    const event = await until(() => hooks.find((h) => h.data.request_id === request_id), 'signed event');
    assert.equal(event.data.text, 'ご飯を食べました');
    const action = {
      request_id,
      policy_receipt: event.data.policy.split('Policy receipt: ').at(-1),
      add: [{ kind: 'meal', text: 'ご飯', kcal: 240, estimated: ['kcal'], fields: { type: 'lunch' } }],
      reply: '約240 kcal',
    };
    const waiting = phone('wait?since=' + seq + '&timeout=5');
    const reply = await call('record', action);
    assert.equal(reply.reply, 'queued');
    const inbox = await waiting;
    assert.equal(inbox.messages[0].text, action.reply);
    assert.equal(inbox.pending, null);
    assert.equal((await tool('record', action)).isError, true);
    const date = event.timestamp.slice(0, 10);
    const diary = await phone('day?date=' + date);
    assert.equal(diary.kcal, 240);
    assert.equal(diary.entries.length, 1);
    assert.equal((await call('day', { date, include_source: true })).entries[0].source.raw, event.data.text);
    assert.equal((await phone('caption', Buffer.alloc(2048))).text, '音声メモ');

    const voiceId = 'cloud-voice-00001';
    const voice = await phone('voice', Buffer.alloc(2048), voiceId, 202);
    assert.equal((await phone('voice', Buffer.alloc(2048), voiceId, 202)).seq, voice.seq);
    const transcript = await until(() => hooks.find((h) => h.data.request_id === voiceId), 'voice event');
    assert.equal(transcript.data.text, '音声メモ');
    assert.equal(
      await call('reply', {
        request_id: voiceId,
        policy_receipt: transcript.data.policy.split('Policy receipt: ').at(-1),
        text: '受信しました。',
      }),
      'queued',
    );

    const apple = 'cloud-apple-00001';
    const sent = await phone('in', JSON.stringify({ text: 'Please send an apple photo' }), apple, 202);
    const request = await until(() => hooks.find((h) => h.data.request_id === apple), 'apple event');
    assert.match(request.data.policy, /photo-url/);
    const args = { request_id: apple, policy_receipt: request.data.policy.split('Policy receipt: ').at(-1) };
    assert.equal(
      (await tool('reply', { ...args, text: 'Apple', photo_base64: 'A'.repeat(100004) })).isError,
      true,
    );
    assert.equal(await call('reply', { ...args, text: '[[photo-url:' + publicImage + ']] Apple' }), 'queued');
    const received = await phone('wait?since=' + sent.seq + '&timeout=0');
    assert.equal(received.pending, null);
    assert.equal(received.messages.length, 1);
    assert.equal(received.messages[0].photo, 'reply:' + apple);
    assert.equal(received.messages[0].text, 'Apple');
    const bytes = Buffer.from((await phone('photo/reply:' + apple)).jpeg, 'base64');
    assert.ok(bytes.length <= 24000);
    const decoded = jpeg.decode(bytes);
    assert.deepEqual([decoded.width, decoded.height], [480, 360]);

    const photoId = 'cloud-photo-00001';
    await phone('photo', Buffer.concat([Buffer.alloc(2), oldPhoto]), photoId, 202);
    await until(() => hooks.find((h) => h.data.request_id === photoId), 'photo event');
    const { content } = await tool('criteria', { request_id: photoId });
    assert.equal(content[1].type, 'image');
    assert.equal(await call('reply', { request_id: photoId, text: '[[photo:' + photoId + ']]' }), 'queued');
    const preview = await phone('photo/reply:' + photoId);
    assert.equal(jpeg.decode(Buffer.from(preview.jpeg, 'base64')).width, 16);

    assert.equal((await owner('stop')).active, false);
    await phone('in', body, 'stopped-phone-0001', 503);
    assert.equal((await tool('sync_schedule', timing)).isError, true);
    const exported = await owner('export');
    assert.equal(exported.diary.length, 2);
    assert.equal(exported.messages.filter((row) => row[1] === 'reply:' + request_id).length, 1);
    assert.equal(exported.operations.length, 1);
    assert.equal(exported.alarms[0][3], 1);
    assert.equal(exported.photos.length, 4);
    assert.ok(
      exported.photos.some(
        ([seq, jpeg]) => seq === received.messages[0].seq && jpeg === bytes.toString('base64'),
      ),
    );
    for (const key of ['subscriptions', 'oauth', 'policy_reads']) assert.ok(!(key in exported));
    assert.ok(!JSON.stringify(exported).includes(delivery.secret));
    assert.equal(hooks.length, 6);
    await owner('start');
    await phone('reset', '{}');
    const clean = await owner('export');
    for (const table of ['messages', 'photos', 'photo_sources']) assert.deepEqual(clean[table], []);
    for (const table of ['diary', 'operations', 'alarms', 'notices']) assert.deepEqual(clean[table], exported[table]);
    assert.equal(clean.cleared.length, exported.messages.length);
    await phone('photo', Buffer.concat([Buffer.alloc(2), oldPhoto]), photoId, 202);
    assert.deepEqual((await phone('thread')).messages, []);
    assert.equal(hooks.length, 6);
    await owner('stop');
    await rpc('events/unsubscribe', { id: sub.id });
    await owner('start', '{}', 409);
  },
);
