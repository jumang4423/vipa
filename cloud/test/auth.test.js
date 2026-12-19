import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { database } from './helper.js';
import { approve, auth, valid } from '../src/auth.js';
import { digest, now } from '../src/util.js';

const origin = 'https://vipa.test';
const resource = origin + '/mcp';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect?keep=1';
const verifier = 'A-z_a.b~0'.repeat(7);
const challenge = createHash('sha256').update(verifier).digest('base64url');

function request(db, path, body, headers) {
  return auth(
    db,
    new Request(origin + path, {
      method: body == null ? 'GET' : 'POST',
      body,
      headers,
    }),
    origin,
  );
}

const register = (db, uris) => request(db, '/register', JSON.stringify({ redirect_uris: uris }));
const form = (db, path, values, headers) => request(db, path, new URLSearchParams(values), headers);
const authorization = (db, args) => request(db, '/authorize?' + new URLSearchParams(args));
const bearer = (token) => new Request(resource, { headers: { Authorization: 'Bearer ' + token } });

async function begin(db) {
  const registration = await register(db, [redirect]);
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const query = {
    client_id,
    resource,
    redirect_uri: redirect,
    response_type: 'code',
    state: '<x>ご飯 & +',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  };
  const page = await authorization(db, query);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.ok(!html.includes(query.state));
  const ref = html.match(/name=ref value="([^"]+)"/)[1];
  const label = digest(ref).slice(0, 12);
  assert.ok(html.includes(label));
  return { query, ref, label };
}

async function authorized(db) {
  const { query, ref, label } = await begin(db);
  assert.equal((await form(db, '/finish', { ref })).status, 400);
  assert.equal(approve(db, label), true);
  assert.equal((await form(db, '/finish', { ref }, { Origin: 'https://other.test' })).status, 400);
  const result = await form(db, '/finish', { ref }, { Origin: origin });
  assert.equal(result.status, 303);
  const target = new URL(result.headers.get('location'));
  assert.equal(target.origin, new URL(redirect).origin);
  assert.equal(target.searchParams.get('keep'), '1');
  assert.equal(target.searchParams.get('state'), query.state);
  assert.equal((await form(db, '/finish', { ref })).status, 400);
  assert.throws(() => approve(db, label), /Invalid authorization/);
  return {
    grant_type: 'authorization_code',
    code: target.searchParams.get('code'),
    code_verifier: verifier,
    resource,
    client_id: query.client_id,
    redirect_uri: redirect,
  };
}

