// A phone turn remains pending while the private Google script collects the change.
// Never retry a claimed write. A lost Google response may mean the change succeeded.
import { check, digest, dump, now, reportedAt, uid } from './util.js';
import { finish } from './messages.js';

const timeout = 300_000;
const confirm = /^(?:はい[、,。\s]*削除して(?:ください)?|yes[,\s]+delete it)[。.!！]?$/i;
const cancel = /^(?:いいえ|やめて|やめる|キャンセル|取り消し|削除しない(?:で)?|no|cancel)[。.!！]?$/i;
const uncertain = 'Google Tasksへの反映を確認できません。再送前に一覧をご確認ください。';

export function writable(db) {
  return !!db.get('tasksKey') && now() - db.get('tasksPollAt', 0) < 3 * 60_000;
}

function sameTask(a, b) {
  return (
    a.title === b.title &&
    (a.due ?? null) === (b.due ?? null) &&
    (a.deadline ?? null) === (b.deadline ?? null)
  );
}

function findTarget(snapshot, change) {
  if (!snapshot.open) throw new Error('Google Tasks unavailable');
  const rows = change.action === 'delete' ? snapshot.open.concat(snapshot.recent ?? []) : snapshot.open;
  const matches = rows.filter((item) => item.ref === change.ref && !item.readonly);
  if (!change.ref || matches.length !== 1) throw new Error('Read the current task reference again');
  const task = matches[0];
  if (rows.some((other) => other !== task && sameTask(other, task)))
    throw new Error('Ambiguous tasks. Ask which one before changing anything');
  return task;
}

function enqueue(db, key, change, title) {
  const expires = now() + timeout;
  db.set('taskJob', { id: uid(), key, epoch: db.epoch(), expires, change, title });
  db.run("UPDATE messages SET stage='task',wake=? WHERE key=?", expires / 1000, key);
}

function taskLabel(task) {
  const dates = [task.due && '予定 ' + task.due, task.deadline && '期限 ' + task.deadline].filter(Boolean);
  return '「' + (task.title || '無題') + '」' + (dates.length ? '（' + dates.join('、') + '）' : '');
}

function validateChange(db, snapshot, change) {
  if (!writable(db) || !snapshot.open) throw new Error('Google Tasks sync unavailable');
  if (db.get('taskJob')) throw new Error('Another operation is pending or already recorded');
  if ('title' in change) {
    change.title = change.title.trim();
    if (!change.title || /[\u0000-\u001f]/.test(change.title)) throw new Error('Invalid title');
  }
  const target = change.action === 'create' ? null : findTarget(snapshot, change);
  if (change.action === 'create' || change.action === 'edit') {
    const updated = { ...target, ...change };
    if (snapshot.open.some((item) => item !== target && sameTask(item, updated)))
      throw new Error('A matching task already exists');
  }
  return target;
}

// Chat receipts contain no task text. A retry can only observe the same operation.
export function chatTaskStatus(db, key) {
  const row = db.one('SELECT status,expires FROM chat_tasks WHERE key=?', digest(key));
  if (!row) return { status: 'not_found' };
  if (row.expires && row.expires <= now()) {
    if (row.status === 'confirmation_required') return { status: 'expired' };
    return { status: db.get('taskJob')?.claimed ? 'unknown' : 'failed' };
  }
  return { status: row.status };
}

export function chatTask(db, args, snapshot) {
  const { request_id: key, confirmation, ...change } = args;
  const token = digest(key);
  const hash = digest(dump(change));
  const old = db.one('SELECT * FROM chat_tasks WHERE key=?', token);
  if (old && old.hash !== hash) throw new Error('Chat request ID already used');
  if (old && old.status !== 'confirmation_required') return chatTaskStatus(db, key);
  if (old && now() >= old.expires) return { status: 'expired' };
  if (confirmation && confirmation !== old?.confirmation) throw new Error('Invalid confirmation');
  const target = validateChange(db, snapshot, change);
  const expires = now() + timeout;
  if (change.action === 'delete' && !confirmation) {
    const code = old?.confirmation ?? uid();
    if (!old)
      db.run("INSERT INTO chat_tasks VALUES(?,?,'confirmation_required',?,?)", token, hash, code, expires);
    return {
      status: 'confirmation_required',
      question: 'Google Tasksの' + taskLabel(target) + 'を削除しますか？',
      confirmation: code,
    };
  }
  db.run("INSERT OR REPLACE INTO chat_tasks VALUES(?,?,'pending',NULL,?)", token, hash, expires);
  db.set('taskJob', { id: uid(), chat: true, key, change, expires });
  return { status: 'pending' };
}

function closeChat(db, job, status) {
  db.run('UPDATE chat_tasks SET status=?, expires=NULL WHERE key=?', status, digest(job.key));
  db.run("DELETE FROM state WHERE k='taskJob'");
}

export function expireChatTasks(db) {
  const job = db.get('taskJob');
  if (job?.chat && job.expires <= now()) closeChat(db, job, job.claimed ? 'unknown' : 'failed');
  db.run(
    "UPDATE chat_tasks SET status='expired',confirmation=NULL,expires=NULL WHERE status='confirmation_required' AND expires<=?",
    now(),
  );
}

