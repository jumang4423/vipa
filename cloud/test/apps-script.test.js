import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = (name) => readFileSync(new URL('../apps-script/' + name, import.meta.url), 'utf8');
const script = new vm.Script(source('Code.gs'));
const origin = 'https://your-worker.your-subdomain.workers.dev';
const list = 'list / private';
const sha = (value) => createHash('sha256').update(value).digest();
const task = (id, overrides = {}) => ({
  id,
  etag: 'v-1',
  status: 'needsAction',
  title: '予定 ' + id,
  ...overrides,
});
const ref = (item) =>
  sha(JSON.stringify([list, item.id, item.etag]))
    .toString('hex')
    .slice(0, 24);
const reply = (value, status = 200) => ({
  getResponseCode: () => status,
  getContentText: () => JSON.stringify(value),
});
const trigger = (name, interval) => ({ getHandlerFunction: () => name, interval });

function fixture(items = []) {
  let at = Date.parse('2030-05-01T00:00:00Z');
  const props = { pushKey: randomUUID() + randomUUID(), paired: '1' };
  const calls = [],
    writes = [],
    results = [],
    pushes = [],
    logs = [];
  const triggers = [trigger('unrelated', 30), trigger('syncTasks', 5)];
  const env = {
    items,
    props,
    calls,
    writes,
    results,
    pushes,
    logs,
    triggers,
    locked: false,
    advance(ms) {
      at += ms;
    },
    tick() {
      context.syncTasks();
    },
    install() {
      context.installTasks();
    },
    run(job) {
      env.job = { id: randomUUID().replaceAll('-', ''), ...job };
      env.tick();
      return results.at(-1);
    },
  };
  function vipa(path, body) {
    if (env.fail === path) throw Error('Private response with credential');
    if (path === 'register') return reply(env.register);
    if (path === 'pull') return reply(env.job ? { job: env.job } : {});
    if (path === 'commit' && env.commit) return env.commit;
    if (path === 'push') pushes.push(body);
    if (path === 'result') results.push(body);
    return reply({ ok: true });
  }
  function google(url, options, body) {
    const path = url.pathname.split('/').slice(3).map(decodeURIComponent);
    const id = path[3];
    const index = items.findIndex((t) => t.id === id);
    if (options.method === 'get') {
      if (env.fail === 'read' || (env.fail === 'after' && writes.length)) return reply({}, 500);
      if (path.join('/') === 'users/@me/lists') return reply({ items: [{ id: list }] });
      if (id) return index === -1 ? reply({}, 404) : reply(items[index]);
      if (url.searchParams.get('showCompleted') === 'true')
        return reply({ items: items.map((t) => ({ parent: t.parent })) });
      const open = items.filter((t) => t.status === 'needsAction' && !t.hidden && !t.deleted);
      if (env.endless) return reply({ nextPageToken: 'repeat' });
      if (env.paginate && !url.searchParams.has('pageToken'))
        return reply({ items: open.slice(0, 1), nextPageToken: 'a +/=' });
      return reply({ items: env.paginate ? open.slice(1) : open });
    }
    writes.push({ path, method: options.method, match: options.headers['If-Match'], body });
    if (env.fail === 'timeout') throw Error('User token and title');
    if (env.status) return reply({}, env.status);
    if (env.fail === 'malformed') return reply({ error: 'secret error' });
    if (options.method === 'delete') {
      items.splice(index, 1);
      return reply({}, 204);
    }
    if (options.method === 'post') {
      items.push(task('new task', body));
      return reply(items.at(-1), 201);
    }
    if (index < 0) return reply({}, 404);
    Object.assign(items[index], body, { etag: '"v-' + (writes.length + 1) + '"' });
    return reply(items[index]);
  }
  const context = vm.createContext({
    Date: class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [at]));
      }
      static now() {
        return at;
      }
    },
    Utilities: {
      getUuid: randomUUID,
      DigestAlgorithm: { SHA_256: 'sha256' },
      Charset: { UTF_8: 'utf8' },
      computeDigest: (_, str) => Array.from(new Int8Array(sha(str))),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (key) => props[key] ?? null,
        setProperty: (key, value) => {
          props[key] = value;
        },
        deleteProperty: (key) => {
          delete props[key];
        },
      }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => !env.locked && (env.locked = true),
        releaseLock: () => {
          env.locked = false;
        },
      }),
    },
    ScriptApp: {
      getOAuthToken: () => 'Google OAuth token',
      getProjectTriggers: () => triggers,
      deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (name) => ({
        timeBased: () => ({
          everyMinutes: (n) => ({
            create() {
              if (env.fail === 'trigger') throw Error('Unexpected trigger failure');
              triggers.push(trigger(name, n));
            },
          }),
        }),
      }),
    },
    console: { log: (msg) => logs.push(msg) },
    UrlFetchApp: {
      fetch(raw, options) {
        const url = new URL(raw);
        const body = options.payload && JSON.parse(options.payload);
        const path = url.pathname.split('/').at(-1);
        calls.push({ url, path, options, body });
        if (url.origin === origin) return vipa(path, body);
        if (url.origin === 'https://tasks.googleapis.com') return google(url, options, body);
        throw Error('Unrecognized origin');
      },
    },
  });
  script.runInContext(context);
  return env;
}

