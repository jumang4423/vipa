import { deliverSos } from './events.js';
import { check, digest, now } from './util.js';

// The phone token is checked by the Worker. Only the originating request ID
// can retrieve its answer. Neither prompt nor response enters the chat queue.
export async function sos(db, request, listen) {
  const id = request.headers.get('x-request-id');
  check(id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id));
  const key = 'sos-' + id;
  if (request.method === 'POST') {
    const body = await request.json().catch(() => null);
    const text = body?.text;
    check(typeof text === 'string' && text.startsWith('SOS｜') && text.length <= 4000);
    const hash = digest(text);
    const prior = db.one('SELECT hash FROM sos_requests WHERE key=?', key);
    if (prior) {
      check(prior.hash === hash, 409);
    } else {
      const ts = now();
      db.run('INSERT INTO sos_requests(key,hash,ts) VALUES(?,?,?)', key, hash, ts);
      try {
        await deliverSos(db, key, text, ts);
      } catch {
        db.run('DELETE FROM sos_requests WHERE key=? AND answer IS NULL', key);
        check(false, 503);
      }
    }
    return Response.json({ accepted: true }, { status: 202 });
  }
  check(request.method === 'GET', 405);
  const deadline = now() + 15000;
  for (;;) {
    const row = db.one('SELECT ts,answer FROM sos_requests WHERE key=?', key);
    check(row, 404);
    check(now() - row.ts < 360000, 410);
    if (row.answer !== null) return Response.json({ answer: row.answer });
    const ms = deadline - now();
    if (ms <= 0 || request.signal.aborted || !(await listen(ms, request.signal)))
      return Response.json({ answer: null });
  }
}
