import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helper.js';
import { callTool } from '../src/mcp.js';
import { phone, submit, pending } from '../src/phone.js';
import { fetchPolicy, envelope } from '../src/policy.js';
import { tasksSync } from '../src/tasks-sync.js';
import { dueJobs, work } from '../src/jobs.js';
import { digest, iso } from '../src/util.js';

const secret = () => crypto.randomUUID() + crypto.randomUUID();
const key = 'phone-task-request-01';
const next = 'phone-task-request-02';
const confirmation = 'はい、削除して';
const open = { title: '見積書を送る', due: '2028-02-29', ref: 'a'.repeat(24) };
const recent = { title: '切手を買う', due: null, ref: 'b'.repeat(24) };
const create = { action: 'create', title: '牛乳を買う', due: '2028-02-28', deadline: '2028-02-29' };
const complete = { action: 'complete', ref: open.ref };
const remove = { action: 'delete', ref: open.ref };
const meal = { kind: 'meal', text: 'バナナ', kcal: 90, estimated: ['kcal'], fields: { items: ['バナナ'] } };

async function setup(t, { heartbeat = true } = {}) {
  let now = Date.parse('2028-02-27T12:00:00+09:00');
  t.mock.method(Date, 'now', () => now);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected external request'));
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const db = database();
  const token = secret();
  db.set('active', true);
  db.set('tasksKey', digest(token));
  async function post(path, body = {}, bearer = token) {
    const req = new Request('https://example.test/tasks/' + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await tasksSync(db, req)).json();
  }
  const pull = () => post('pull');
  if (heartbeat) assert.deepEqual(await pull(), {});
  await post('push', { as_of: iso(), open: [open], recent: [recent] });
  const stage = (id = key) => db.one('select stage from messages where key=?', id).stage;
  const replies = () =>
    db.all("select text from messages where role='assistant' order by seq").map((r) => r.text);
  const reset = () => phone(db, {}, new Request('https://example.test/api/reset', { method: 'POST' }));
  const task = (args, request_id = key) => callTool(db, {}, 'vipa_task', { request_id, ...args });
  const routine = async () => JSON.parse((await callTool(db, {}, 'vipa_routine'))[0].text).google_tasks;
  function ask(text = '牛乳を買うタスクを追加して') {
    submit(db, key, text);
    fetchPolicy(db, key);
  }
  return {
    db,
    post,
    pull,
    stage,
    replies,
    reset,
    task,
    routine,
    ask,
    advance: (ms) => {
      now += ms;
    },
  };
}

// Some script clients repeat the result POST if the acknowledgement is lost.
// The server may acknowledge a duplicate or explicitly reject it as obsolete.
async function obsolete(post, body) {
  try {
    await post('result', body);
  } catch (error) {
    assert.ok([404, 409, 410].includes(error.status), String(error));
  }
}

