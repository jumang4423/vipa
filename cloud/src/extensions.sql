CREATE TABLE IF NOT EXISTS chunks(key TEXT, pos INTEGER, size INTEGER, data BLOB, ts INTEGER, PRIMARY KEY(key,pos));
CREATE INDEX IF NOT EXISTS chunks_time ON chunks(ts);
CREATE INDEX IF NOT EXISTS alarms_due ON alarms(sent,at);
CREATE INDEX IF NOT EXISTS messages_latest ON messages(epoch,seq);
