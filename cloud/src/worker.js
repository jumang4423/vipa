import { DurableObject } from 'cloudflare:workers';
import { check, HttpError, matches, now } from './util.js';
import { setup } from './db.js';
import { auth } from './auth.js';
import { mcp } from './mcp.js';
import { phone } from './phone.js';
import { MAX_VOICE_BYTES } from './voice.js';
import { isTaskPath, tasksSync } from './tasks-sync.js';
import { owner } from './owner.js';
import { dueJobs, nextWake, work, refresh } from './jobs.js';

function error(e) {
  return Response.json(
    {},
    { status: e instanceof HttpError ? e.status : 500, headers: { 'Cache-Control': 'no-store' } },
  );
}

function guard(request, env) {
  const url = new URL(request.url);
  check(env.ORIGIN && env.ORIGIN === url.origin, 403);
  const origin = request.headers.get('origin');
  check(!origin || origin === url.origin, 403);
  const path = url.pathname;
  const token = request.headers.get('authorization');
  if (path.startsWith('/api/')) check(env.PHONE_TOKEN && matches(token, 'Bearer ' + env.PHONE_TOKEN), 401);
  else if (path.startsWith('/owner/'))
    check(env.OWNER_TOKEN && matches(token, 'Bearer ' + env.OWNER_TOKEN), 401);
  else
    check(
      isTaskPath(path) ||
        [
          '/mcp',
          '/.well-known/oauth-protected-resource',
          '/.well-known/oauth-protected-resource/mcp',
          '/.well-known/oauth-authorization-server',
          '/register',
          '/authorize',
          '/finish',
          '/token',
        ].includes(path),
      404,
    );
  if (request.method === 'POST') {
    const length = request.headers.get('content-length') ?? '';
    const max = path === '/owner/import' ? 8000000 : path === '/api/voice' ? MAX_VOICE_BYTES : 128000;
    check(/^\d+$/.test(length) && Number(length) <= max, 413);
  }
}
export default {
  async fetch(request, env) {
    try {
      guard(request, env);
      const id = env.OWNER.idFromName('owner');
      return await env.OWNER.get(id, { locationHint: 'apac' }).fetch(request);
    } catch (e) {
      return error(e);
    }
  },
};

export class Vipa extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = setup(ctx.storage);
    this.waiters = new Set();
  }

  listen(ms, signal) {
    check(this.waiters.size < 10, 429);
    return new Promise((resolve) => {
      const done = (changed) => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener('abort', cancel);
        resolve(changed);
      };
      const cancel = () => done(false);
      const timer = setTimeout(cancel, ms);
      this.waiters.add(done);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  signal() {
    for (const wake of this.waiters) wake(true);
  }
  async schedule() {
    const storage = this.ctx.storage;
    const current = await storage.getAlarm();
    if (!this.db.get('active')) {
      if (current !== null) await storage.deleteAlarm();
      return;
    }
    const next = nextWake(this.db);
    if (current === null || next < current) await storage.setAlarm(next);
  }
  async route(request) {
    const db = this.db,
      env = this.env;
    const path = new URL(request.url).pathname;
    if (path.startsWith('/tasks/')) return tasksSync(db, request);
    if (path.startsWith('/owner/')) return owner(db, env, request);
    if (path.startsWith('/api/')) {
      if (request.method === 'POST') check(db.get('active'), 503);
      return phone(db, env, request, this.listen.bind(this));
    }
    if (path === '/mcp' && request.method === 'POST') return mcp(db, env, request);
    return (await auth(db, request, env.ORIGIN)) ?? error(new HttpError(404));
  }
  async fetch(request) {
    try {
      const response = await this.route(request);
      if (request.method === 'POST' && response.ok) {
        this.signal();
        await this.schedule();
      }
      const res = new Response(response.body, response);
      res.headers.set('Cache-Control', 'no-store');
      res.headers.set('X-Content-Type-Options', 'nosniff');
      if (!res.headers.has('Referrer-Policy')) res.headers.set('Referrer-Policy', 'no-referrer');
      return res;
    } catch (e) {
      return error(e);
    }
  }
  async alarm() {
    const db = this.db;
    if (!db.get('active')) return;
    // One persistent wake-up for new messages, retries, reminders and scheduled checks.
    // Arm a recovery wake before network I/O in case a worker is interrupted.
    await this.ctx.storage.setAlarm(now() + 60000);
    try {
      dueJobs(db);
      this.signal();
      await work(db);
      if (db.get('active') && now() - db.get('lastCalendar', 0) >= 300000) {
        db.set('lastCalendar', now());
        await refresh(db, this.env);
      }
    } finally {
      this.signal();
      await this.schedule();
    }
  }
}
