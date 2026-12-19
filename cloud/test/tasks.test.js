import test from 'node:test';
import assert from 'node:assert/strict';
import { tasks } from '../src/tasks.js';

const credentials = { client_id: 'test client', client_secret: 'test & secret', refresh_token: 'refresh' };
const env = () => ({ GOOGLE_TASKS_JSON: JSON.stringify(credentials) });
const token = { access_token: 'access', scope: 'https://www.googleapis.com/auth/tasks.readonly' };
const unavailable = { status: 'unavailable' };

function mock(t, ...pages) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, params) => {
    calls.push({ url: new URL(url), ...params });
    const page = pages.shift();
    if (page instanceof Error) throw page;
    return page instanceof Response ? page : Response.json(page);
  });
  return calls;
}

test('missing or malformed configuration never attempts a request', async (t) => {
  const calls = mock(t);
  for (const config of [
    undefined,
    {},
    { GOOGLE_TASKS_JSON: {} },
    { GOOGLE_TASKS_JSON: '{' },
    { GOOGLE_TASKS_JSON: '{}' },
  ]) {
    assert.deepEqual(await tasks(config), unavailable);
  }
  assert.equal(calls.length, 0);
});

test('refreshes read-only token, walks lists and tasks, returning only open titles and dates', async (t) => {
  const calls = mock(
    t,
    token,
    { items: [{ id: 'a/b' }], nextPageToken: 'second list' },
    {
      items: [
        { title: 'a', notes: 'private', due: '2026-12-19T00:00:00Z', status: 'needsAction' },
        { title: 'skip', status: 'completed' },
        { title: 'hidden', hidden: true },
      ],
      nextPageToken: 'next+page',
    },
    {
      items: [
        { title: 'b', deadline: { date: { year: 2027, month: 1, day: 5 } } },
        { title: 'removed', deleted: true },
      ],
    },
    { items: [{ id: 'b' }] },
    { items: [{ title: 'x'.repeat(390) }] },
  );
  const account = env();
  const result = await tasks(account);
  assert.deepEqual(result.open, [
    { title: 'a', due: '2026-12-19' },
    { title: 'b', due: null, deadline: '2027-01-05' },
    { title: 'x'.repeat(350), due: null },
  ]);
  assert.match(result.as_of, /\+09:00$/);
  assert.deepEqual(await tasks(account), result);
  assert.equal(calls.length, 6);
  const [auth, list, first, second, next] = calls;
  assert.equal(auth.url.href, 'https://oauth2.googleapis.com/token');
  assert.equal(auth.method, 'POST');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(auth.body)), {
    ...credentials,
    grant_type: 'refresh_token',
  });
  assert.equal(list.url.pathname, '/tasks/v1/users/@me/lists');
  assert.equal(first.url.pathname, '/tasks/v1/lists/a%2Fb/tasks');
  assert.equal(first.url.searchParams.get('showCompleted'), 'false');
  assert.equal(second.url.searchParams.get('pageToken'), 'next+page');
  assert.equal(next.url.searchParams.get('pageToken'), 'second list');
  for (const call of calls.slice(1)) {
    assert.equal(call.url.origin, 'https://tasks.googleapis.com');
    assert.equal(call.method ?? 'GET', 'GET');
    assert.equal(call.headers.Authorization, 'Bearer access');
    assert.equal(call.redirect, 'error');
    assert.ok(!call.url.href.includes('access'));
  }
});

test('fail closed on a partial result, cyclic page token or invalid grant', async (t) => {
  mock(
    t,
    token,
    { items: [{ id: 'x' }] },
    { items: [{ title: 'first' }], nextPageToken: 'more' },
    new Response('not authorized', { status: 403 }),
    token,
    { nextPageToken: 'same' },
    { nextPageToken: 'same' },
    { scope: 'https://www.googleapis.com/auth/tasks', access_token: 'too broad' },
    new Error('secret network details'),
    token,
    { items: 'unexpected' },
  );
  for (let i = 0; i < 5; i++) assert.deepEqual(await tasks(env()), unavailable);
});

test('empty task lists are valid and cached only for the same day and credentials', async (t) => {
  let at = Date.parse('2026-12-19T23:59:59+09:00');
  t.mock.method(Date, 'now', () => at);
  const calls = mock(t, token, {}, token, { items: [] }, token, { items: [] });
  const account = env();
  assert.deepEqual((await tasks(account)).open, []);
  assert.deepEqual((await tasks(account)).open, []);
  assert.equal(calls.length, 2);
  at += 2000;
  assert.deepEqual((await tasks(account)).open, []);
  assert.equal(calls.length, 4);
  account.GOOGLE_TASKS_JSON = JSON.stringify({ ...credentials, client_id: 'other' });
  assert.deepEqual((await tasks(account)).open, []);
  assert.equal(calls.length, 6);
});
