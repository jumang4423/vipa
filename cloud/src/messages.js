// Requests start in dot, wait for a reply, and may transfer to a Google task.
// A task still blocks the queue, but Dot can no longer act on that request.
// Legacy Mac codex requests count as pending without being dispatched here.
import { HttpError } from './util.js';

const dotStages = "'dot','waiting'";
const jobStages = dotStages + ",'task'";
const pendingStages = jobStages + ",'codex'";

export function pending(db) {
  return db.one(
    `SELECT min(ts) AS ts FROM messages WHERE epoch=? AND stage IN (${pendingStages})`,
    db.epoch(),
  ).ts;
}

export function hasPending(db) {
  return pending(db) != null;
}

export function nextMessage(db) {
  return db.one(
    `SELECT * FROM messages WHERE epoch=? AND stage IN (${jobStages}) ORDER BY seq LIMIT 1`,
    db.epoch(),
  );
}

export function openRequest(db, key) {
  if (key.startsWith('sos-')) {
    return db.one('SELECT key,ts FROM sos_requests WHERE key=? AND answer IS NULL AND ts>?', key, Date.now() - 360000);
  }
  return db.one(
    `SELECT * FROM messages WHERE key=? AND role='user' AND epoch=? AND stage IN (${dotStages})`,
    key,
    db.epoch(),
  );
}

export function openRequestPhoto(db, key) {
  return db.one(
    `SELECT jpeg FROM photos JOIN messages USING(seq) WHERE key=? AND epoch=? AND stage IN (${dotStages})`,
    key,
    db.epoch(),
  )?.jpeg;
}

export function getPhoto(db, id) {
  const photo = db.one(
    'SELECT jpeg FROM photos JOIN messages USING(seq) WHERE key=? AND epoch=?',
    id,
    db.epoch(),
  );
  if (!photo) throw new HttpError(404, 'Photo unavailable');
  return photo.jpeg;
}

// Call inside the transaction that authorizes the reply and any attachments.
export function finish(db, key, text) {
  const seq = db.post('reply:' + key, 'assistant', text);
  db.run("UPDATE messages SET stage='done' WHERE key=?", key);
  return seq;
}

export function clearThread(db) {
  db.transaction(() => {
    db.set('epoch', db.epoch() + 1);
    if (!db.get('taskJob')?.chat) db.run("DELETE FROM state WHERE k='taskJob'");
    db.run("DELETE FROM state WHERE k='taskConfirm'");
    db.run(`UPDATE messages SET stage='closed' WHERE stage IN (${pendingStages})`);
  });
}
