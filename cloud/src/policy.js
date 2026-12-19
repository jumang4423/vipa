import { instructions } from './task-tool.js';
import { openRequest } from './messages.js';
import { randomBytes } from 'node:crypto';
import criteria from '../../server/criteria.md';
import philosophy from '../../server/philosophy.md';
import { digest, dump, matches, now } from './util.js';

// Preserve the shared rules while describing where this deployment actually stores records.
const texts = {
  criteria:
    criteria.trim().replaceAll('the Mac', 'the VIPA server').replaceAll('The Mac', 'The VIPA server') +
    '\n\n' +
    instructions,
  philosophy: philosophy
    .trim()
    .replace(
      /The default Mac path is .*?\(.*?for a custom installation\)\./,
      'This SQLite database lives in a Cloudflare Durable Object. The Mac file `~/.vipa/data/life.sqlite` is a pre-migration copy only.',
    ),
};
let revision;

export function readPolicy() {
  if (!texts.criteria || !texts.philosophy) throw new Error('VIPA policy unavailable');
  revision ??= digest(dump(texts)).slice(0, 16);
  return { revision, ...texts };
}

export function fetchPolicy(db, requestId) {
  const doc = readPolicy();
  const started = now() / 1000;
  db.run('delete from policy_reads where expires<=?', started);
  db.run(
    'insert or replace into policy_reads(token,revision,started,expires) values(?,?,?,?)',
    digest(requestId),
    doc.revision,
    started,
    started + 600,
  );
  return doc;
}

// Retries of the same event carry the same proof without extending its lifetime.
export function envelope(db, requestId) {
  const doc = readPolicy();
  const token = digest(requestId);
  const started = now() / 1000;
  db.run('delete from event_policy where expires<=?', started);
  let receipt = db.one(
    'select receipt from event_policy where token=? and revision=?',
    token,
    doc.revision,
  )?.receipt;
  if (!receipt) {
    receipt = randomBytes(12).toString('hex');
    db.run(
      'insert or replace into event_policy(token,revision,receipt,expires) values(?,?,?,?)',
      token,
      doc.revision,
      receipt,
      started + 600,
    );
  }
  return doc.criteria + '\n\n' + doc.philosophy + '\n\nPolicy receipt: ' + receipt;
}

export function requirePolicy(db, requestId, notice = false, receipt = null) {
  const token = digest(requestId);
  const { revision } = readPolicy();
  const at = now() / 1000;
  // A phone ID can never authorize a notice, even after the thread was cleared.
  const message = notice
    ? db.one("SELECT 1 FROM messages WHERE key=? AND role='user'", requestId)
    : openRequest(db, requestId);
  if (receipt != null && !notice) {
    const row = db.one(
      'select receipt from event_policy where token=? and revision=? and expires>?',
      token,
      revision,
      at,
    );
    if (!message || !matches(receipt, row?.receipt)) {
      throw new Error('Invalid or stale policy receipt. Read vipa_criteria for this request.');
    }
    return message;
  }

  const read = db.one(
    'select started from policy_reads where token=? and revision=? and expires>?',
    token,
    revision,
    at,
  );
  if (!read) throw new Error('Call vipa_criteria with this request_id and apply both documents first.');
  if (notice) {
    if (message) throw new Error('A phone request cannot authorize a proactive notice');
  } else if (!message || message.ts > Math.round(read.started * 1000)) {
    throw new Error('Read vipa_criteria for an open phone request');
  }
  return message;
}