test('a phone policy receipt queues one create, one client claims it and one reply closes it', async (t) => {
  const { db, task, post, pull, stage, replies, routine, advance } = await setup(t);
  submit(db, key, '牛乳を買うタスクを追加して');
  await assert.rejects(task(create));
  const policy_receipt = envelope(db, key).split('Policy receipt: ').at(-1);
  await assert.rejects(task({ ...create, policy_receipt: 'f'.repeat(24) }));
  assert.deepEqual(await pull(), {});
  await task({ ...create, policy_receipt });
  assert.equal(stage(), 'task');
  assert.equal(pending(db), Date.now());
  assert.deepEqual(replies(), []);
  await assert.rejects(task({ ...create, policy_receipt }));
  await assert.rejects(callTool(db, {}, 'vipa_reply', { request_id: key, policy_receipt, text: '追加済み' }));
  await assert.rejects(callTool(db, {}, 'vipa_record', { request_id: key, policy_receipt, add: [meal] }));
  assert.equal(db.one('select count(*) n from diary').n, 0);
  await assert.rejects(post('pull', {}, secret()), { status: 401 });
  const claims = await Promise.all([pull(), pull()]);
  assert.equal(claims.filter((r) => r.job).length, 1);
  const { job } = claims.find((r) => r.job);
  assert.ok(job.id);
  for (const [field, value] of Object.entries(create)) assert.equal(job[field], value);
  assert.ok(!JSON.stringify(job).includes(policy_receipt));
  await assert.rejects(post('result', { id: job.id, status: 'ok' }, secret()), { status: 401 });
  await assert.rejects(post('result', { id: job.id, status: 'invalid' }), { status: 400 });
  await assert.rejects(post('result', { id: '0'.repeat(32), status: 'ok' }), { status: 409 });
  assert.equal(stage(), 'task');
  assert.deepEqual(replies(), []);
  advance(1000);
  const snapshot = {
    as_of: iso(),
    open: [open, { title: create.title, due: create.due, ref: 'c'.repeat(24) }],
  };
  await assert.rejects(post('result', { id: job.id, status: 'ok' }), { status: 409 });
  await assert.rejects(post('commit', { id: job.id }, secret()), { status: 401 });
  await assert.rejects(post('commit', { id: job.id, action: 'edit' }), { status: 400 });
  await assert.rejects(post('commit', { id: '0'.repeat(32) }), { status: 409 });
  assert.deepEqual(await post('commit', { id: job.id }), { ok: true });
  await assert.rejects(post('commit', { id: job.id }), { status: 409 });
  const result = { id: job.id, status: 'ok', snapshot };
  await post('result', result);
  assert.deepEqual((await routine()).open, snapshot.open);
  assert.equal(pending(db), null);
  assert.ok(['done', 'closed'].includes(stage()));
  const final = replies();
  assert.equal(final.length, 1);
  assert.match(final[0], /追加|登録|作成/);
  await obsolete(post, result);
  await obsolete(post, { id: job.id, status: 'failed' });
  await assert.rejects(task({ ...create, policy_receipt }));
  assert.deepEqual(await pull(), {});
  assert.deepEqual(replies(), final);
});

test('an edit uses the routine ref, preserving explicit clears and omitted fields', async (t) => {
  const { ask, task, routine, pull, post, replies } = await setup(t);
  const { ref } = (await routine()).open[0];
  assert.equal(ref, open.ref);
  ask('見積書を送るタスクの日付を外して、期限を3月1日にして');
  await task({ action: 'edit', ref, due: null, deadline: '2028-03-01' });
  const { job } = await pull();
  assert.equal(job.action, 'edit');
  assert.equal(job.ref, ref);
  assert.equal(job.due, null);
  assert.equal(job.deadline, '2028-03-01');
  assert.ok(!Object.hasOwn(job, 'title'));
  await post('commit', { id: job.id });
  await post('result', { id: job.id, status: 'ok' });
  assert.match(replies()[0], /変更|更新|編集/);
});

test('edits cannot make two open tasks indistinguishable by title and dates', async (t) => {
  const { ask, task, post, pull, advance } = await setup(t);
  const target = { ...open, deadline: '2028-03-01' };
  const edit = { action: 'edit', ref: target.ref };
  advance(1000);
  await post('push', {
    as_of: iso(),
    open: [
      target,
      { ...target, ref: 'c'.repeat(24), due: '2028-02-28' },
      { ...target, ref: 'd'.repeat(24), due: null },
      { ...open, ref: 'e'.repeat(24) },
      { title: '請求書を送る', due: target.due, deadline: target.deadline, readonly: true },
    ],
  });
  ask('見積書を送る予定日を変更して');
  for (const update of [
    { due: '2028-02-28' },
    { due: null },
    { deadline: null },
    { title: ' 請求書を送る ' },
  ])
    await assert.rejects(task({ ...edit, ...update }), /matching task/);
  assert.deepEqual(await pull(), {});
  await task({ ...edit, due: '2028-02-28', deadline: null });
  const { id, ...job } = (await pull()).job;
  assert.deepEqual(job, { ...edit, due: '2028-02-28', deadline: null });
});

test('a matching create is refused but editing the task itself is allowed', async (t) => {
  const { ask, task, pull } = await setup(t);
  ask('見積書を送る予定を2月29日にして');
  await assert.rejects(task({ action: 'create', title: open.title, due: open.due }), /matching task/);
  await task({ action: 'edit', ref: open.ref, due: open.due });
  assert.equal((await pull()).job.ref, open.ref);
});

