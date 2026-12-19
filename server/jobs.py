"""Run the Mac background jobs for the lifetime of the HTTP service."""

import threading
import time
from contextlib import asynccontextmanager

import httpx

import actions as a
import agent
import checkins
import ical
import store as s
import uploads


def alarms():
    with s.db(True) as c:
        for row in c.execute(
            "select * from alarms where sent=0 and at<=?", (time.time(),)
        ).fetchall():
            s.post(c, "alarm:" + row["key"], "assistant", row["text"])
            c.execute("update alarms set sent=1 where key=?", (row["key"],))


def daily():
    t = s.now()
    if t.hour not in (7, 14, 19):
        return
    key = "daily:" + s.day() + ":" + str(t.hour)
    with s.db() as c:
        if c.execute("select 1 from messages where key=?", (key,)).fetchone():
            return
        missing = a.missing(c)
    if t.hour == 14:
        if not missing:
            return
        text = "What did you have for " + " and ".join(missing) + "?"
    elif t.hour == 19:
        text = "Did you drink alcohol today? How are you feeling?"
    else:
        parts = []
        try:
            coords = s.conf().get("location")
            if not coords:
                raise ValueError("no weather location")
            f = (
                httpx.get(
                    "https://api.open-meteo.com/v1/forecast",
                    params=dict(
                        latitude=coords[0],
                        longitude=coords[1],
                        daily="temperature_2m_max,precipitation_probability_max",
                        timezone="Asia/Tokyo",
                        forecast_days=1,
                    ),
                    timeout=10,
                )
                .raise_for_status()
                .json()["daily"]
            )
            parts.append(
                f"High of {round(f['temperature_2m_max'][0])}°C, chance of rain {f['precipitation_probability_max'][0]}%"
            )
        except Exception:
            print("weather unavailable", flush=True)
        parts += [
            e["at"] + " " + e["title"]
            for e in s.schedule(s.day())["items"]
            if e.get("cal")
        ]
        if not parts:
            return
        text = "\n".join(parts)
    with s.db(True) as c:
        if not c.execute("select 1 from messages where key=?", (key,)).fetchone():
            s.post(c, key, "assistant", text)


def repeat(stop, fn, seconds):
    while not stop.is_set():
        try:
            fn()
        except Exception as e:
            print(fn.__name__, type(e).__name__, flush=True)
        if fn is agent.work:
            s.changed.wait(seconds)
            s.changed.clear()
        else:
            stop.wait(seconds)


def scheduled_jobs():
    """Dot installations let Scheduled own the daily prompts."""
    jobs = [(agent.work, 1), (uploads.expire, 3600), (alarms, 1)]
    config = s.conf()
    if config.get("active"):
        jobs.append((checkins.tick, 60))
        if ical.feeds():
            jobs.append((ical.main, 60))
        if not config.get("dot_daily"):
            jobs.append((daily, 60))
    return jobs


@asynccontextmanager
async def lifespan(app):
    s.init()
    stop = threading.Event()
    try:
        for fn, seconds in scheduled_jobs():
            threading.Thread(
                target=repeat, args=(stop, fn, seconds), daemon=True
            ).start()
        yield
    finally:
        stop.set()
        s.changed.set()
