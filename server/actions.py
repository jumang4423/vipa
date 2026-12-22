"""Run validated diary changes, reminders, notices and phone replies."""

import base64
import datetime as dt
import json
import re
import time
import unicodedata

import checkins
import observations
import photos
import policy
import store as s
import sync
import tasks
from tool_models import Action, Add, Edit, Records, Reply

# Preserve model imports for the Mac agent and integrations using actions.
from tool_models import (
    TOOLS as TOOLS,
    Change as Change,
    ChatRecord as ChatRecord,
    Criteria as Criteria,
    Day as Day,
    Key as Key,
    Notify as Notify,
    Range as Range,
    Routine as Routine,
)


def apply(c, key, ops, *, raw=None):
    h = s.digest(s.dump([ops.model_dump(mode="json"), raw]))
    old = c.execute("select * from operations where key=?", (key,)).fetchone()
    if old:
        if old["hash"] != h:
            raise ValueError("request already used")
        return observations.receipt(json.loads(old["result"]))
    at, source = observations.report(c, key, raw)
    result = []
    for op in ops.add:
        day = op.date or at.date()
        observations.check_report(source, day, at)
        date = day.isoformat()
        e = observations.combine(op, {"id": s.uid()})
        if not op.ts:
            e.update(ts=at.strftime("%H:%M"), ts_source="reported_at")
        if source:
            e["source"] = source
        observations.check_duplicate(c, date, e)
        c.execute(
            "insert into diary(id,day,body) values(?,?,?)", (e["id"], date, s.dump(e))
        )
        result.append(dict(e, rev=1, date=date))
    for op in [*ops.update, *ops.delete]:
        row = c.execute(
            "select * from diary where id=? and rev=? and deleted=0", (op.id, op.rev)
        ).fetchone()
        if not row:
            raise ValueError("missing or stale record")
        e = json.loads(row["body"])
        delete = not isinstance(op, Edit)
        day = dt.date.fromisoformat(row["day"])
        if not delete and op.date:
            day = op.date
        observations.check_report(source, day, at)
        date = day.isoformat()
        if not delete:
            prior_slots = observations.slots(e)
            e = observations.combine(op, e)
            Add.model_validate({k: v for k, v in e.items() if k in Add.model_fields})
            if (
                date != row["day"]
                or op.text
                or op.kg is not None
                or observations.slots(e) != prior_slots
            ):
                observations.check_duplicate(c, date, e)
        if source:
            e["correction"] = source
        c.execute(
            "update diary set rev=rev+1,body=?,deleted=?,day=? where id=?",
            (s.dump(e), delete, date, op.id),
        )
        result.append(dict(e, rev=op.rev + 1, deleted=delete, date=date))
    for i, a in enumerate(ops.remind):
        if not a.at.tzinfo or a.at.timestamp() <= time.time():
            raise ValueError("future timestamp with offset required")
        c.execute(
            "insert into alarms(key,at,text) values(?,?,?)",
            (key + ":" + str(i), a.at.timestamp(), a.text),
        )
        result.append(a.model_dump(mode="json"))
    if not result:
        raise ValueError("empty action")
    result = observations.receipt(result)
    c.execute("insert into operations values(?,?,?)", (key, h, s.dump(result)))
    return result


def missing(c):
    return [
        slot
        for slot in checkins.missing(s.diary(c, s.day())["entries"])
        if slot != "dinner"
    ]


def notify(c, p):
    if p.request_id.startswith(("chat:", "schedule:")):
        raise ValueError("A diary or review settings request cannot send a notice")
    if p.reason in sync.DAILY:
        now = s.now()
        checkins.reconcile_early(c, now, release_due=False)
        if p.reason == "morning":
            checkins.reconcile_morning(c, now, release_due=False)
    # Idempotence is independent of the wording, the chat epoch and midnight.
    token = s.digest(p.request_id)
    if c.execute("select 1 from notices where token=?", (token,)).fetchone():
        return "duplicate: no new message queued"
    normalized = " ".join(unicodedata.normalize("NFKC", p.text).casefold().split())
    if re.search(
        "フォロワー|ランキング|ストリーク|いいね数|おすすめ|通知はありません|記録済みです|followers|leaderboard|follower count|like count|no notifications|already recorded",
        normalized,
        re.I,
    ):
        return "silent"
    if p.reason in sync.DAILY:
        if p.reason == "meal_check" and not missing(c):
            return "silent"
        key = "daily:" + s.day() + ":" + p.reason
        # Retain today's deduplication across the upgrade from hour-based keys.
        legacy = (
            "daily:"
            + s.day()
            + ":"
            + dict(morning="7", meal_check="14", evening="19").get(p.reason, p.reason)
        )
        if s.cleared(c, legacy) or c.execute("select 1 from messages where key=?", (legacy,)).fetchone():
            return "duplicate: no new message queued"
    else:
        # Dot uses a fixed body for user-requested delivery tests. A new
        # request is deliberate, but a retry of the same request is not.
        if p.text == "VIPA · Delivery test":
            key = "delivery-test:" + s.digest(p.request_id)
        else:
            key = "notice:" + s.day() + ":" + s.digest(normalized)
    if s.cleared(c, key) or s.cleared(c, "urgent:" + key) or c.execute(
        "select 1 from messages where key in (?,?)", (key, "urgent:" + key)
    ).fetchone():
        return "duplicate: no new message queued"
    if p.urgent and p.reason not in sync.DAILY and key.startswith("notice:"):
        key = "urgent:" + key
    if p.reason in sync.DAILY and s.conf().get("dot_daily"):
        return checkins.deliver(c, p, key, token)
    s.post(c, key, "assistant", p.text)
    c.execute("insert into notices values(?,?)", (token, time.time()))
    return "queued"


