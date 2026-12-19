"""Dot owns four timed checks. The Mac gates delivery and runs private reviews."""

import argparse
import datetime as dt
import json
import re
from typing import Literal

from pydantic import Field, model_validator

import policy
import reviews
import store as s
import sync

CHECKS = {
    "morning": "07:00",
    "meal_check": "14:00",
    "nutrition": "18:00",
    "evening": "19:00",
}
REVIEWS = {"daily": "21:00", "weekly": "17:00", "monthly": "17:00"}
Period = Literal["daily", "weekly", "monthly"]
CLOCK = r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"
MORNING = "昨夜はどのくらい眠れましたか？"
MOOD = "今日はどんな気分でしたか？"
MUSIC = "今日、音楽はどんなふうに聞こえましたか？"
EXTRA = {
    "今日、ご飯はおいしかったですか？": ("meal", {"taste", "satisfaction"}),
    "今日は自然に何か作りたくなりましたか？": ("music", {"creative_motivation"}),
    "今日は何もしていない時間をどう感じましたか？": ("mood", {"idle_comfort"}),
    "今日は心が大きく動いたことがありましたか？": ("mood", {"reaction", "stability"}),
    "今日は気持ちに余裕がありましたか？": ("mood", {"calm", "urgency"}),
}


class Review(sync.Model):
    period: Period
    end: dt.date | None = Field(default=None, ge=dt.date(1900, 1, 1))


class Schedule(sync.Model):
    pass


class SetReview(sync.Model):
    request_id: str = Field(pattern=r"^schedule:[a-zA-Z0-9_.-]{8,80}$")
    rev: int = Field(ge=0)
    period: Period
    enabled: bool | None = Field(default=None, strict=True)
    time: str | None = Field(default=None, pattern=CLOCK)

    @model_validator(mode="after")
    def change(self):
        if self.time is None and self.enabled is None:
            raise ValueError("Specify time or enabled")
        return self


