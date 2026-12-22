CREATE TABLE IF NOT EXISTS sos_requests(key TEXT PRIMARY KEY, hash TEXT NOT NULL, ts INTEGER NOT NULL, answer TEXT);
CREATE TABLE IF NOT EXISTS chunks(key TEXT, pos INTEGER, size INTEGER, data BLOB, ts INTEGER, PRIMARY KEY(key,pos));
CREATE INDEX IF NOT EXISTS chunks_time ON chunks(ts);
CREATE INDEX IF NOT EXISTS alarms_due ON alarms(sent,at);
CREATE INDEX IF NOT EXISTS messages_latest ON messages(epoch,seq);
CREATE TABLE IF NOT EXISTS chat_tasks(key TEXT PRIMARY KEY, hash TEXT NOT NULL, status TEXT NOT NULL, confirmation TEXT, expires INTEGER);
CREATE INDEX IF NOT EXISTS chat_tasks_expiry ON chat_tasks(expires) WHERE status='confirmation_required';