test('private scoped project pairs only once and installs a single one-minute trigger after a successful full refresh', () => {
  const manifest = JSON.parse(source('appsscript.json'));
  assert.deepEqual(
    manifest.oauthScopes,
    ['tasks', 'script.external_request', 'script.scriptapp'].map(
      (scope) => 'https://www.googleapis.com/auth/' + scope,
    ),
  );
  assert.ok(!manifest.webapp);
  assert.doesNotMatch(source('Code.gs'), /function do(Get|Post)\b/);
  const f = fixture();
  delete f.props.pushKey;
  delete f.props.paired;
  f.register = { code: '010203040506' };
  f.install();
  const key = f.props.pushKey;
  assert.equal(key.length, 72);
  assert.match(f.logs[0], /010203040506/);
  assert.deepEqual(
    f.triggers.map((t) => t.interval),
    [30, 5],
  );
  f.register = { paired: true };
  f.install();
  f.install();
  assert.equal(f.props.pushKey, key);
  assert.equal(f.calls.filter((c) => c.path === 'register').length, 2);
  assert.deepEqual(
    f.triggers.map((t) => [t.getHandlerFunction(), t.interval]),
    [
      ['unrelated', 30],
      ['syncTasks', 1],
    ],
  );
  assert.equal(f.pushes.length, 2);
  assert.ok(!f.logs.join('').includes(key));
  for (const fail of ['read', 'pull', 'push', 'trigger']) {
    const broken = fixture();
    broken.fail = fail;
    assert.throws(() => broken.install(), /VIPA sync failed/);
    assert.deepEqual(
      broken.triggers.map((t) => t.interval),
      [30, 5],
    );
    assert.equal(broken.locked, false);
  }
});

test('poll once each minute, refresh every five minutes and never disclose Google IDs or cross-send credentials', () => {
  const item = task('private-task-id', {
    title: '送付',
    due: '2030-05-03T00:00:00Z',
    deadline: { date: { year: 2030, month: 5, day: 4 } },
    notes: 'secret notes',
    etag: 'private-etag',
  });
  const f = fixture([
    item,
    task('b', { title: '確認', assignmentInfo: { surfaceType: 'SPACE' } }),
    task('c', { status: 'completed' }),
    task('d', { deleted: true }),
    task('e', { hidden: true }),
  ]);
  f.paginate = true;
  for (let i = 0; i <= 5; i++) {
    f.tick();
    f.advance(60000);
  }
  assert.equal(f.calls.filter((c) => c.path === 'pull').length, 6);
  assert.equal(f.pushes.length, 2);
  assert.deepEqual(f.pushes[0].open, [
    { title: '送付', due: '2030-05-03', deadline: '2030-05-04', ref: ref(item) },
    { title: '確認', due: null, readonly: true },
  ]);
  assert.equal(f.pushes[0].recent, undefined);
  assert.ok(f.calls.some((c) => c.url.searchParams.get('pageToken') === 'a +/='));
  for (const { url, options, body } of f.calls) {
    assert.equal(options.followRedirects, false);
    assert.equal(
      options.headers.Authorization,
      'Bearer ' + (url.origin === origin ? f.props.pushKey : 'Google OAuth token'),
    );
    if (url.origin === origin) assert.doesNotMatch(JSON.stringify(body), /private|secret|Google OAuth/);
  }
  assert.deepEqual(f.logs, []);
  const count = f.calls.length;
  f.locked = true;
  f.tick();
  assert.equal(f.calls.length, count);
});

