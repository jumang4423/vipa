import datetime as dt
import hashlib
import json
import os
import re
import sqlite3
import threading
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

ROOT = Path(os.environ.get("VIPA_HOME", Path.home() / ".vipa"))
DATA = ROOT / "data"
HERE = Path(__file__).resolve().parent
TZ = dt.timezone(dt.timedelta(hours=9))


def now():
    return dt.datetime.now(TZ)


def day():
    return now().date().isoformat()


def reported_at(key, received_ms):
    """KYF39 Outbox names each send with its creation time and a random UUID."""
    if re.fullmatch(
        r"\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}",
        key,
    ):
        sent_ms = int(key[:13])
        if 0 <= received_ms - sent_ms <= 7 * 86400000:
            received_ms = sent_ms
    return dt.datetime.fromtimestamp(received_ms / 1000, TZ)


def uid():
    return uuid.uuid4().hex


def dump(o):
    return json.dumps(o, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(s):
    return hashlib.sha256(s.encode()).hexdigest()


def conf():
    return json.loads((ROOT / "settings.json").read_text())


# Only wake readers after a successful commit. The worker and HTTP long polls
# share a process. Timeouts still cover writes from other processes.
changed = threading.Event()


class Connection(sqlite3.Connection):
    posted = False


listeners = set()
listener_lock = threading.Lock()


def announce():
    changed.set()
    with listener_lock:
        for loop, event in listeners:
            if not loop.is_closed():
                loop.call_soon_threadsafe(event.set)


@contextmanager
def db(write=False):
    c = sqlite3.connect(DATA / "life.sqlite", timeout=15, factory=Connection)
    c.row_factory = sqlite3.Row
    try:
        with c:
            if write:
                c.execute("BEGIN IMMEDIATE")
            c.posted = False
            yield c
        if c.posted:
            announce()
    finally:
        c.close()


def backup(c):
    folder = ROOT / "backups"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / f"life-{now():%Y%m%d-%H%M%S}-{uid()[:8]}.sqlite"
    path.touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(path)) as dest:
        c.backup(dest)
        if dest.execute("pragma quick_check").fetchone()[0] != "ok":
            raise ValueError("SQLite backup verification failed")
    return path


def init():
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    with db() as c:
        tables = {
            r[0] for r in c.execute("select name from sqlite_master where type='table'")
        }
        if "diary" in tables and "review_cache" not in tables:
            backup(c)
        c.executescript("""
        pragma journal_mode=WAL;
        begin immediate;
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
        commit;
        """)


def epoch(c):
    return int(c.execute("select v from state where k='epoch'").fetchone()[0])


def post(c, key, role, text, stage="done"):
    prior = c.execute(
        "select seq,role,text from messages where key=?", (key,)
    ).fetchone()
    if prior:
        if (prior["role"], prior["text"]) != (role, text):
            raise ValueError("request id reused")
        return prior["seq"]
    c.execute(
        "insert into messages(key,epoch,role,text,ts,stage) values(?,?,?,?,?,?)",
        (key, epoch(c), role, text, int(now().timestamp() * 1000), stage),
    )
    c.posted = True
    return c.execute("select last_insert_rowid()").fetchone()[0]


def pending(c):
    return c.execute(
        "select min(ts) from messages where epoch=? and stage in ('dot','waiting','codex')",
        (epoch(c),),
    ).fetchone()[0]


def quiet(at, routine):
    minute = at.astimezone(TZ).strftime("%H:%M")
    windows = routine.get("quiet_hours", [])
    if not isinstance(windows, list):
        return False
    for pair in windows:
        if not isinstance(pair, list) or len(pair) != 2:
            continue
        if not all(
            isinstance(x, str)
            and len(x) == 5
            and x[2] == ":"
            and x[:2].isdigit()
            and x[3:].isdigit()
            and x[:2] < "24"
            and x[3:] < "60"
            for x in pair
        ):
            continue
        start, end = pair
        if start <= minute < end or (start > end and (minute >= start or minute < end)):
            return True
    return False


