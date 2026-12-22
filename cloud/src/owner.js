import transfer from './transfer.json' with { type: 'json' };
import { writable } from './task-actions.js';
import { check, digest, dump, now, uid } from './util.js';
import { approveTasks, readTasks } from './tasks-sync.js';
import { approve } from './auth.js';
import { hasPending, getPhoto, purgeCleared } from './messages.js';
import { schedule } from './checkins.js';
import { DAILY, TIME } from './sync.js';
import { refresh } from './jobs.js';
import { compact } from './media.js';

// No SQL supplied by clients. Legacy sessions, cleared threads and old OAuth
// credentials stay in the offline backup. IDs and current message sequences survive.
const layout = transfer.tables;
const keys = [...transfer.state, ...Object.keys(transfer.files), 'calendar'];

export function snapshot(db) {
  const data = { version: transfer.version, state: {} };
  for (const key of keys) {
    const value = db.get(key);
    if (value !== null) data.state[key] = value;
  }
  for (const [table, columns] of Object.entries(layout)) {
    data[table] = db
      .all('SELECT ' + columns + ' FROM ' + table + ' ORDER BY rowid')
      .map((row) =>
        Object.values(row).map((value) =>
          value instanceof ArrayBuffer || ArrayBuffer.isView(value)
            ? Buffer.from(value).toString('base64')
            : value,
        ),
      );
  }
  return data;
}

export function restore(db, data) {
  check(
    !db.get('installed') &&
      !db.one('SELECT 1 FROM messages LIMIT 1') &&
      !db.one('SELECT 1 FROM diary LIMIT 1'),
    409,
  );
  check(
    data?.version === transfer.version &&
      Number.isSafeInteger(data.state?.epoch) &&
      data.state.epoch > 0 &&
      Array.isArray(data.state.routine?.items),
  );
  check(
    // Legacy snapshots may still contain cleared epochs. Purge before activation.
    data.messages.every(
      (row) =>
        Number.isSafeInteger(row[2]) &&
        row[2] > 0 &&
        row[2] <= data.state.epoch &&
        ['done', 'closed'].includes(row[6]),
    ),
    409,
  );
  db.transaction(() => {
    for (const key of keys) if (Object.hasOwn(data.state, key)) db.set(key, data.state[key]);
    for (const [table, columns] of Object.entries(layout)) {
      const placeholders = columns
        .split(',')
        .map(() => '?')
        .join(',');
      if (table === 'cleared' && data.cleared === undefined) continue;
      for (const row of data[table]) {
        const args = [...row];
        if (table === 'photos') {
          const bytes = Buffer.from(args[1], 'base64');
          args[1] = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
        }
        db.run('INSERT INTO ' + table + '(' + columns + ') VALUES(' + placeholders + ')', ...args);
      }
    }
    purgeCleared(db);
    db.set('installed', true);
  });
}

// SOS is separate from the chat queue but uses the same subscription.
function hasPendingSos(db) {
  return !!db.one('SELECT 1 FROM sos_requests WHERE answer IS NULL AND ts>? LIMIT 1', now() - 360000);
}

export function status(db, env) {
  return {
    installed: db.get('installed', false),
    active: db.get('active', false),
    subscribed: !!db.one('SELECT 1 FROM subscriptions WHERE expires>?', now() / 1000),
    expires: db.one('SELECT MAX(expires) AS t FROM subscriptions').t,
    pending: hasPending(db) || !!db.get('taskJob'),
    pendingSos: hasPendingSos(db),
    calendar: db.get('calendar')?.feeds?.map((x) => x?.at ?? null) ?? [],
    diary: db.one('SELECT count(*) AS n FROM diary WHERE deleted=0').n,
    clearedKeys: db.one('SELECT count(*) AS n FROM cleared').n,
    messages: db.one('SELECT count(*) AS n FROM messages').n,
    voice: !!env.GROQ_API_KEY,
    tasks: !!env.GOOGLE_TASKS_JSON || !!db.get('tasksKey'),
    taskWrites: writable(db),
    tasksSynced: readTasks(db).as_of ?? null,
    dbBytes: db.storage.sql.databaseSize,
  };
}