test('a failed reply transaction rolls back both result and snapshot, without reissuing work', async (t) => {
  const { db, ask, task, routine, advance, pull, post, stage, replies } = await setup(t);
  ask('見積書を送るタスクを完了にして');
  const before = await routine();
  await task(complete);
  const { job } = await pull();
  advance(1000);
  await post('commit', { id: job.id });
  const result = { id: job.id, status: 'ok', snapshot: { as_of: iso(), open: [] } };
  db.run(
    "create trigger refuse before insert on messages when new.role='assistant' begin select raise(abort,'undo'); end",
  );
  await assert.rejects(post('result', result), /undo/);
  db.run('drop trigger refuse');
  assert.equal(stage(), 'task');
  assert.deepEqual(replies(), []);
  assert.deepEqual(await routine(), before);
  assert.deepEqual(await pull(), {});
  await post('result', result);
  assert.deepEqual((await routine()).open, []);
  assert.equal(replies().length, 1);
});

test('a call cannot borrow a chat, scheduled run, stale policy or closed phone turn', async (t) => {
  const { db, task, pull, stage, advance } = await setup(t);
  for (const id of ['chat:from-desktop', 'schedule:daily-check']) {
    fetchPolicy(db, id);
    await assert.rejects(task(create, id));
  }
  fetchPolicy(db, key);
  advance(1000);
  submit(db, key, 'タスクに追加して');
  await assert.rejects(task(create));
  fetchPolicy(db, key);
  await callTool(db, {}, 'vipa_reply', { request_id: key, text: '確認しました。' });
  assert.equal(stage(), 'done');
  await assert.rejects(task(create));
  assert.deepEqual(await pull(), {});
});

test('a committed diary entry precludes a task on the same turn', async (t) => {
  const { db, ask, task, pull } = await setup(t);
  ask('バナナを食べた。牛乳も買う');
  await callTool(db, {}, 'vipa_record', { request_id: key, add: [meal] });
  await assert.rejects(task(create));
  assert.equal(db.one('select count(*) n from diary').n, 1);
  assert.deepEqual(await pull(), {});
});

test('a second phone request cannot replace pending work or claim its result', async (t) => {
  const { db, ask, task, pull, post, stage, replies } = await setup(t);
  ask();
  await task(create);
  submit(db, next, '見積書を送るタスクを完了にして');
  fetchPolicy(db, next);
  await assert.rejects(task(complete, next));
  const { job } = await pull();
  assert.equal(job.action, 'create');
  await post('commit', { id: job.id });
  await post('result', { id: job.id, status: 'ok' });
  assert.equal(stage(), 'done');
  assert.equal(stage(next), 'dot');
  assert.equal(replies().length, 1);
  assert.deepEqual(await pull(), {});
});

test('without an authenticated pull a snapshot alone does not establish write support', async (t) => {
  const { ask, task, post, pull } = await setup(t, { heartbeat: false });
  ask();
  await assert.rejects(post('pull', {}, secret()), { status: 401 });
  await assert.rejects(task(create));
  assert.deepEqual(await pull(), {});
  await task(create);
  assert.equal((await pull()).job.action, 'create');
});

test('invalid fields, unknown refs, recent non-deletes and superseded refs never enqueue', async (t) => {
  const { ask, task, post, pull, advance, replies } = await setup(t);
  ask('見積書を送るタスクを完了にして');
  for (const args of [
    { action: 'create' },
    { ...create, title: '  ' },
    { ...create, due: '2028-02-30' },
    { ...create, deadline: '2027-02-29' },
    { ...create, ref: open.ref },
    { action: 'create', title: open.title, due: open.due },
    { action: 'edit', ref: open.ref },
    { action: 'edit', ref: recent.ref, title: '差し替え' },
    { action: 'complete' },
    { ...complete, ref: open.ref.toUpperCase() },
    { ...complete, ref: 'c'.repeat(24) },
    { ...complete, ref: recent.ref },
    { ...complete, title: '差し替え' },
    { ...remove, confirmed: true },
  ])
    await assert.rejects(task(args), JSON.stringify(args));
  advance(1000);
  await post('push', { as_of: iso(), open: [{ ...open, ref: 'd'.repeat(24) }] });
  await assert.rejects(task(complete));
  await assert.rejects(task(remove));
  assert.deepEqual(await pull(), {});
  assert.deepEqual(replies(), []);
});

