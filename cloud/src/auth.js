// Single owner, public OAuth client, S256 PKCE. Only the admin route can call approve.
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { digest, dump, HttpError, matches, now } from './util.js';

const headers = { 'Cache-Control': 'no-store' };
const clients = ['https://chatgpt.com', 'https://chat.openai.com', 'https://platform.openai.com'];
const token = () => randomBytes(32).toString('base64url');
const seconds = () => now() / 1000;
const json = (value, status = 200) => Response.json(value, { status, headers });

class Denied extends HttpError {
  constructor() {
    super(400, 'Invalid authorization');
  }
}

function field(params, name, fallback) {
  const values = params.getAll(name);
  if (!values.length && fallback !== undefined) return fallback;
  if (values.length !== 1 || typeof values[0] !== 'string' || !values[0]) throw new Denied();
  return values[0];
}

function put(db, key, data, lifetime) {
  db.run('delete from oauth where expires<=?', seconds());
  db.run(
    'insert or replace into oauth(key,data,expires) values(?,?,?)',
    key,
    dump(data),
    seconds() + lifetime,
  );
}

function get(db, key, consume = false) {
  const row = db.one('select data from oauth where key=? and expires>?', key, seconds());
  if (!row) throw new Denied();
  if (consume) db.run('delete from oauth where key=?', key);
  return JSON.parse(row.data);
}

export function valid(db, request) {
  const bearer = request.headers.get('Authorization');
  return (
    !!bearer?.startsWith('Bearer ') &&
    !!db.one('select 1 from oauth where key=? and expires>?', 'access:' + digest(bearer.slice(7)), seconds())
  );
}

function register(db, uris) {
  if (!Array.isArray(uris) || !uris.length || uris.length > 10) throw new Denied();
  for (const uri of uris) {
    if (
      typeof uri !== 'string' ||
      /[\\#\s\x00-\x1f\x7f]/.test(uri) ||
      !clients.some((client) => uri.startsWith(client + '/'))
    )
      throw new Denied();
    const target = new URL(uri);
    if (target.searchParams.has('state') || target.searchParams.has('code')) throw new Denied();
  }
  const client_id = token();
  put(db, 'client:' + client_id, uris, 365 * 86400);
  return json(
    {
      client_id,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'vipa',
    },
    201,
  );
}

function authorize(db, query, resource) {
  const client = field(query, 'client_id');
  const redirect = field(query, 'redirect_uri');
  const challenge = field(query, 'code_challenge');
  const state = field(query, 'state');
  if (
    field(query, 'response_type') !== 'code' ||
    field(query, 'code_challenge_method') !== 'S256' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(challenge) ||
    field(query, 'resource', resource) !== resource ||
    !get(db, 'client:' + client).includes(redirect)
  )
    throw new Denied();

  const nonce = token();
  const key = digest(nonce);
  put(db, 'pending:' + key, [client, redirect, challenge, state], 600);
  return new Response(
    `<!doctype html><meta charset=utf-8><title>VIPA</title>
<h2>VIPA · ChatGPT</h2>
<p>Approve this pairing code in the VIPA admin tool before continuing: ${key.slice(0, 12)}</p>
<form method=post action=/finish><input type=hidden name=ref value="${nonce}"><button>Continue</button></form>`,
    {
      headers: {
        ...headers,
        'Content-Type': 'text/html;charset=utf-8',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; frame-ancestors 'none'; form-action 'self' " + clients.join(' '),
      },
    },
  );
}

export function approve(db, code) {
  if (typeof code !== 'string' || !/^[0-9a-f]{12}$/.test(code)) throw new Denied();
  const rows = db.all(
    'select key from oauth where key glob ? and expires>? limit 2',
    'pending:' + code + '*',
    seconds(),
  );
  if (rows.length !== 1) throw new Denied();
  put(db, 'approved:' + rows[0].key.slice('pending:'.length), true, 120);
  return true;
}

function finish(db, form) {
  const key = digest(field(form, 'ref'));
  get(db, 'approved:' + key, true);
  const [client, redirect, challenge, state] = get(db, 'pending:' + key, true);
  const code = token();
  put(db, 'code:' + digest(code), [client, redirect, challenge], 90);
  const location = redirect + (redirect.includes('?') ? '&' : '?') + new URLSearchParams({ code, state });
  return new Response(null, { status: 303, headers: { ...headers, Location: location } });
}

function exchange(db, form, resource) {
  const client = field(form, 'client_id');
  const grant = field(form, 'grant_type');
  if (field(form, 'resource', resource) !== resource) throw new Denied();
  if (grant === 'authorization_code') {
    const [owner, redirect, challenge] = get(db, 'code:' + digest(field(form, 'code')), true);
    const verifier = field(form, 'code_verifier');
    if (
      client !== owner ||
      field(form, 'redirect_uri') !== redirect ||
      !/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier)
    )
      throw new Denied();
    const expected = Buffer.from(digest(verifier), 'hex').toString('base64url');
    if (!matches(challenge, expected)) throw new Denied();
  } else if (grant === 'refresh_token') {
    const owner = get(db, 'refresh:' + digest(field(form, 'refresh_token')), true);
    if (client !== owner) throw new Denied();
  } else throw new Denied();

  const access_token = token();
  const refresh_token = token();
  put(db, 'access:' + digest(access_token), client, 3600);
  put(db, 'refresh:' + digest(refresh_token), client, 90 * 86400);
  return json({ access_token, token_type: 'Bearer', expires_in: 3600, refresh_token, scope: 'vipa' });
}

export async function auth(db, request, origin) {
  const url = new URL(request.url);
  const resource = origin + '/mcp';
  try {
    switch (request.method + ' ' + url.pathname) {
      case 'GET /.well-known/oauth-protected-resource':
      case 'GET /.well-known/oauth-protected-resource/mcp':
        return json({ resource, authorization_servers: [origin], scopes_supported: ['vipa'] });
      case 'GET /.well-known/oauth-authorization-server':
        return json({
          issuer: origin,
          authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token',
          registration_endpoint: origin + '/register',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['vipa'],
        });
      case 'POST /register': {
        const data = await request.json().catch(() => null);
        return register(db, data?.redirect_uris);
      }
      case 'GET /authorize':
        return authorize(db, url.searchParams, resource);
      case 'POST /finish':
      case 'POST /token': {
        if (request.headers.has('Origin') && request.headers.get('Origin') !== origin) throw new Denied();
        const form = await request.formData().catch(() => null);
        if (!form) throw new Denied();
        // Invalid verifiers must roll back consumption of a one-use code or refresh token.
        return db.transaction(() =>
          url.pathname === '/finish' ? finish(db, form) : exchange(db, form, resource),
        );
      }
      default:
        return null;
    }
  } catch (error) {
    if (!(error instanceof Denied)) throw error;
    return json({ detail: error.message }, 400);
  }
}
