// Apps Script holds the Google grant. Only minimal task snapshots and change requests cross this boundary.
import { pullTask, commitTask, finishTask } from './task-actions.js';
import { check, digest, dump, matches, now } from './util.js';

const bearer = /^Bearer ((?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}){2})$/;
const minute = 60_000;

function register(db, key) {
  const current = db.get('tasksKey');
  if (current) {
    check(matches(key, current), 403);
    return { paired: true };
  }
  const until = db.get('tasksPairUntil', 0);
  const at = now();
  check(until > at, 403);
  const code = key.slice(0, 12);
  const id = 'tasks:' + code;
  db.run("delete from oauth where key glob 'tasks:*' and expires<=?", at / 1000);
  const pending = db.one('select data from oauth where key=?', id);
  check(!pending || matches(key, pending.data), 409);
  if (!pending)
    db.run(
      'insert into oauth(key,data,expires) values(?,?,?)',
      id,
      key,
      Math.min(at + 10 * minute, until) / 1000,
    );
  return { code };
}

export function approveTasks(db, code) {
  check(typeof code === 'string' && /^[a-f0-9]{12}$/.test(code));
  return db.transaction(() => {
    const at = now();
    check(!db.get('tasksKey') && db.get('tasksPairUntil', 0) > at, 403);
    const row = db.one('select data from oauth where key=? and expires>?', 'tasks:' + code, at / 1000);
    check(row && /^[a-f0-9]{64}$/.test(row.data) && row.data.startsWith(code));
    db.set('tasksKey', row.data);
    db.set('tasksPairUntil', 0);
    db.run("delete from oauth where key glob 'tasks:*'");
    db.run("delete from state where k='tasksSnapshot'");
    return true;
  });
}

function date(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
  );
}

function timestamp(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !date(value.slice(0, 10))
  )
    return NaN;
  return Date.parse(value);
}

function validTask(item) {
  return (
    typeof item?.title === 'string' &&
    Array.from(item.title).length <= 350 &&
    (item.due === null || date(item.due)) &&
    (!('deadline' in item) || date(item.deadline)) &&
    (!('ref' in item) || (typeof item.ref === 'string' && /^[a-f0-9]{24}$/.test(item.ref))) &&
    (!('readonly' in item) || (item.readonly === true && !item.ref)) &&
    Object.keys(item).every((k) => ['title', 'due', 'deadline', 'ref', 'readonly'].includes(k))
  );
}

export function isTaskPath(path) {
  return ['/tasks/register', '/tasks/push', '/tasks/pull', '/tasks/commit', '/tasks/result'].includes(path);
}

export async function tasksSync(db, request) {
  const path = new URL(request.url).pathname;
  check(isTaskPath(path), 404);
  check(request.method === 'POST', 405);
  const secret = bearer.exec(request.headers.get('authorization') ?? '')?.[1];
  check(secret, 401);
  const key = digest(secret);
  if (path === '/tasks/register') return Response.json(db.transaction(() => register(db, key)));

  check(matches(key, db.get('tasksKey')), 401);
  const body = await request.json().catch(() => null);
  return Response.json(
    db.transaction(() => {
      // The owner may revoke pairing while request.json() is awaiting the body.
      check(matches(key, db.get('tasksKey')), 401);
      check(body && typeof body === 'object' && !Array.isArray(body));
      if (path === '/tasks/pull') {
        check(Object.keys(body).length === 0);
        return pullTask(db);
      }
      if (path === '/tasks/commit') {
        check(Object.keys(body).length === 1 && typeof body.id === 'string');
        commitTask(db, body.id);
      } else if (path === '/tasks/result') {
        check(
          typeof body.id === 'string' &&
            typeof body.status === 'string' &&
            Object.keys(body).every((k) => ['id', 'status', 'snapshot'].includes(k)),
        );
        finishTask(db, body);
        if ('snapshot' in body) saveSnapshot(db, body.snapshot);
      } else saveSnapshot(db, body);
      return { ok: true };
    }),
  );
}

function saveSnapshot(db, body) {
  const at = timestamp(body?.as_of);
  check(
    Math.abs(at - now()) <= 5 * minute &&
      Array.isArray(body.open) &&
      body.open.every(validTask) &&
      (!('recent' in body) ||
        (Array.isArray(body.recent) &&
          body.recent.length <= 5 &&
          body.recent.every((t) => validTask(t) && (t.ref || t.readonly)))) &&
      Object.keys(body).every((k) => ['as_of', 'open', 'recent'].includes(k)),
  );
  const refs = body.open
    .concat(body.recent ?? [])
    .map((t) => t.ref)
    .filter(Boolean);
  check(new Set(refs).size === refs.length);
  const previous = db.get('tasksSnapshot');
  if (previous) {
    const last = timestamp(previous.as_of);
    check(at >= last, 409);
    if (at === last) {
      check(
        dump(previous.open) === dump(body.open) && dump(previous.recent ?? []) === dump(body.recent ?? []),
        409,
      );
      return;
    }
  }
  db.set('tasksSnapshot', body);
}

export function readTasks(db) {
  const value = db.get('tasksSnapshot');
  const age = now() - timestamp(value?.as_of);
  if (db.get('tasksKey') && age >= -5 * minute && age <= 15 * minute && Array.isArray(value?.open)) {
    return {
      as_of: value.as_of,
      open: value.open,
      ...(value.recent?.length ? { recent: value.recent } : {}),
    };
  }
  return { status: 'unavailable' };
}