test('a fresh heartbeat does not revive an expired task list', async (t) => {
  const { ask, task, advance, pull } = await setup(t);
  advance(16 * 60_000);
  assert.deepEqual(await pull(), {});
  ask('見積書を送るタスクを完了にして');
  await assert.rejects(task(complete));
  assert.deepEqual(await pull(), {});
});

test('duplicate refs are rejected and indistinguishable titles and dates need clarification', async (t) => {
  const { ask, task, post, pull, advance } = await setup(t);
  advance(1000);
  await assert.rejects(post('push', { as_of: iso(), open: [open], recent: [open] }), { status: 400 });
  await assert.rejects(post('push', { as_of: iso(), open: [{ ...open, readonly: true }] }), { status: 400 });
  await post('push', { as_of: iso(), open: [open, { ...open, ref: 'c'.repeat(24) }] });
  ask('見積書を送るタスクを完了にして');
  await assert.rejects(task(complete));
  await assert.rejects(task(remove));
  assert.deepEqual(await pull(), {});
});

for (const status of ['ok', 'failed', 'stale', 'unknown']) {
  test('a complete result of ' + status + ' closes the turn once without retry', async (t) => {
    const { db, ask, task, pull, post, stage, replies, advance } = await setup(t);
    ask('見積書を送るタスクを完了にして');
    await task(complete);
    const { job } = await pull();
    assert.equal(job.action, 'complete');
    assert.equal(job.ref, open.ref);
    if (status === 'ok') await post('commit', { id: job.id });
    await post('result', { id: job.id, status });
    assert.ok(['closed', 'done'].includes(stage()));
    const final = replies();
    assert.equal(final.length, 1);
    assert.match(final[0], /[ぁ-ん]/);
    if (status === 'ok') assert.match(final[0], /完了/);
    else assert.doesNotMatch(final[0], /完了(に)?しました/);
    assert.ok(!final[0].includes(job.id));
    advance(301_000);
    await work(db);
    await obsolete(post, { id: job.id, status: 'ok' });
    assert.deepEqual(replies(), final);
    assert.deepEqual(await pull(), {});
  });
}

async function prompt(t, item = open) {
  const flow = await setup(t);
  const { ask, routine, task, pull, replies } = flow;
  const list = await routine();
  const { ref } = (item === open ? list.open : list.recent)[0];
  assert.equal(ref, item.ref);
  ask('「' + item.title + '」のタスクを削除して');
  const action = { action: 'delete', ref };
  await task(action);
  assert.equal(replies().length, 1);
  assert.ok(replies()[0].includes(item.title));
  assert.ok(replies()[0].includes(confirmation));
  await assert.rejects(task(action));
  assert.deepEqual(await pull(), {});
  return flow;
}

for (const item of [open, recent]) {
  test('delete ' + item.title + ' only after exact phone confirmation, once per phone ID', async (t) => {
    const { db, post, pull, stage, replies, advance } = await prompt(t, item);
    advance(299_999);
    assert.deepEqual(await pull(), {});
    const seq = submit(db, next, confirmation);
    assert.equal(submit(db, next, confirmation), seq);
    assert.equal(stage(next), 'task');
    assert.equal(replies().length, 1);
    const { job } = await pull();
    assert.equal(job.action, 'delete');
    assert.equal(job.ref, item.ref);
    assert.deepEqual(await pull(), {});
    await post('commit', { id: job.id });
    await post('result', { id: job.id, status: 'ok' });
    assert.equal(replies().length, 2);
    assert.match(replies()[1], /削除/);
    assert.equal(submit(db, next, confirmation), seq);
    assert.deepEqual(await pull(), {});
  });
}

for (const reason of ['different text', 'expired', 'cleared thread', 'changed ref']) {
  test('delete confirmation is invalid after ' + reason, async (t) => {
    const { db, reset, post, pull, stage, advance } = await prompt(t);
    if (reason === 'different text') submit(db, 'other-message-before-confirm', confirmation + '？');
    if (reason === 'expired') advance(300_000);
    if (reason === 'cleared thread') await reset();
    if (reason === 'changed ref') {
      advance(1000);
      await post('push', { as_of: iso(), open: [{ ...open, ref: 'e'.repeat(24) }] });
    }
    assert.deepEqual(await pull(), {});
    submit(db, next, confirmation);
    assert.notEqual(stage(next), 'task');
    assert.deepEqual(await pull(), {});
  });
}