def state(c, key, default=None):
    row = c.execute("select v from state where k=?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def save(c, key, value):
    c.execute("insert or replace into state values(?,?)", (key, s.dump(value)))


def plan(c):
    return state(
        c,
        "reviews",
        dict(
            rev=0,
            jobs={
                period: dict(time=clock, enabled=False)
                for period, clock in REVIEWS.items()
            },
        ),
    )


def schedule(c):
    snapshot = sync.load()
    return dict(
        timezone="Asia/Tokyo",
        timed_owner="Dot Scheduled" if s.conf().get("dot_daily") else "local legacy",
        timed_snapshot=snapshot.model_dump(mode="json", exclude_none=True)
        if snapshot
        else None,
        task_ids=state(c, "check_ids", {}),
        local_reviews=plan(c),
        quiet_hours=s.schedule(s.day(), []).get("quiet_hours", []),
    )


def configure(c, request):
    policy.require(c, request.request_id, notice=True)
    current = plan(c)
    if request.rev != current["rev"]:
        raise ValueError("Read vipa_schedule again before editing")
    current["jobs"][request.period].update(
        request.model_dump(include={"time", "enabled"}, exclude_none=True)
    )
    current["rev"] += 1
    save(c, "reviews", current)
    return current


def report(c, period, end):
    if end > s.now().date():
        raise ValueError("Review ends in the future")
    row = c.execute(
        "select body from review_cache where period=? and day=?", (period, str(end))
    ).fetchone()
    return json.loads(row[0]) if row else reviews.report(c, period, end)


def missing(entries):
    labels = {
        "breakfast": r"朝食|朝ご飯|朝ごはん|朝は|breakfast",
        "lunch": r"昼食|昼ご飯|昼ごはん|昼は|lunch",
        "dinner": r"夕食|夕飯|晩ご飯|晩ごはん|dinner",
        "snack": r"間食|おやつ|snack",
    }
    logged = set()
    for entry in entries:
        if entry["kind"] != "meal":
            continue
        slot = entry.get("fields", {}).get("type")
        if slot:
            logged.add(slot)
            continue
        named = {
            name for name, pat in labels.items() if re.search(pat, entry["text"], re.I)
        }
        if named:
            logged.update(named)
        elif not entry.get("ts_source") and entry.get("ts"):
            # Only legacy entries or explicitly supplied meal times use this fallback.
            hour = int(entry["ts"][:2])
            logged.add(
                "breakfast"
                if 4 <= hour < 11
                else "lunch"
                if 11 <= hour < 16
                else "dinner"
                if hour >= 17
                else "snack"
            )
    return [name for name in ("breakfast", "lunch", "dinner") if name not in logged]


def compose(c, reason, text, now):
    entries = s.diary(c, str(now.date()))["entries"]
    kinds = {e["kind"] for e in entries}
    if reason == "morning":
        # Dot supplies only the factual part. Re-read sleep even after a delay.
        lines = [
            line
            for line in text.splitlines()
            if not re.search(r"[?？]|眠れ|睡眠|寝ました", line)
        ]
        if "sleep" not in kinds:
            facts = "\n".join(lines[:2])[: 179 - len(MORNING)].strip()
            return (facts + "\n" + MORNING).strip()
        return "\n".join(lines[:3]) if lines != ["おはようございます。"] else ""
    if reason == "nutrition":
        ate = any(
            e["kind"] == "meal" and not e.get("fields", {}).get("skipped")
            for e in entries
        )
        return text if ate and "dinner" in missing(entries) else ""
    if reason == "meal_check":
        # Intersect Dot's contextual assessment with a fresh database read.
        absent = missing(entries)
        names = [
            name
            for slot, name in (("breakfast", "朝食"), ("lunch", "昼食"))
            if slot in absent and name in text
        ]
        return "と".join(names) + "は何を食べましたか？" if names else ""

    def covered(kind, fields):
        return any(
            e["kind"] == kind and (not e.get("fields") or fields & e["fields"].keys())
            for e in entries
        )

    heard = covered("music", {"enjoyment", "detail", "immersion"})
    mood = covered("mood", {"mood"})
    questions = [] if mood else [MOOD]
    # Do not repeat an optional prompt on successive evenings.
    yesterday = str(now.date() - dt.timedelta(days=1))
    prior = c.execute(
        "select text from messages where key=?", (f"daily:{yesterday}:evening",)
    ).fetchone()
    if MUSIC in text and not heard and (not prior or MUSIC not in prior[0]):
        questions.append(MUSIC)
    else:
        for question, (kind, fields) in EXTRA.items():
            if (
                question in text
                and not covered(kind, fields)
                and (not prior or question not in prior[0])
            ):
                questions.append(question)
                break
    return "\n".join(questions)


def in_window(c, reason, now, *, run=None):
    clock = CHECKS[reason]
    task_id = state(c, "check_ids", {}).get(reason)
    snapshot = sync.load()
    if (
        task_id
        and snapshot
        and -60 <= (now - snapshot.observed_at).total_seconds() < 7 * 86400
    ):
        task = next((t for t in snapshot.tasks if t.id == task_id), None)
        if not task or (task.weekdays and now.isoweekday() not in task.weekdays):
            return False
        if task.next_run_at:
            due = task.next_run_at.astimezone(s.TZ)
        else:
            due = dt.datetime.combine(
                now.date(), dt.time.fromisoformat(task.time), s.TZ
            )
    else:
        due = dt.datetime.combine(now.date(), dt.time.fromisoformat(clock), s.TZ)
    return (
        dt.timedelta()
        <= (run or now) - due
        < dt.timedelta(minutes=15 if reason == "morning" else 30)
    )


def deliver(c, request, key, token):
    now = s.now()
    if request.request_id != f"vipa:{now.date()}:{request.reason}" or not in_window(
        c, request.reason, now
    ):
        return "silent"
    routine = s.schedule(str(now.date()), [])
    if routine.get("routine_status") or s.pending(c):
        return "silent"
    if s.quiet(now, routine):
        if request.reason != "morning":
            return "silent"
        save(
            c,
            "morning_pending",
            dict(key=key, text=request.text, at=now.isoformat(), epoch=s.epoch(c)),
        )
        result = "deferred"
    else:
        text = compose(c, request.reason, request.text, now)
        if not text:
            return "silent"
        s.post(c, key, "assistant", text[:180])
        result = "queued"
    c.execute("insert into notices values(?,?)", (token, now.timestamp()))
    return result


def resume(c, now):
    item = state(c, "morning_pending")
    if not item:
        return
    start = dt.datetime.fromisoformat(item["at"])
    if (
        item["epoch"] == s.epoch(c)
        and start.date() == now.date()
        and start <= now < start + dt.timedelta(hours=2)
        and in_window(c, "morning", now, run=start)
    ):
        routine = s.schedule(str(now.date()), [])
        if routine.get("routine_status") or s.quiet(now, routine) or s.pending(c):
            return
        text = compose(c, "morning", item["text"], now)
        if text:
            s.post(c, item["key"], "assistant", text[:180])
    c.execute("delete from state where k='morning_pending'")


def tick():
    now = s.now()
    day = str(now.date())
    with s.db(True) as c:
        resume(c, now)
        for period, job in plan(c)["jobs"].items():
            if (
                not job["enabled"]
                or (period == "weekly" and now.isoweekday() != 7)
                or (period == "monthly" and now.day != 1)
            ):
                continue
            due = dt.datetime.combine(
                now.date(), dt.time.fromisoformat(job["time"]), s.TZ
            )
            marker = "review:" + period
            if now < due or state(c, marker) == day:
                continue
            result = reviews.report(c, period, now.date())
            c.execute(
                "insert or replace into review_cache values(?,?,?)",
                (period, day, s.dump(result)),
            )
            save(c, marker, day)
            if period == "weekly" and now - due < dt.timedelta(minutes=30):
                routine = s.schedule(day, [])
                text = reviews.highlight(result)
                if text and not (
                    routine.get("routine_status")
                    or s.quiet(now, routine)
                    or s.pending(c)
                ):
                    s.post(c, "daily:" + day + ":weekly", "assistant", text)


def setup():
    parser = argparse.ArgumentParser(
        description="Local reviews and delivery gates only. No cloud task edits."
    )
    parser.add_argument("--enable", action="store_true")
    parser.add_argument("--disable", action="store_true")
    parser.add_argument(
        "--link", nargs=4, metavar=("MORNING", "MEALS", "DINNER", "EVENING")
    )
    args = parser.parse_args()
    if args.enable and args.disable:
        parser.error("Choose one")
    s.init()
    with s.db(True) as c:
        if args.link:
            if len(set(args.link)) != 4 or not all(
                re.fullmatch(r"[a-zA-Z0-9_.:-]{1,100}", key) for key in args.link
            ):
                parser.error("Need four different Scheduled IDs")
            save(c, "check_ids", dict(zip(CHECKS, args.link)))
        current = plan(c)
        if args.enable or args.disable:
            for job in current["jobs"].values():
                job["enabled"] = args.enable
            current["rev"] += 1
            save(c, "reviews", current)
        print(s.dump(current))


if __name__ == "__main__":
    setup()
