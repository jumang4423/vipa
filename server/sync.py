"""Optional Dot wake hints and the authenticated phone's offline plan."""

import datetime as dt
import os
import tempfile
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, AwareDatetime, model_validator
import store as s

INTERVAL = 10 * 60
GRACE = 180
DAILY = ("morning", "meal_check", "nutrition", "evening")


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Task(Model):
    id: str = Field(pattern=r"^[a-zA-Z0-9_.:-]{1,100}$")
    time: str | None = Field(
        default=None,
        pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$",
        description="Recurring Japan time HH:MM.",
    )
    weekdays: list[Annotated[int, Field(strict=True, ge=1, le=7)]] | None = Field(
        default=None,
        min_length=1,
        max_length=7,
        description="ISO weekdays 1=Monday to 7=Sunday. Omit for every day.",
    )
    next_run_at: AwareDatetime | None = Field(
        default=None,
        description="One occurrence with UTC offset for one-off or complex rules.",
    )

    @model_validator(mode="after")
    def check(self):
        if (self.time is None) == (self.next_run_at is None) or (
            self.weekdays
            and (not self.time or len(set(self.weekdays)) != len(self.weekdays))
        ):
            raise ValueError("Use time with optional unique weekdays OR next_run_at")
        return self


class Snapshot(Model):
    complete: Literal[True]
    observed_at: AwareDatetime = Field(
        description="Time the complete task list was read, with UTC offset."
    )
    tasks: list[Task] = Field(
        max_length=64,
        description="All enabled VIPA timed tasks only. Omit paused, deleted and event tasks. Empty only after verifying none remain.",
    )

    @model_validator(mode="after")
    def unique(self):
        if len({t.id for t in self.tasks}) != len(self.tasks):
            raise ValueError("Duplicate task id")
        return self


def load():
    try:
        return Snapshot.model_validate_json((s.DATA / "dot_schedule.json").read_bytes())
    except (ValueError, OSError):
        return None


def save(snapshot):
    # The caller holds the SQLite writer lock across comparison and replacement.
    age = (s.now() - snapshot.observed_at).total_seconds()
    if not -60 <= age <= 600:
        raise ValueError("Read a fresh schedule before syncing")
    old = load()
    if old and old.observed_at >= snapshot.observed_at:
        if old == snapshot:
            return "unchanged"
        raise ValueError("Stale schedule snapshot")
    with tempfile.NamedTemporaryFile(dir=s.DATA, delete=False) as f:
        try:
            f.write(snapshot.model_dump_json(exclude_none=True).encode())
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, s.DATA / "dot_schedule.json")
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)
    return dict(
        active=len(snapshot.tasks), observed_at=snapshot.observed_at.isoformat()
    )


def next_sync(c, now):
    # Only the next polling interval matters. Consider yesterday for runs just before midnight.
    target = now + dt.timedelta(seconds=INTERVAL)
    snapshot = load()
    valid = snapshot and -60 <= (now - snapshot.observed_at).total_seconds() < 7 * 86400
    tasks = list(snapshot.tasks) if valid else []
    # A direct edit in Scheduled may not call MCP. Actual deliveries after the
    # last verified snapshot provide a short-lived extra hint for the next day.
    since = now.timestamp() - 48 * 3600
    if valid:
        since = max(since, snapshot.observed_at.timestamp())
    for reason in DAILY:
        row = c.execute(
            "select max(ts) from messages where key glob ? and ts>?",
            ("daily:????-??-??:" + reason, int(since * 1000)),
        ).fetchone()
        if row[0] is not None:
            observed = dt.datetime.fromtimestamp(row[0] / 1000, s.TZ)
            if observed.date() < now.date():
                tasks.append(Task(id=reason, time=observed.strftime("%H:%M")))
    for task in tasks:
        runs = (
            [task.next_run_at]
            if task.next_run_at
            else [
                dt.datetime.combine(day, dt.time.fromisoformat(task.time), s.TZ)
                for day in (now.date() + dt.timedelta(days=i) for i in (-1, 0, 1))
                if not task.weekdays or day.isoweekday() in task.weekdays
            ]
        )
        for run in runs:
            # Avoid waking the radio twice for closely spaced checks.
            wake = run + dt.timedelta(seconds=GRACE)
            if now < wake < target:
                target = max(wake, now + dt.timedelta(seconds=60))
    return int(target.timestamp() * 1000)


def event_key(e):
    start = e["start"]
    return (
        "event:"
        + str(e.get("uid") or e.get("summary"))
        + "@"
        + (start if isinstance(start, str) else start.isoformat())
    )


def event_text(e, start):
    return (
        start.strftime("%H:%M ")
        + (e.get("summary") or "Event")
        + (" " + e["location"][:24] if e.get("location") else "")
    )


def bundle(c, revision, messages=()):
    now = s.now()
    result = dict(server_ms=int(now.timestamp() * 1000), next_sync_at=next_sync(c, now))
    alerts = [
        dict(id=s.digest("alarm:" + r["key"]), at=int(r["at"] * 1000), text=r["text"])
        for r in c.execute("select * from alarms where sent=0 order by at,key")
    ]
    explicit = alerts.copy()
    try:
        days = {str(now.date() + dt.timedelta(days=i)): None for i in (0, 1)}
        events = s.calendar_events()
        for day in days:
            days[day] = s.schedule(day, events)
        for e in events:
            start = dt.datetime.fromisoformat(e["start"])
            if not e["all_day"] and start > now and str(start.date()) in days:
                # Omit the offline trigger, keeping the event in the calendar.
                due = start - dt.timedelta(minutes=30)
                routine = days[str(start.date())]
                if s.quiet(due, routine) or (due <= now and s.quiet(now, routine)):
                    continue
                alerts.append(
                    dict(
                        id=s.digest(event_key(e)),
                        at=int((start.timestamp() - 1800) * 1000),
                        until=int(start.timestamp() * 1000),
                        text=event_text(e, start),
                    )
                )
        # A calendar message may already have been queued before the event was
        # moved or cancelled. Keep the history but do not vibrate for stale alerts.
        active = {a["id"] for a in alerts if "until" in a}
        for message in messages:
            if message.get("calendar") and message["alert_id"] not in active:
                message["quiet"] = True
        plan = dict(days=days, alerts=alerts)
        result["revision"] = s.digest(s.dump(plan))[:24]
        if revision != result["revision"]:
            result["plan"] = plan
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # Never block the inbox or lose newly created reminders on a broken calendar.
        result["reminders"] = explicit
    return result