for (const text of ['はい、削除してください。', 'はい 削除して', 'Yes, delete it.']) {
  test('delete accepts an explicit phone confirmation of ' + text, async (t) => {
    const { db, pull } = await prompt(t);
    submit(db, next, text);
    const { job } = await pull();
    assert.equal(job?.action, 'delete');
    assert.equal(job.ref, open.ref);
  });
}

for (const text of ['消して', '削除して', 'はい', 'いいえ', '「はい、削除して」', 'delete it']) {
  test('delete is not authorized by ' + text, async (t) => {
    const { db, pull, stage } = await prompt(t);
    submit(db, next, text);
    assert.notEqual(stage(next), 'task');
    assert.deepEqual(await pull(), {});
  });
}

test('an old offline phone confirmation arriving after the prompt is ignored', async (t) => {
  const { db, pull, stage } = await prompt(t);
  const delayed = Date.now() - 60_000 + '-' + crypto.randomUUID();
  submit(db, delayed, confirmation);
  assert.notEqual(stage(delayed), 'task');
  assert.deepEqual(await pull(), {});
});

for (const claimed of [true, false]) {
  test((claimed ? 'claimed' : 'unclaimed') + ' work expires at five minutes without reissue', async (t) => {
    const { db, task, ask, post, pull, stage, replies, routine, advance } = await setup(t);
    ask();
    await task(create);
    const job = claimed ? (await pull()).job : null;
    advance(299_999);
    await work(db);
    assert.equal(stage(), 'task');
    assert.deepEqual(replies(), []);
    advance(1);
    // No alarm is guaranteed to fire on the exact expiry millisecond.
    if (claimed) await assert.rejects(post('commit', { id: job.id }), { status: 409 });
    if (claimed) await assert.rejects(post('result', { id: job.id, status: 'ok' }), { status: 409 });
    assert.deepEqual(await pull(), {});
    await work(db);
    assert.equal(pending(db), null);
    assert.ok(['closed', 'done'].includes(stage()));
    const final = replies();
    assert.equal(final.length, 1);
    assert.match(final[0], /[ぁ-ん]/);
    assert.doesNotMatch(final[0], /追加しました/);
    if (claimed) {
      const before = await routine();
      await obsolete(post, { id: job.id, status: 'ok', snapshot: { as_of: iso(), open: [] } });
      assert.deepEqual(await routine(), before);
    }
    await work(db);
    assert.deepEqual(replies(), final);
    assert.deepEqual(await pull(), {});
  });
}

test('a late result from a cleared turn cannot consume a subsequent request or change its list', async (t) => {
  const { db, task, ask, pull, post, reset, stage, replies, routine, advance } = await setup(t);
  ask();
  await task(create);
  const { job: old } = await pull();
  await reset();
  await assert.rejects(post('commit', { id: old.id }), { status: 409 });
  advance(1000);
  submit(db, next, '見積書を送るタスクを完了にして');
  fetchPolicy(db, next);
  await task(complete, next);
  const { job } = await pull();
  assert.notEqual(old.id, job.id);
  const before = await routine();
  await obsolete(post, { id: old.id, status: 'ok', snapshot: { as_of: iso(), open: [] } });
  assert.deepEqual(await routine(), before);
  assert.equal(stage(next), 'task');
  assert.deepEqual(replies(), []);
  await post('commit', { id: job.id });
  await post('result', { id: job.id, status: 'ok' });
  assert.equal(replies().length, 1);
  assert.match(replies()[0], /完了/);
});

const chatId = 'chat:task:direct-001';
function chatTools(db, request_id = chatId) {
  const invoke = async (name, args) =>
    JSON.parse((await callTool(db, {}, name, { request_id, ...args }))[0].text);
  return {
    authorize: () => invoke('vipa_criteria'),
    send: (args) => invoke('vipa_chat_task', args),
    status: () => invoke('vipa_chat_task_status'),
  };
}