test('create in default list, edit just the requested fields and distinguish deadline from scheduled day', () => {
  const f = fixture();
  const create = f.run({ action: 'create', title: '請求書', due: '2030-05-03', deadline: '2030-05-09' });
  assert.equal(create.status, 'ok');
  assert.deepEqual(f.writes[0], {
    path: ['lists', '@default', 'tasks'],
    method: 'post',
    match: undefined,
    body: {
      title: '請求書',
      due: '2030-05-03T00:00:00.000Z',
      deadline: { date: { year: 2030, month: 5, day: 9 } },
    },
  });
  const first = create.snapshot.open[0].ref;
  const edit = f.run({ action: 'edit', ref: first, due: null, deadline: null });
  assert.equal(edit.status, 'ok');
  assert.deepEqual(f.writes[1], {
    path: ['lists', list, 'tasks', 'new task'],
    method: 'patch',
    match: '"v-1"',
    body: { due: null, deadline: {} },
  });
  assert.equal(edit.snapshot.open[0].title, '請求書');
  assert.equal(edit.snapshot.open[0].due, null);
  assert.equal(edit.snapshot.open[0].deadline, undefined);
  assert.notEqual(edit.snapshot.open[0].ref, first);
  assert.equal(f.run({ action: 'delete', ref: first }).status, 'stale');
  assert.equal(f.writes.length, 2);
  assert.equal(f.run({ action: 'edit', ref: edit.snapshot.open[0].ref, title: '控え' }).status, 'ok');
  assert.deepEqual(f.writes[2].body, { title: '控え' });
  assert.equal(f.writes[2].match, '"v-3"');
});

test('only VIPA-completed tasks can become recent, with deletion only, bounded to five entries and 24 hours', () => {
  const rows = Array.from({ length: 6 }, (_, i) => task('t' + i));
  const f = fixture([...rows, task('private', { status: 'completed' })]);
  let latest;
  for (const row of rows) {
    latest = f.run({ action: 'complete', ref: ref(row) });
    assert.equal(latest.status, 'ok');
    assert.deepEqual(f.writes.at(-1).body, { status: 'completed' });
  }
  assert.equal(latest.snapshot.open.length, 0);
  assert.deepEqual(
    latest.snapshot.recent.map((t) => t.ref),
    rows.slice(1).reverse().map(ref),
  );
  assert.equal(f.run({ action: 'edit', ref: ref(rows[1]), title: '変更' }).status, 'stale');
  assert.equal(f.run({ action: 'delete', ref: ref(rows[0]) }).status, 'stale');
  assert.equal(f.run({ action: 'delete', ref: ref(f.items.at(-1)) }).status, 'stale');
  assert.equal(f.run({ action: 'delete', ref: ref(rows[1]) }).status, 'ok');
  assert.equal(f.writes.at(-1).method, 'delete');
  assert.equal(f.writes.at(-1).body, undefined);
  assert.equal(f.writes.length, 7);
  f.advance(86400000);
  assert.equal(f.run({ action: 'delete', ref: ref(rows[2]) }).status, 'stale');
  assert.equal(f.writes.length, 7);
  assert.ok(!Object.hasOwn(f.props, 'recentTasks'));
});

test('expired completion IDs are removed from stored properties before any network reads', () => {
  const rows = [task('first'), task('second')];
  const f = fixture(rows);
  f.run({ action: 'complete', ref: ref(rows[0]) });
  f.advance(60_000);
  f.run({ action: 'complete', ref: ref(rows[1]) });
  f.advance(86_340_000);
  f.job = null;
  f.fail = 'read';
  assert.throws(() => f.tick(), /VIPA sync failed/);
  assert.deepEqual(
    JSON.parse(f.props.recentTasks).map((t) => t.id),
    ['second'],
  );
});

test('create re-reads every page and refuses a newly arrived exact match before commit', () => {
  const title = '請求書';
  for (const dates of [{}, { due: null, deadline: null }, { due: '2030-05-01', deadline: '2030-05-02' }]) {
    const f = fixture([task('one')]);
    f.paginate = true;
    f.tick();
    f.items.push(
      task('two', {
        title,
        due: dates.due && dates.due + 'T00:00:00Z',
        deadline: dates.deadline && { date: { year: 2030, month: 5, day: 2 } },
      }),
    );
    const result = f.run({ action: 'create', title, ...dates });
    assert.equal(result.status, 'stale');
    assert.equal(result.snapshot.open[1].title, title);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.calls.some((c) => c.path === 'commit'));
  }
  const f = fixture([task('other', { title, due: '2030-05-01T00:00:00Z' })]);
  assert.equal(f.run({ action: 'create', title, due: '2030-05-01', deadline: '2030-05-02' }).status, 'ok');
});

test('edit checks the resulting title and dates against fresh Google pages before commit', () => {
  const dates = { due: '2030-05-01T00:00:00Z', deadline: { date: { year: 2030, month: 5, day: 2 } } };
  for (const [edit, other] of [
    [{ title: '買い物' }, { title: '買い物' }],
    [{ due: '2030-05-03' }, { due: '2030-05-03T00:00:00Z' }],
    [{ deadline: null }, { deadline: null }],
    [
      { due: null, deadline: null },
      { due: null, deadline: null },
    ],
  ]) {
    const item = task('one', dates);
    const f = fixture([item]);
    f.paginate = true;
    f.tick();
    f.items.push(task('two', { title: item.title, ...dates, ...other }));
    const result = f.run({ action: 'edit', ref: ref(item), ...edit });
    assert.equal(result.status, 'stale');
    assert.equal(result.snapshot.open.length, 2);
    assert.equal(f.writes.length, 0);
    assert.ok(!f.calls.some((c) => c.path === 'commit'));
  }
  const item = task('one', dates);
  const f = fixture([item, task('two', { title: item.title, due: dates.due })]);
  assert.equal(f.run({ action: 'edit', ref: ref(item), due: '2030-05-01' }).status, 'ok');
  assert.equal(f.writes.length, 1);
});