// Called inside the MCP transaction, after checking policy and the open phone request.
export function queueTask(db, row, args, snapshot) {
  if (db.one('SELECT 1 FROM operations WHERE key=?', row.key))
    throw new Error('Another operation is pending or already recorded');
  if (db.one('SELECT 1 FROM photos WHERE seq=?', row.seq)) throw new Error('Use a direct phone request');
  const { request_id, policy_receipt, ...change } = args;
  const target = validateChange(db, snapshot, change);
  if (change.action === 'delete') {
    if (db.one("SELECT 1 FROM messages WHERE epoch=? AND seq>? AND role='user'", row.epoch, row.seq))
      throw new Error('Newer phone turn already received');
    const prompt =
      'Google Tasksの' +
      taskLabel(target) +
      'を削除しますか？\n「はい、削除して」か「いいえ」と答えてください。';
    finish(db, row.key, prompt);
    db.set('taskConfirm', { epoch: row.epoch, seq: row.seq, at: now(), ref: change.ref });
    return 'Confirmation requested on phone. Stop without another reply.';
  }
  enqueue(db, row.key, change, change.title ?? target.title);
  return 'Pending. VIPA will send the result after Google responds. Do not send a second reply.';
}

// Only the next authenticated handset input can authorize deletion. No model can
// fabricate that follow-up with a tool argument, quotation, transcript or photo.
export function confirmTask(db, key, text, photo, snapshot) {
  const pending = db.get('taskConfirm');
  if (!pending) return;
  db.run("DELETE FROM state WHERE k='taskConfirm'");
  if (photo) return;
  const words = text.normalize('NFKC').trim();
  if (!confirm.test(words) && !cancel.test(words)) return;
  const seq = db.post(key, 'user', text);
  const change = { action: 'delete', ref: pending.ref };
  let task;
  if (
    confirm.test(words) &&
    pending.epoch === db.epoch() &&
    now() - pending.at < timeout &&
    reportedAt(key, now()) >= pending.at - 2000 &&
    writable(db) &&
    !db.get('taskJob') &&
    !db.one(
      "SELECT 1 FROM messages WHERE epoch=? AND role='user' AND seq>? AND seq<?",
      db.epoch(),
      pending.seq,
      seq,
    )
  ) {
    try {
      task = findTarget(snapshot, change);
    } catch {
      /* Changed while awaiting confirmation. */
    }
  }
  if (task) enqueue(db, key, change, task.title);
  else
    finish(
      db,
      key,
      cancel.test(words) ? '削除を取り消しました。' : '対象か確認期限が変わったため、削除していません。',
    );
  return seq;
}

function activeJob(db, job, marginMs = 0) {
  return (
    db.get('active') &&
    now() + marginMs < job.expires &&
    (job.chat ||
      (job.epoch === db.epoch() && db.one("SELECT 1 FROM messages WHERE key=? AND stage='task'", job.key)))
  );
}

export function pullTask(db) {
  db.set('tasksPollAt', now());
  const job = db.get('taskJob');
  if (!job || job.claimed || !activeJob(db, job)) return {};
  db.set('taskJob', { ...job, claimed: true });
  return { job: { id: job.id, ...job.change } };
}

// Refreshing all lists can take time. Check that the owner has not cleared
// the turn and leave a margin to complete the Google request before expiry.
export function commitTask(db, id) {
  const job = db.get('taskJob');
  check(job?.claimed && job.id === id && !job.committed && activeJob(db, job, 15_000), 409);
  db.set('taskJob', { ...job, committed: true });
}

export function finishTask(db, result) {
  const job = db.get('taskJob');
  check(
    job &&
      job.claimed &&
      job.id === result?.id &&
      (job.chat || job.epoch === db.epoch()) &&
      now() < job.expires,
    409,
  );
  check(result.status !== 'ok' || job.committed, 409);
  if (!result.snapshot && result.status !== 'failed') db.run("DELETE FROM state WHERE k='tasksSnapshot'");
  if (job.chat) {
    check(['ok', 'failed', 'stale', 'unknown'].includes(result.status));
    return closeChat(db, job, result.status);
  }
  const { action, ...updates } = job.change;
  const label = taskLabel({ title: job.title, ...updates });
  const verb = { edit: '変更', create: '追加', complete: '完了', delete: '削除' }[action];
  const cleared = [updates.due === null && '予定日', updates.deadline === null && '期限'].filter(Boolean);
  const text = {
    ok: label + 'を' + verb + 'しました。' + (cleared.length ? cleared.join('と') + 'を外しました。' : ''),
    stale: '対象が変更されたため、操作していません。最新の一覧をご確認ください。',
    failed: 'Google Tasksで操作できませんでした。',
    unknown: uncertain,
  };
  check(Object.hasOwn(text, result.status));
  finish(db, job.key, text[result.status]);
  db.run("DELETE FROM state WHERE k='taskJob'");
}

export function expireTask(db, message) {
  const job = db.get('taskJob');
  if (job?.key === message.key) db.run("DELETE FROM state WHERE k='taskJob'");
  finish(db, message.key, job?.claimed ? uncertain : 'Google Tasksと接続できず、操作を中止しました。');
}