for (const change of [
  create,
  { action: 'edit', ref: open.ref, due: null, deadline: '2028-03-01' },
  complete,
  remove,
]) {
  test(
    'chat ' + change.action + ' uses one Google job, survives phone clear and never posts to phone',
    async (t) => {
      const { db, post, pull, reset, advance } = await setup(t);
      const { authorize, send, status } = chatTools(db);
      assert.equal((await status()).status, 'not_found');
      await assert.rejects(send(change), /vipa_criteria/);
      await authorize();
      let args = change;
      if (change.action === 'delete') {
        const prompt = await send(change);
        assert.equal(prompt.status, 'confirmation_required');
        assert.match(prompt.question, /見積書/);
        assert.deepEqual(await send(change), prompt);
        assert.deepEqual(await pull(), {});
        assert.equal(db.get('taskConfirm'), null);
        await assert.rejects(send({ ...change, confirmation: '0'.repeat(32) }), /Invalid confirmation/);
        args = { ...change, confirmation: prompt.confirmation };
      }
      assert.equal((await send(args)).status, 'pending');
      assert.equal((await send(args)).status, 'pending');
      await assert.rejects(send({ ...create, title: 'other' }), /already used/);
      const { job } = await pull();
      const { id, ...out } = job;
      assert.deepEqual(out, change);
      await reset();
      assert.deepEqual(await pull(), {});
      await assert.rejects(post('result', { id, status: 'ok' }), { status: 409 });
      await post('commit', { id });
      advance(1000);
      await assert.rejects(post('result', { id, status: 'ok', snapshot: {} }));
      assert.equal((await status()).status, 'pending');
      await post('result', { id, status: 'ok', snapshot: { open: [], as_of: iso() } });
      assert.equal((await status()).status, 'ok');
      assert.equal((await send(args)).status, 'ok');
      assert.deepEqual(await pull(), {});
      assert.deepEqual(db.all('select * from messages'), []);
      assert.equal(pending(db), null);
    },
  );
}

test('chat rejects unrelated policies, invalid edits, collisions and a busy phone queue', async (t) => {
  const { db, ask, task, pull } = await setup(t);
  for (const id of [key, 'schedule:morning', 'chat:diary-001']) {
    fetchPolicy(db, id);
    await assert.rejects(chatTools(db, id).send(create));
  }
  const { authorize, send } = chatTools(db);
  await authorize();
  await assert.rejects(send({ ...create, confirmation: '0'.repeat(32) }));
  await assert.rejects(send({ ...create, policy_receipt: '0'.repeat(24) }));
  await assert.rejects(send({ action: 'edit', ref: open.ref }));
  await assert.rejects(send({ action: 'create', title: open.title, due: open.due }), /matching/);
  await assert.rejects(send({ ...create, due: '2027-02-29' }));
  ask();
  await task(create);
  await assert.rejects(send(complete), /pending/);
  assert.equal((await pull()).job.action, 'create');
});

test('chat delete binds approval to one fresh task, request and five-minute window', async (t) => {
  const { db, advance, post, pull } = await setup(t);
  const { authorize, send, status } = chatTools(db);
  await authorize();
  const { confirmation } = await send(remove);
  const other = chatTools(db, chatId + '2');
  await other.authorize();
  await assert.rejects(other.send({ ...remove, confirmation }), /Invalid confirmation/);
  await assert.rejects(send({ ...remove, ref: recent.ref, confirmation }), /already used/);
  advance(100);
  await post('push', { open: [], as_of: iso() });
  await assert.rejects(send({ ...remove, confirmation }), /reference/);
  advance(300000);
  assert.equal((await status()).status, 'expired');
  assert.equal((await send({ ...remove, confirmation })).status, 'expired');
  assert.deepEqual(await pull(), {});
});

for (const claimed of [true, false])
  test('chat timeout frees the slot without replay, claimed=' + claimed, async (t) => {
    const { db, advance, pull, post } = await setup(t);
    const { authorize, send, status } = chatTools(db);
    await authorize();
    await send(create);
    const job = claimed ? (await pull()).job : null;
    advance(300001);
    const expected = claimed ? 'unknown' : 'failed';
    assert.equal((await status()).status, expected);
    dueJobs(db);
    assert.equal(db.get('taskJob'), null);
    if (job) await assert.rejects(post('commit', { id: job.id }), { status: 409 });
    assert.equal((await send(create)).status, expected);
    assert.deepEqual(await pull(), {});
    assert.deepEqual(db.all('select * from messages'), []);
  });