OVERLAY = re.compile(r"^\[\[story-(text|top):([a-z0-9-]{16,64})\]\]")


def overlay_reply(r):
    """Render outside the writer lock. Recheck the request before committing."""
    match = OVERLAY.match(r.text)
    if not match or r.photo_id or r.photo_base64:
        raise ValueError("Choose one phone photo for the overlay")
    position, source = match.groups()
    text = r.text[match.end() :].strip()
    with s.db() as c:
        policy.require(c, r.request_id, notice=False, receipt=r.policy_receipt)
        original = c.execute(
            """select jpeg from messages m join photos p on p.seq=m.seq
            join messages req on req.epoch=m.epoch and req.seq>=m.seq
            where req.key=? and m.key=? and m.epoch=? and m.role='user'""",
            (r.request_id, source, s.epoch(c)),
        ).fetchone()
        if not original:
            raise ValueError("Use the original phone upload ID")
    preview = photos.render_text(original[0], text, position == "top")
    with s.db(True) as c:
        policy.require(c, r.request_id, notice=False, receipt=r.policy_receipt)
        return commit_reply(c, r.request_id, "Story preview", preview, source, text)


def commit_reply(c, request_id, text, jpeg, source, overlay=None):
    seq = s.post(c, "reply:" + request_id, "assistant", text)
    if jpeg is not None:
        photos.attach(c, seq, jpeg)
        if source:
            c.execute("insert into photo_sources values(?,?,?)", (seq, source, overlay))
    c.execute("update messages set stage='done' where key=?", (request_id,))
    return "queued"


def reply(c, r):
    row = c.execute(
        "select * from messages where key=? and epoch=? and stage in ('dot','waiting')",
        (r.request_id, s.epoch(c)),
    ).fetchone()
    if not row:
        raise ValueError("request closed")
    # Older Dot tool schemas expose only text, request_id and policy_receipt.
    marker = re.match(r"^\[\[(story|photo):([a-z0-9-]{16,64})\]\]", r.text)
    if marker:
        kind, source = marker.groups()
        if (
            r.photo_id
            or r.photo_base64
            or not c.execute(
                "select 1 from messages where key=? and role='user' and seq<=? and epoch=?",
                (source, row["seq"], row["epoch"]),
            ).fetchone()
        ):
            raise ValueError("Use one current or earlier phone upload")
        label = "Story preview" if kind == "story" else "Photo"
        r = r.model_copy(
            update={"photo_id": source, "text": r.text[marker.end() :].strip() or label}
        )
    elif r.text.startswith(("[[story:", "[[story-", "[[photo:")):
        raise ValueError("Invalid photo ID")
    if r.photo_id and r.photo_base64:
        raise ValueError("Choose one photo")
    jpeg = photos.get(c, r.photo_id) if r.photo_id else None
    if r.photo_base64:
        jpeg = base64.b64decode(r.photo_base64, validate=True)
    if jpeg is not None:
        story = bool(marker and marker.group(1) == "story")
        jpeg = photos.compact(jpeg, 480, 24000, story=story)
    return commit_reply(c, r.request_id, r.text, jpeg, r.photo_id)


def query(c, name, obj):
    if name == "vipa_review":
        return checkins.report(c, obj.period, obj.end or s.now().date())
    if name == "vipa_schedule":
        return checkins.schedule(c)
    if name == "vipa_set_review":
        return checkins.configure(c, obj)
    if name == "vipa_chat_record":
        policy.require(c, obj.request_id, notice=True)
        batch = Action.model_validate(obj.model_dump(include=set(Records.model_fields)))
        return apply(c, obj.request_id, batch, raw=obj.raw)
    if name == "vipa_sync_schedule":
        return sync.save(obj)
    if name == "vipa_criteria":
        return policy.fetch(c, obj.request_id)
    if name in ("vipa_reply", "vipa_record", "vipa_notify"):
        policy.require(
            c,
            obj.request_id,
            notice=name == "vipa_notify",
            receipt=getattr(obj, "policy_receipt", None),
        )
    if name == "vipa_day":
        return s.diary(c, str(obj.date or s.day()), include_source=obj.include_source)
    if name == "vipa_history":
        return [
            s.diary(c, str((obj.end or s.now().date()) - dt.timedelta(days=i)))
            for i in range(obj.days)
        ]
    if name == "vipa_routine":
        routine = s.schedule(str(obj.date or s.day()))
        google_tasks = tasks.snapshot() if obj.include_tasks else None
        if google_tasks is not None:
            routine["google_tasks"] = google_tasks
        return routine
    if name == "vipa_reply":
        return reply(c, obj)
    if name == "vipa_notify":
        return notify(c, obj)
    if name == "vipa_record":
        rec = c.execute(
            "select 1 from messages where key=? and stage in ('dot','waiting') and epoch=?",
            (obj.request_id, s.epoch(c)),
        ).fetchone()
        if not rec:
            raise ValueError("request closed")
        result = apply(
            c,
            obj.request_id,
            Action.model_validate(obj.model_dump(include=set(Action.model_fields))),
        )
        if obj.reply is not None:
            reply(c, Reply(request_id=obj.request_id, text=obj.reply))
            return dict(records=result, reply="queued")
        return result
    raise ValueError("unknown tool")