test('OAuth metadata uses only the configured issuer, independent of the Host header', async () => {
  const db = database();
  for (const suffix of ['', '/mcp']) {
    const res = await request(db, '/.well-known/oauth-protected-resource' + suffix, undefined, {
      Host: 'other.test',
    });
    assert.deepEqual(await res.json(), {
      resource,
      authorization_servers: [origin],
      scopes_supported: ['vipa'],
    });
  }
  const metadata = await (await request(db, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.registration_endpoint, origin + '/register');
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.equal(await request(db, '/mcp'), null);
  assert.equal(await request(db, '/approve'), null);
  assert.equal(valid(db, new Request(resource)), false);
});

test('registration rejects untrusted, malformed or ambiguous redirect URLs and oversized sets', async () => {
  const db = database();
  for (const uris of [
    undefined,
    null,
    [null],
    [],
    redirect,
    Array(11).fill(redirect),
    ['https://['],
    ['http://chatgpt.com/redirect'],
    [redirect, 'https://chatgpt.com.evil.test/'],
    ['https://chatgpt.com@evil.test/'],
    ['https://evil.test@chatgpt.com/'],
    ['https://chatgpt.com:123/callback'],
    ['https://chatgpt.com/redirect#fragment'],
    ['https://chatgpt.com/\\test'],
    ['https://chatgpt.com/redirect?state=trap'],
    ['https://chatgpt.com/redirect?code=x'],
    ['https://chatgpt.com/redirect\n'],
  ])
    assert.equal((await register(db, uris)).status, 400);
  for (const path of ['/register', '/finish', '/token']) {
    const res = await request(db, path, '{secret');
    assert.equal(res.status, 400);
    assert.ok(!(await res.text()).includes('secret'));
  }
  assert.equal(db.one('select count(*) as n from oauth').n, 0);
  assert.equal(
    (await register(db, ['https://platform.openai.com/oauth', 'https://chat.openai.com/oauth'])).status,
    201,
  );
});

test('authorization validates registered callback, audience, state, PKCE and parameter uniqueness', async () => {
  const db = database();
  const { query } = await begin(db);
  for (const patch of [
    { redirect_uri: 'https://chatgpt.com/other' },
    { state: '' },
    { response_type: 'token' },
    { client_id: 'other' },
    { resource: origin + '/admin' },
    { code_challenge: 'short' },
    { code_challenge_method: 'plain' },
    { code_challenge: '!'.repeat(43) },
  ])
    assert.equal((await authorization(db, { ...query, ...patch })).status, 400);
  const duplicate = new URLSearchParams(query);
  duplicate.append('state', 'extra');
  assert.equal((await authorization(db, duplicate)).status, 400);
  db.run("update oauth set expires=0 where key glob 'client:*'");
  assert.equal((await authorization(db, query)).status, 400);
});

test('manual approval requires a unique live code matching the exact pending request', async () => {
  const db = database();
  const one = await begin(db);
  const two = await begin(db);
  for (const label of ['', '*', one.label + '0', false, null, { code: one.label }]) {
    assert.throws(() => approve(db, label), /Invalid authorization/);
  }
  db.run('insert into oauth values(?,?,?)', 'pending:' + one.label + 'abc', '[]', now() / 1000 + 20);
  assert.throws(() => approve(db, one.label), /Invalid authorization/);
  approve(db, two.label);
  assert.equal((await form(db, '/finish', { ref: one.ref })).status, 400);
  db.run("update oauth set expires=0 where key glob 'approved:*'");
  assert.equal((await form(db, '/finish', { ref: two.ref })).status, 400);
  db.run("update oauth set expires=0 where key glob 'pending:*'");
  assert.throws(() => approve(db, two.label), /Invalid authorization/);
});

test('PKCE and rotating refresh grants are single-use, bound to this client and resource', async () => {
  const db = database();
  const grant = await authorized(db);
  for (const patch of [
    { code_verifier: 'invalid' },
    { code_verifier: 'z'.repeat(64) },
    { grant_type: 'invalid' },
    { redirect_uri: 'https://chatgpt.com/other' },
    { client_id: 'other' },
    { resource: origin + '/other' },
  ])
    assert.equal((await form(db, '/token', { ...grant, ...patch })).status, 400);
  const [a, b] = await Promise.all([form(db, '/token', grant), form(db, '/token', grant)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  const response = a.ok ? a : b;
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const pair = await response.json();
  assert.equal(pair.expires_in, 3600);
  assert.equal(valid(db, bearer(pair.access_token)), true);
  assert.equal(valid(db, bearer(pair.refresh_token)), false);
  const stored = JSON.stringify(db.all('select * from oauth'));
  for (const secret of [pair.access_token, pair.refresh_token, grant.code, verifier]) {
    assert.ok(!stored.includes(secret));
  }
  db.run("update oauth set expires=0 where key glob 'access:*'");
  assert.equal(valid(db, bearer(pair.access_token)), false);
  const renew = {
    grant_type: 'refresh_token',
    client_id: grant.client_id,
    refresh_token: pair.refresh_token,
  };
  assert.equal((await form(db, '/token', { ...renew, client_id: 'other' })).status, 400);
  const next = await (await form(db, '/token', renew)).json();
  assert.notEqual(next.refresh_token, renew.refresh_token);
  assert.equal(valid(db, bearer(next.access_token)), true);
  assert.equal((await form(db, '/token', renew)).status, 400);
  db.run("update oauth set expires=0 where key glob 'refresh:*'");
  assert.equal((await form(db, '/token', { ...renew, refresh_token: next.refresh_token })).status, 400);
});

test('expired authorization code cannot be exchanged', async () => {
  const db = database();
  const grant = await authorized(db);
  db.run("update oauth set expires=0 where key glob 'code:*'");
  assert.equal((await form(db, '/token', grant)).status, 400);
});
