// The phone sends a whole M4A file or retries individual 64 KiB chunks.
// Captions only use recognize(). Dictation also posts the transcript once.
import { check, digest, now } from './util.js';

export const MAX_VOICE_BYTES = 14_000_000;
const chunkSize = 65_536;

function appendChunk(db, key, offset, size, bytes) {
  check(
    Number.isInteger(size) &&
      Number.isInteger(offset) &&
      size <= MAX_VOICE_BYTES &&
      offset >= 0 &&
      offset < size &&
      bytes.byteLength === Math.min(chunkSize, size - offset) &&
      offset % chunkSize === 0,
  );
  const last = db.one(
    'SELECT pos+length(data) AS have, size FROM chunks WHERE key=? ORDER BY pos DESC LIMIT 1',
    key,
  );
  const have = last?.have ?? 0;
  if (last) check(size === last.size, 409);
  if (offset > have) return have;
  if (offset < have) {
    const prev = db.one('SELECT data FROM chunks WHERE key=? AND pos=?', key, offset);
    check(prev && digest(prev.data) === digest(bytes), 409);
  } else db.run('INSERT INTO chunks VALUES(?,?,?,?,?)', key, offset, size, bytes, now());
  const received = Math.max(have, offset + bytes.byteLength);
  if (received < size) return received;
  const audio = new Uint8Array(size);
  for (const row of db.all('SELECT pos,data FROM chunks WHERE key=?', key))
    audio.set(new Uint8Array(row.data), row.pos);
  return audio.buffer;
}

export async function recognize(env, audio) {
  check(env.GROQ_API_KEY, 422);
  check(audio.byteLength >= 1200);
  const form = new FormData();
  form.set('model', 'whisper-large-v3-turbo');
  form.set('temperature', '0');
  form.set('response_format', 'verbose_json');
  if (['ja', 'en'].includes(env.LANGUAGE)) form.set('language', env.LANGUAGE);
  else form.set('prompt', 'こんにちは。 Hello, how are you? 今日はどうですか？ See you tomorrow.');
  form.set('file', new Blob([audio], { type: 'audio/mp4' }), 'rec.m4a');
  const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
    headers: { Authorization: 'Bearer ' + env.GROQ_API_KEY },
    body: form,
  });
  check(response.ok, 502);
  const data = await response.json(),
    text = data.text?.trim();
  check(
    text &&
      !/^(?:[^\p{L}\p{N}]+|ご視聴ありがとうございました。?)$/u.test(text) &&
      !(data.segments?.length && data.segments.every((s) => s.no_speech_prob > 0.75)),
    422,
  );
  return text;
}

// The handset may retry before Groq finishes. Share just the resulting sequence
// number for identical audio, never an in-flight response body or another owner's work.
const transcriptions = new WeakMap();
export async function uploadVoice(db, env, { key, epoch, headers, audio }, submit) {
  check(env.GROQ_API_KEY, 422);
  const old = db.one("SELECT seq FROM messages WHERE role='user' AND key=?", key);
  if (old) return { seq: old.seq };
  if (headers.has('x-upload-offset')) {
    const offset = headers.get('x-upload-offset');
    const size = headers.get('x-upload-size');
    check(/^\d+$/.test(offset) && /^\d+$/.test(size));
    audio = appendChunk(db, key, +offset, +size, audio);
    if (typeof audio === 'number') return { offset: audio };
  }

  let jobs = transcriptions.get(db);
  if (!jobs) transcriptions.set(db, (jobs = new Map()));
  const hash = digest(audio);
  const active = jobs.get(key);
  if (active) {
    check(active.epoch === epoch && active.hash === hash, 409);
    return active.result;
  }
  const result = recognize(env, audio)
    .then((text) => {
      check(db.epoch() === epoch, 409);
      const seq = submit(text);
      db.run('DELETE FROM chunks WHERE key=?', key);
      return { seq };
    })
    .catch((error) => {
      if (error.status < 500) db.run('DELETE FROM chunks WHERE key=?', key);
      throw error;
    })
    .finally(() => jobs.delete(key));
  jobs.set(key, { epoch, hash, result });
  return result;
}