test('each mutation needs one affirmative commit after reading Google and immediately before writing', () => {
  for (const action of ['create', 'edit', 'complete', 'delete']) {
    const item = task('one');
    const job = { action };
    if (action !== 'create') job.ref = ref(item);
    if (action === 'edit' || action === 'create') job.title = '変更';
    for (const commit of [
      'offline',
      reply({ ok: true }, 409),
      reply({ ok: false }),
      reply({ ok: 'yes' }),
      reply({}),
    ]) {
      const denied = fixture([item]);
      if (commit === 'offline') denied.fail = 'commit';
      else denied.commit = commit;
      assert.equal(denied.run(job).status, 'failed');
      assert.equal(denied.writes.length, 0);
      assert.equal(denied.calls.filter((c) => c.path === 'commit').length, 1);
    }
    const f = fixture([item]);
    const result = f.run(job);
    assert.equal(result.status, 'ok');
    const i = f.calls.findIndex((c) => c.path === 'commit');
    assert.equal(f.calls.filter((c) => c.path === 'commit').length, 1);
    assert.deepEqual(f.calls[i].body, { id: result.id });
    assert.equal(f.calls[i].options.method, 'post');
    assert.equal(f.calls[i].options.headers.Authorization, 'Bearer ' + f.props.pushKey);
    assert.equal(f.calls[i - 1].options.method, 'get');
    assert.equal(f.calls[i + 1].url.origin, 'https://tasks.googleapis.com');
    assert.equal(f.calls[i + 1].options.method, f.writes[0].method);
  }
});

test('fresh etags, assignment, hidden, deleted and child checks gate all writes, including archived children', () => {
  const target = task('candidate');
  for (const rows of [
    [],
    [{ ...target, etag: 'other' }],
    [{ ...target, hidden: true }],
    [{ ...target, deleted: true }],
    [{ ...target, assignmentInfo: { surfaceType: 'DOCUMENT' } }],
    [target, task('child', { parent: target.id })],
    [target, task('archived', { parent: target.id, status: 'completed', hidden: true })],
  ]) {
    const f = fixture(rows);
    for (const action of ['edit', 'complete', 'delete']) {
      const job = { action, ref: ref(target) };
      if (action === 'edit') job.title = 'new';
      assert.equal(f.run(job).status, 'stale');
    }
    assert.equal(f.writes.length, 0);
  }
});

test('conflicts, network failure, post-write snapshot failure and lost confirmations never repeat writes', () => {
  for (const [failure, expected] of [
    [412, 'stale'],
    [404, 'stale'],
    [403, 'failed'],
    [503, 'unknown'],
    ['timeout', 'unknown'],
    ['malformed', 'unknown'],
    ['after', 'unknown'],
  ]) {
    const item = task('target');
    const f = fixture([item]);
    if (typeof failure === 'string') f.fail = failure;
    else f.status = failure;
    const res = f.run({ action: 'edit', title: '変更', ref: ref(item) });
    assert.equal(res.status, expected);
    f.tick();
    assert.equal(f.results.at(-1).status, 'unknown');
    assert.equal(f.writes.length, 1);
  }
  const lost = fixture();
  lost.fail = 'result';
  assert.throws(() => lost.run({ action: 'create', title: 'タスク' }), /VIPA sync failed/);
  lost.fail = null;
  lost.tick();
  assert.equal(lost.results.at(-1).status, 'unknown');
  assert.equal(lost.writes.length, 1);
});

test('invalid jobs and incomplete traversals do not write or publish partial data', () => {
  const item = task('x');
  const f = fixture([item]);
  for (const job of [
    { action: 'create', title: ' ' },
    { action: 'create', title: 'a', due: '2030-02-29' },
    { action: 'create', title: 'a', ref: ref(item) },
    { action: 'edit', ref: ref(item) },
    { action: 'complete', ref: ref(item), title: 'extra' },
    { action: 'destroy', ref: ref(item) },
  ])
    assert.equal(f.run(job).status, 'failed');
  f.endless = true;
  assert.equal(f.run({ action: 'delete', ref: ref(item) }).status, 'failed');
  assert.equal(f.calls.filter((c) => c.options.method === 'get').length, 24);
  assert.equal(f.writes.length, 0);
  assert.equal(f.pushes.length, 0);
});
