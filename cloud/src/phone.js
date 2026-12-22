import { confirmTask } from './task-actions.js';
import { readTasks } from './tasks-sync.js';
import { now, day, digest, check, HttpError } from './util.js';
import { diary } from './diary.js';
import { answer } from './quick.js';
import { schedule, quiet } from './calendar.js';
import { bundle } from './sync.js';
import { compact } from './media.js';
import { clearThread, getPhoto, pending } from './messages.js';
import { recognize, uploadVoice } from './voice.js';
import { sos } from './sos.js';

export { getPhoto, pending, recognize };

const json = (body, status = 200) => Response.json(body, { status });
const selectMessage =
  'SELECT seq,key,role,text,ts,photos.seq IS NOT NULL AS has_photo FROM messages LEFT JOIN photos USING(seq) WHERE epoch=?';

function wire({ key, has_photo, ...message }, routine) {
  if (has_photo) message.photo = key;
  if (/^(reply|timeout|failed):probe-/.test(key)) message.quiet = true;
  if (/^(daily|notice|event):/.test(key)) {
    const sent = message.ts;
    if (
      quiet(now(), routine) ||
      quiet(sent, routine) ||
      (key.startsWith('daily:') && (day(sent) !== day() || now() - sent >= 1800000))
    )
      message.quiet = true;
  }
  if (/^(alarm|event):/.test(key)) message.alert_id = digest(key);
  if (key.startsWith('event:')) message.calendar = true;
  return message;
}

function cursor(value, fallback = 0) {
  if (!value) return fallback;
  check(/^\d+$/.test(value), 422);
  return Math.min(Number(value), Number.MAX_SAFE_INTEGER);
}

function thread(db, params) {
  const before = cursor(params.get('before'), Number.MAX_SAFE_INTEGER);
  const rows = db.all(selectMessage + ' AND seq<? ORDER BY seq DESC LIMIT 17', db.epoch(), before);
  const routine = db.get('routine', {});
  return {
    messages: rows
      .slice(0, 16)
      .reverse()
      .map((r) => wire(r, routine)),
    more: rows.length > 16,
    pending: pending(db),
    ...(params.has('plan') ? bundle(db, params.get('plan')) : {}),
  };
}

function inbox(db, since) {
  if (since) {
    const tip = db.tip();
    if (since > tip) return { messages: [], pending: pending(db), last: tip, rewind: true };
  }
  const routine = db.get('routine', {});
  const messages = db
    .all(selectMessage + ' AND seq>? ORDER BY seq LIMIT 100', db.epoch(), since)
    .map((r) => wire(r, routine));
  return { messages, pending: pending(db), last: messages.at(-1)?.seq ?? since };
}

async function wait(db, params, listen, signal) {
  const since = cursor(params.get('since'));
  const deadline = now() + 1000 * Math.min(cursor(params.get('timeout')), 245);
  let result = inbox(db, since);
  while (!result.messages.length && !result.rewind && deadline > now() && !signal?.aborted) {
    // listen registers synchronously, before any other request can post.
    if (!(await listen(deadline - now(), signal))) break;
    result = inbox(db, since);
  }
  if (params.has('plan')) Object.assign(result, bundle(db, params.get('plan'), result.messages));
  return json(result);
}

export function submit(db, key, text, photo = null) {
  check(typeof text === 'string' && text.trim() && text.trim().length <= 8000);
  text = text.trim();
  return db.transaction(() => {
    const prior = db.retired(key);
    if (prior) {
      check(prior.seq > 0, 409);
      return prior.seq;
    }
    const old = db.one('SELECT seq,text,jpeg FROM messages LEFT JOIN photos USING(seq) WHERE key=?', key);
    if (old) {
      check(
        old.text === text && !!old.jpeg === !!photo && (!photo || digest(old.jpeg) === digest(photo)),
        409,
      );
      return old.seq;
    }
    if (db.get('taskConfirm')) {
      const answered = confirmTask(db, key, text, photo, readTasks(db));
      if (answered !== undefined) return answered;
    }
    let fast;
    if (!photo) {
      try {
        fast = answer(db, text);
      } catch {
        /* The optional shortcut must not discard an incoming report. */
      }
    }
    const seq = db.post(key, 'user', text, fast ? 'done' : 'dot');
    if (fast) db.post('reply:' + key, 'assistant', fast);
    if (photo) db.run('INSERT INTO photos(seq,jpeg) VALUES(?,?)', seq, photo);
    return seq;
  });
}

export async function phone(db, env, request, listen) {
  const { pathname: path, searchParams: p } = new URL(request.url);
  if (path === '/api/sos') return sos(db, request, listen);
  if (request.method === 'GET') {
    if (path === '/api/health') return json({ ok: true, stt: !!env.GROQ_API_KEY, lan: [], version: 2 });
    if (path === '/api/schedule') return json(schedule(db, day()));
    if (path === '/api/day') {
      const date = p.get('date') ?? day();
      check(
        /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) && day(Date.parse(date)) === date,
        422,
      );
      const result = diary(db, date);
      for (const e of result.entries) delete e.fields;
      return json(result);
    }
    if (path === '/api/thread') return json(thread(db, p));
    if (['/api/wait', '/api/out'].includes(path)) return wait(db, p, listen, request.signal);
    if (path.startsWith('/api/photo/')) {
      const current = db.epoch();
      const jpeg = await compact(getPhoto(db, path.slice(11)), 480, 24000);
      check(current === db.epoch(), 404);
      return json({ jpeg: Buffer.from(jpeg).toString('base64') });
    }
  }
  check(request.method === 'POST', 404);
  if (path === '/api/reset') {
    clearThread(db);
    return json({ ok: true });
  }
  // A clear during upload, image processing, or transcription closes this turn.
  const epoch = db.epoch();
  const raw = await request.arrayBuffer();
  check(db.epoch() === epoch, 409);
  if (path === '/api/caption') return json({ text: await recognize(env, raw) });
  const key = request.headers.get('x-request-id');
  check(key && !key.startsWith('sos-') && /^[a-z0-9-]{16,64}$/.test(key));
  const prior = db.retired(key);
  if (prior) {
    check(prior.seq > 0, 409);
    return json({ ok: true, seq: prior.seq }, 202);
  }
  let text,
    photo = null;
  if (path === '/api/in') {
    try {
      text = JSON.parse(new TextDecoder().decode(raw)).text;
    } catch {
      throw new HttpError(400);
    }
    // An outdated SOS client must never fall back to the chat.
    check(!/^SOS(?:｜本人が話せないとき|アプリの自動照会)/.test(text), 409);
  } else if (path === '/api/photo') {
    check(raw.byteLength >= 3);
    const n = new DataView(raw).getUint16(0);
    check(n <= 4000 && n + 2 < raw.byteLength && raw.byteLength - n - 2 <= 48000);
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw.slice(2, 2 + n)).trim() || 'Photo';
      photo = await compact(raw.slice(2 + n));
    } catch {
      throw new HttpError(422);
    }
    check(db.epoch() === epoch, 409);
  } else if (path === '/api/voice') {
    const upload = { key, epoch, headers: request.headers, audio: raw };
    const { offset, seq } = await uploadVoice(db, env, upload, (transcript) => submit(db, key, transcript));
    if (offset !== undefined)
      return Response.json({ offset }, { headers: { 'X-Upload-Offset': String(offset) } });
    return json({ ok: true, seq }, 202);
  } else throw new HttpError(404);
  const seq = submit(db, key, text, photo);
  return json({ ok: true, seq }, 202);
}