def wire_message(row):
    msg = dict(row)
    key = msg.pop("key")
    if msg.pop("has_photo", False):
        msg["photo"] = key
    if key.startswith(("reply:probe-", "timeout:probe-", "failed:probe-")):
        msg["quiet"] = True
    if key.startswith(("daily:", "notice:", "event:")):
        current = now()
        routine = schedule(str(current.date()), [])
        if quiet(current, routine) or (
            "ts" in msg
            and quiet(dt.datetime.fromtimestamp(msg["ts"] / 1000, TZ), routine)
        ):
            msg["quiet"] = True
        if key.startswith("daily:") and "ts" in msg:
            sent = dt.datetime.fromtimestamp(msg["ts"] / 1000, TZ)
            if current.date() != sent.date() or current - sent >= dt.timedelta(
                minutes=30
            ):
                msg["quiet"] = True
    if key.startswith(("event:", "alarm:")):
        msg["alert_id"] = digest(key)
    if key.startswith("event:"):
        msg["calendar"] = True
    return msg


def inbox(c, since):
    # A restored backup may have fewer messages than the handset has seen.
    if since:
        tip = c.execute("select coalesce(max(seq),0) from messages").fetchone()[0]
        if since > tip:
            return dict(messages=[], pending=pending(c), last=tip, rewind=True)
    rows = [
        wire_message(x)
        for x in c.execute(
            "select seq,role,text,ts,key,photos.seq is not null as has_photo from messages left join photos using(seq) where epoch=? and seq>? order by seq limit 100",
            (epoch(c), since),
        )
    ]
    return dict(
        messages=rows, pending=pending(c), last=rows[-1]["seq"] if rows else since
    )


def diary(c, date, *, include_source=False):
    entries = [
        dict(json.loads(r["body"]), rev=r["rev"])
        for r in c.execute(
            "select body,rev from diary where day=? and deleted=0 order by json_extract(body,'$.ts'),rowid",
            (date,),
        )
    ]
    if not include_source:
        for entry in entries:
            entry.pop("source", None)
            entry.pop("correction", None)
    meals = [
        e
        for e in entries
        if e["kind"] == "meal" and not e.get("fields", {}).get("skipped")
    ]
    known = [e["kcal"] for e in meals if e.get("kcal") is not None]
    return dict(
        date=date,
        entries=entries,
        kcal=sum(known) if known else None,
        kcal_missing=len(meals) - len(known),
    )


def calendar_events():
    path = DATA / "now.json"
    return json.loads(path.read_text())["events"] if path.exists() else []


def schedule(date, events=None):
    try:
        obj = json.loads((DATA / "schedule.json").read_text())
        if (
            not isinstance(obj, dict)
            or not isinstance(obj.get("items"), list)
            or not all(
                isinstance(item, dict) and isinstance(item.get("at"), str)
                for item in obj["items"]
            )
        ):
            raise ValueError("invalid routine")
    except (OSError, ValueError):
        obj = {"items": [], "routine_status": "unavailable"}
    if events is None:
        try:
            events = calendar_events()
        except (OSError, ValueError, KeyError, TypeError):
            events = []
            obj["calendar_status"] = "unavailable"
    if events:
        import ical

        names = ical.feed_names(ical.feeds())
        for e in events:
            if e["start"][:10] == date and not e["all_day"]:
                obj["items"].append(
                    dict(
                        at=e["start"][11:16],
                        until=e["end"][11:16] if e["end"][:10] == date else "24:00",
                        title=e["summary"],
                        note=e.get("location", ""),
                        cal=True,
                        src=e.get("name", "me"),
                        accent="orange"
                        if e.get("feed") == 1
                        or (
                            "feed" not in e
                            and len(names) > 1
                            and e.get("name") == names[1]
                        )
                        else "blue",
                    )
                )
    obj["items"].sort(key=lambda e: e["at"])
    return obj


def recent(c, m, count, chars):
    # A second message can arrive while the first reply is in flight. Include
    # that reply but never expose later requests or unrelated notifications.
    return [
        dict(
            role=x["role"],
            text=x["text"],
            **({"photo_id": x["key"]} if x["has_photo"] else {}),
            **({"source_photo_id": x["source_key"]} if x["source_key"] else {}),
            **({"overlay": x["overlay"]} if x["overlay"] else {}),
        )
        for x in c.execute(
            """
        select role,substr(text,1,?) as text,photos.seq is not null as has_photo,key,source_key,overlay from messages left join photos using(seq) left join photo_sources using(seq)
        where epoch=? and (seq<? or (role='assistant' and key in
          (select 'reply:'||key from messages where epoch=? and role='user' and seq<?
             order by seq desc limit ?)))
        order by seq desc limit ?
    """,
            (chars, m["epoch"], m["seq"], m["epoch"], m["seq"], count, count),
        )
    ][::-1]
