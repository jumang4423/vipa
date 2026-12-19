import { DatabaseSync } from 'node:sqlite';
import { setup } from '../src/db.js';

export function database() {
  const sqlite = new DatabaseSync(':memory:');
  const storage = {
    sql: {
      exec(sql, ...args) {
        if (!args.length && /create table if not exists diary/i.test(sql)) return sqlite.exec(sql);
        const rows = sqlite
          .prepare(sql)
          .all(...args.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v)))
          .map((r) => ({ ...r }));
        return { toArray: () => rows };
      },
    },
    transactionSync(callback) {
      sqlite.exec('SAVEPOINT operation');
      try {
        const result = callback();
        sqlite.exec('RELEASE operation');
        return result;
      } catch (e) {
        sqlite.exec('ROLLBACK TO operation; RELEASE operation');
        throw e;
      }
    },
  };
  return setup(storage);
}
