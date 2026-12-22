// Requests start in dot, wait for a reply, and may transfer to a Google task.
// A task still blocks the queue, but Dot can no longer act on that request.
// Legacy Mac codex requests count as pending without being dispatched here.
import { digest, HttpError } from './util.js';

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

// Run inside the same transaction as reset or restore. Only keys are read
// into JS. No message bodies or photos are materialized during cleanup.
export function purgeCleared(db) {
  const epoch = db.epoch();
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid chat epoch');
  const older = 'SELECT seq FROM messages WHERE epoch < ?';
  if (!db.one(older + ' LIMIT 1', epoch)) return;
  // Keep batches below the SQLite binding limit and bound memory on large histories.
  let cursor = 0;
  for (;;) {
    const rows = db.all('SELECT key,seq FROM messages WHERE epoch < ? AND seq>? ORDER BY seq LIMIT 40', epoch, cursor);
    if (!rows.length) break;
    db.run(
      'INSERT OR IGNORE INTO cleared VALUES ' + rows.map(() => '(?,?)').join(','),
      ...rows.flatMap(({ key, seq }) => [digest(key), seq]),
    );
    cursor = rows.at(-1).seq;
  }
  db.run('DELETE FROM photo_sources WHERE seq IN (' + older + ')', epoch);
  db.run('DELETE FROM photos WHERE seq IN (' + older + ')', epoch);
  db.run('DELETE FROM messages WHERE epoch < ?', epoch);
  for (const table of ['event_policy', 'policy_reads'])
    db.run('DELETE FROM ' + table + ' WHERE EXISTS (SELECT 1 FROM cleared c WHERE c.token=' + table + '.token)');
}

export function clearThread(db) {
  db.transaction(() => {
    db.set('epoch', db.epoch() + 1);
    if (!db.get('taskJob')?.chat) db.run("DELETE FROM state WHERE k='taskJob'");
    db.run("DELETE FROM state WHERE k='taskConfirm'");
    for (const { key } of db.all('SELECT DISTINCT key FROM chunks'))
      db.run('INSERT OR IGNORE INTO cleared VALUES(?,-1)', digest(key));
    db.run('DELETE FROM chunks');
    purgeCleared(db);
  });
}
