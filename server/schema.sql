create table if not exists diary(id text primary key,day text,body text,rev integer default 1,deleted integer default 0);
create index if not exists diary_day on diary(day) where deleted=0;
create table if not exists review_cache(period text,day text,body text not null,primary key(period,day));
create trigger if not exists review_insert after insert on diary begin
    delete from review_cache where day>=new.day;
end;
create trigger if not exists review_change after update on diary begin
    delete from review_cache where day>=min(old.day,new.day);
end;
create trigger if not exists review_delete after delete on diary begin
    delete from review_cache where day>=old.day;
end;
create table if not exists original(path text primary key,body text,sha text);
create table if not exists archive(mid integer primary key,sid text,ts real,role text,content text);
create table if not exists sessions(sid text primary key,started real,ended real);
create table if not exists state(k text primary key,v text);
insert or ignore into state values('epoch','1');
create table if not exists messages(seq integer primary key autoincrement,key text unique,epoch integer,role text,text text,ts integer,stage text default 'done',tries integer default 0,wake real default 0);
create table if not exists cleared(token text primary key,seq integer not null);
create index if not exists cleared_cursor on cleared(seq);
create table if not exists photos(seq integer primary key references messages(seq),jpeg blob not null);
create table if not exists photo_sources(seq integer primary key references photos(seq), source_key text not null, overlay text);
create table if not exists policy_reads(token text primary key, revision text, started real, expires real);
create table if not exists event_policy(token text primary key, revision text, receipt text, expires real);
create table if not exists operations(key text primary key,hash text,result text);
create table if not exists notices(token text primary key, created real not null);
create index if not exists messages_pending on messages(epoch,stage,seq);
create table if not exists alarms(key text primary key,at real,text text,sent int default 0);
create table if not exists subscriptions(id text primary key,url text,secret text,expires real);
create table if not exists oauth(key text primary key,data text,expires real);
