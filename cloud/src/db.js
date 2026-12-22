import { purgeCleared } from './messages.js';
import { digest, now } from './util.js';
import schema from '../../server/schema.sql';
import extensions from './extensions.sql';

export function setup(storage) {
  storage.sql.exec(schema + '\n' + extensions);
  const db = new Database(storage);
  db.transaction(() => purgeCleared(db));
  return db;
}
class Database {
  constructor(storage) {
    this.storage = storage;
  }
  transaction(callback) {
    return this.storage.transactionSync(callback);
  }
  all(sql, ...args) {
    return this.storage.sql.exec(sql, ...args).toArray();
  }
  one(sql, ...args) {
    return this.all(sql, ...args)[0];
  }
  run(sql, ...args) {
    this.storage.sql.exec(sql, ...args);
  }
  get(key, fallback = null) {
    const row = this.one('SELECT v FROM state WHERE k=?', key);
    return row ? JSON.parse(row.v) : fallback;
  }
  set(key, value) {
    this.run('INSERT OR REPLACE INTO state(k,v) VALUES(?,?)', key, JSON.stringify(value));
  }
  epoch() {
    return Number(this.get('epoch', 1));
  }
  // A restored empty thread still needs a cursor above every retired message.
  tip() {
    return this.one(`SELECT max(0, coalesce((SELECT max(seq) FROM messages),0),
      coalesce((SELECT max(seq) FROM cleared),0)) AS tip`).tip;
  }
  retired(key) {
    return this.one('SELECT seq FROM cleared WHERE token=?', digest(key));
  }
  post(key, role, text, stage = 'done') {
    const prior = this.retired(key);
    if (prior) return prior.seq;
    const row = this.one('SELECT seq,role,text FROM messages WHERE key=?', key);
    if (row) {
      if (row.role !== role || row.text !== text) throw new Error('request id reused');
      return row.seq;
    }
    return this.one(
      'INSERT INTO messages(seq,key,epoch,role,text,ts,stage) VALUES(?,?,?,?,?,?,?) RETURNING seq',
      this.tip() + 1,
      key,
      this.epoch(),
      role,
      text,
      now(),
      stage,
    ).seq;
  }
}
