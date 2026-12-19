import { now } from './util.js';
import schema from '../../server/schema.sql';
import extensions from './extensions.sql';

export function setup(storage) {
  storage.sql.exec(schema + '\n' + extensions);
  return new Database(storage);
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
  post(key, role, text, stage = 'done') {
    const row = this.one('SELECT seq,role,text FROM messages WHERE key=?', key);
    if (row) {
      if (row.role !== role || row.text !== text) throw new Error('request id reused');
      return row.seq;
    }
    return this.one(
      'INSERT INTO messages(key,epoch,role,text,ts,stage) VALUES(?,?,?,?,?,?) RETURNING seq',
      key,
      this.epoch(),
      role,
      text,
      now(),
      stage,
    ).seq;
  }
}