// Edit the stored routine only. A phone plan also contains private calendar
// events, which must never become permanent daily entries.
function routine(db, origin, args) {
  const current = db.get('routine');
  check(db.get('installed') && Array.isArray(current?.items), 409);
  const revision = digest(dump([origin, current]));
  check(args && typeof args === 'object' && !Array.isArray(args));
  if (!Object.keys(args).length) {
    return { revision, items: current.items, quiet_hours: current.quiet_hours ?? [] };
  }
  check(db.get('active') && args.revision === revision, 409);
  const { items, quiet_hours } = args;
  const time = (s) => typeof s === 'string' && TIME.test(s);
  check(Object.keys(args).every((k) => ['revision', 'items', 'quiet_hours'].includes(k)));
  check(
    Array.isArray(quiet_hours) &&
      quiet_hours.every((p) => Array.isArray(p) && p.length === 2 && p.every(time) && p[0] !== p[1]),
  );
  check(
    Array.isArray(items) &&
      items.every(
        (item) =>
          time(item?.at) &&
          typeof item.title === 'string' &&
          item.title.trim() &&
          !item.cal &&
          (item.note == null || typeof item.note === 'string'),
      ),
  );
  db.set('routine', { ...current, items, quiet_hours });
  return { items: items.length, quiet_hours: quiet_hours.length };
}

export async function owner(db, env, request) {
  const path = new URL(request.url).pathname;
  check(request.method === 'POST', 405);
  switch (path) {
    case '/owner/routine': {
      const args = await request.json();
      return Response.json(db.transaction(() => routine(db, env.ORIGIN, args)));
    }
    case '/owner/reviews': {
      const args = await request.json();
      return db.transaction(() => {
        check(args && typeof args === 'object' && !Array.isArray(args));
        check(Object.keys(args).every((k) => ['ids', 'links', 'enabled'].includes(k)));
        const reviews = schedule(db).local_reviews;
        if ('ids' in args || 'links' in args) {
          let links;
          if ('ids' in args) {
            check(!('links' in args) && Array.isArray(args.ids) && args.ids.length === DAILY.length);
            links = Object.fromEntries(DAILY.map((key, i) => [key, args.ids[i]]));
          } else {
            check(args.links && typeof args.links === 'object' && Object.keys(args.links).length);
            check(Object.keys(args.links).every((key) => DAILY.includes(key)));
            links = { ...db.get('check_ids', {}), ...args.links };
          }
          const ids = Object.values(links);
          check(
            new Set(ids).size === ids.length &&
              ids.every((id) => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(id)),
          );
          db.set('check_ids', links);
        }
        if ('enabled' in args) {
          check(typeof args.enabled === 'boolean');
          for (const job of Object.values(reviews.jobs)) job.enabled = args.enabled;
          reviews.rev++;
          db.set('reviews', reviews);
        }
        return Response.json(reviews);
      });
    }
    case '/owner/tasks-open':
      check(!db.get('tasksKey'), 409);
      db.set('tasksPairUntil', now() + 600000);
      break;
    case '/owner/tasks-approve':
      approveTasks(db, (await request.text()).trim());
      break;
    case '/owner/tasks-revoke':
      db.transaction(() => {
        check(!db.get('taskJob'), 409);
        db.run("DELETE FROM chat_tasks WHERE status='confirmation_required'");
        db.run(
          "DELETE FROM state WHERE k IN ('tasksKey','tasksSnapshot','tasksPairUntil','taskConfirm','tasksPollAt')",
        );
        db.run("DELETE FROM oauth WHERE key GLOB 'tasks:*'");
      });
      break;
    case '/owner/status':
      return Response.json(status(db, env));
    case '/owner/approve':
      approve(db, (await request.text()).trim());
      break;
    case '/owner/import': {
      const raw = await request.text();
      check(request.headers.get('X-Vipa-Digest') === digest(raw));
      restore(db, JSON.parse(raw));
      break;
    }
    case '/owner/export':
      return Response.json(snapshot(db));
    case '/owner/refresh':
      await refresh(db, env);
      break;
    case '/owner/start':
      check(db.get('installed') && status(db, env).subscribed, 409);
      db.set('active', true);
      break;
    case '/owner/stop':
      check(!hasPending(db) && !db.get('taskJob') && !hasPendingSos(db), 409);
      db.set('active', false);
      break;
    case '/owner/photo': {
      const data = await request.json();
      check(db.get('active') && typeof data.caption === 'string' && data.caption.length <= 2000);
      const epoch = db.epoch();
      const jpeg = await compact(Buffer.from(data.jpeg, 'base64'), 480, 24000);
      check(epoch === db.epoch(), 409);
      const id = 'photo:' + uid();
      db.transaction(() => {
        const seq = db.post(id, 'assistant', data.caption.trim() || 'Photo');
        db.run('INSERT INTO photos VALUES(?,?)', seq, jpeg);
      });
      return Response.json({ id });
    }
    case '/owner/export-photo':
      return new Response(getPhoto(db, (await request.text()).trim()), {
        headers: { 'content-type': 'image/jpeg' },
      });
    default:
      check(false, 404);
  }
  return Response.json(status(db, env));
}
