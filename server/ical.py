#!/usr/bin/env python3
"""Keep the phone's calendar cache warm, and speak 30 minutes before an event.

Two jobs, one process, run every minute by the server:

  1. fetch the iCal feed (conditional GET — a few hundred bytes when nothing changed),
     expand recurrences, and write ~/.vipa/data/now.json
  2. for every event starting in 0..30 minutes, queue one notification
     (a ledger in ~/.vipa/data/notified.json keeps it from repeating)

No agent, no browser. The secret feed URLs live in ~/.vipa/settings.json as VIPA_ICS_URL (or
VIPA_ICS_URLS for more than one calendar) and are never written into this repository.
"""

from __future__ import annotations

import datetime as dt
import gzip
import json
import os
import re
import sys
import urllib.request
import tempfile
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

HERE = os.path.dirname(os.path.abspath(__file__))
import sync
import store

HOME = str(store.DATA)
CACHE = os.path.join(HOME, "now.json")
LEDGER = os.path.join(HOME, "notified.json")
TZ = dt.timezone(dt.timedelta(hours=9))

WINDOW_BEFORE = (0, 30)  # minutes before an event to speak


def _env(name: str) -> str:
    return store.conf().get(name, "")


# ---------------------------------------------------------------- ical


def _unfold(text: str) -> list[str]:
    out: list[str] = []
    for line in text.splitlines():
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        else:
            out.append(line)
    return out


def _prop(line: str) -> tuple[str, dict, str]:
    """'DTSTART;TZID=Asia/Tokyo:20261129T140000' -> ('DTSTART', {'TZID': ...}, '2026...')."""
    head, _, value = line.partition(":")
    parts = head.split(";")
    params = {}
    for p in parts[1:]:
        k, _, v = p.partition("=")
        params[k.upper()] = v
    return parts[0].upper(), params, value


def _when(params: dict, value: str) -> tuple[dt.datetime | None, bool]:
    """Keep the event zone through recurrence expansion, then render in Japan time."""
    value = value.strip()
    if params.get("VALUE", "").upper() == "DATE" or re.fullmatch(r"\d{8}", value):
        try:
            d = dt.datetime.strptime(value[:8], "%Y%m%d").replace(tzinfo=TZ)
            return d, True
        except ValueError:
            return None, True
    m = re.fullmatch(r"(\d{8})T(\d{6})(Z?)", value)
    if not m:
        return None, False
    day, clock, z = m.groups()
    try:
        d = dt.datetime.strptime(day + clock, "%Y%m%d%H%M%S")
    except ValueError:
        return None, False
    if z:
        return d.replace(tzinfo=dt.timezone.utc).astimezone(TZ), False
    zone = params.get("TZID", "").strip('"')
    try:
        return d.replace(tzinfo=ZoneInfo(zone) if zone else TZ), False
    except (ZoneInfoNotFoundError, ValueError):
        return None, False


def parse_events(text: str) -> list[dict]:
    events, cur, in_event = [], {}, False
    for line in _unfold(text):
        if line == "BEGIN:VEVENT":
            cur, in_event = {}, True
            continue
        if line == "END:VEVENT":
            in_event = False
            if cur.get("start") or (
                cur.get("status") == "CANCELLED" and cur.get("recurrence_id")
            ):
                events.append(cur)
            cur = {}
            continue
        if not in_event:
            continue
        name, params, value = _prop(line)
        if name == "DTSTART":
            start, all_day = _when(params, value)
            if start:
                cur["start"] = start
                cur["all_day"] = all_day
        elif name == "DTEND":
            end, _ = _when(params, value)
            if end:
                cur["end"] = end
        elif name == "SUMMARY":
            cur["summary"] = value.replace("\\,", ",").replace("\\n", " ").strip()
        elif name == "LOCATION":
            cur["location"] = value.replace("\\,", ",").strip()
        elif name == "UID":
            cur["uid"] = value.strip()
        elif name == "RRULE":
            cur["rrule"] = value.strip()
        elif name == "STATUS":
            cur["status"] = value.strip().upper()
        elif name == "EXDATE":
            for part in value.split(","):
                d, _ = _when(params, part)
                if d:
                    cur.setdefault("exdate", []).append(d)
        elif name == "RECURRENCE-ID":
            d, _ = _when(params, value)
            if d:
                cur["recurrence_id"] = d
    return events


def expand(events: list[dict], start: dt.datetime, end: dt.datetime) -> list[dict]:
    """Instances that overlap [start, end], recurrences expanded."""
    # A single occurrence that was moved arrives as its own VEVENT whose RECURRENCE-ID
    # names the occurrence it replaces; a deleted one arrives with STATUS:CANCELLED.
    # Neither may be re-created by the master's RRULE expansion, so an edited instance
    # shows up once, at its new time, and a cancelled one not at all.
    overridden = set()
    for e in events:
        if e.get("recurrence_id") and e.get("uid"):
            overridden.add((e.get("feed"), e["uid"], e["recurrence_id"]))

    out = []
    for e in events:
        if e.get("status") == "CANCELLED":
            continue
        s = e["start"]
        dur = (e.get("end") or s) - s
        if not e.get("rrule"):
            if s < end and (e.get("end") or s) > start:
                out.append(dict(e))
            continue
        try:
            from dateutil.rrule import rrulestr

            rule = rrulestr(e["rrule"], dtstart=s)
            skip = set(e.get("exdate") or [])
            for occ in rule.between(start - dur, end, inc=True):
                if occ in skip:
                    continue
                if (e.get("feed"), e.get("uid"), occ) in overridden:
                    continue
                if occ < end and occ + dur > start:
                    out.append(
                        dict(e, start=occ, end=occ + dur, recurrence_id=occ.isoformat())
                    )
        except Exception:
            continue
    for item in out:
        for field in ("start", "end"):
            if item.get(field):
                item[field] = item[field].astimezone(TZ)
    out.sort(key=lambda x: x["start"])
    return out


# ---------------------------------------------------------------- io

FETCH_STAMP = os.path.join(HOME, "ical.stamp")
ICAL_CACHE = os.path.join(HOME, "ical.ics")


def feeds() -> list[str]:
    """Every calendar to read, in order. VIPA_ICS_URLS wins over VIPA_ICS_URL.

    One calendar is one secret iCal address, and Google's address only ever carries
    that one calendar: a work account is a second address, not something the personal
    address grows into. Separate several addresses with commas or whitespace.
    """
    raw = _env("VIPA_ICS_URLS") or _env("VIPA_ICS_URL")
    return [u for u in re.split(r"[\s,]+", raw.strip()) if u.startswith("http")]


def feed_names(urls: list[str]) -> list[str]:
    """A short name per feed, so the phone can tell one calendar from another.

    VIPA_ICS_NAMES ("personal,work") names them in the same order as VIPA_ICS_URLS; without
    it the first is "me" and the rest are "cal2", "cal3". The name travels with every
    event into now.json and the day screen colours a row by it.
    """
    raw = _env("VIPA_ICS_NAMES")
    given = [n.strip().lower() for n in re.split(r"[\s,]+", raw.strip()) if n.strip()]
    out = []
    for i in range(len(urls)):
        if i < len(given):
            out.append(re.sub(r"[^a-z0-9_-]", "", given[i]) or "me")
        else:
            out.append("me" if i == 0 else "cal%d" % (i + 1))
    return out


def _feed_paths(i: int) -> tuple[str, str]:
    """(stamp, cache) for feed i; feed 0 keeps the historical filenames."""
    if i == 0:
        return FETCH_STAMP, ICAL_CACHE
    n = i + 1
    return (
        os.path.join(HOME, "ical-%d.stamp" % n),
        os.path.join(HOME, "ical-%d.ics" % n),
    )


# Google's secret iCal address answers 200 with `no-store` and no ETag/Last-Modified,
# so a conditional GET can never save a byte. What does help is gzip (420KB -> 68KB)
# and simply asking less often. On 128kbps that difference is ~600MB/day vs ~10MB/day.
GZIP_OK = True


def atomic_text(path, body):
    folder = os.path.dirname(path)
    os.makedirs(folder, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=folder, mode="w", encoding="utf-8", delete=False
    ) as f:
        try:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            if os.path.exists(f.name):
                os.unlink(f.name)


def fetch_ics(
    url: str, stamp: str, cache: str, label: str = "ical", timeout: int = 30
) -> str | None:
    """Full GET. gzip when offered; None when the feed is unchanged or unreachable."""
    global GZIP_OK
    headers = {"User-Agent": "vipa/1.0"}
    if GZIP_OK:
        headers["Accept-Encoding"] = "gzip"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            enc = (r.headers.get("Content-Encoding") or "").lower()
    except urllib.error.HTTPError as e:
        if e.code == 304:
            return None
        raise

    if enc == "gzip" and GZIP_OK:
        try:
            body = gzip.decompress(raw).decode("utf-8", "replace")
        except OSError:
            GZIP_OK = False
            raise
    else:
        body = raw.decode("utf-8", "replace")

    print(
        "%s: fetched %d bytes%s" % (label, len(raw), " (gzip)" if enc == "gzip" else "")
    )

    # Preserve the last usable feed if an upstream error page is returned as HTTP 200.
    stripped = body.strip().lstrip("\ufeff")
    if not stripped.startswith("BEGIN:VCALENDAR") or not stripped.endswith(
        "END:VCALENDAR"
    ):
        raise ValueError("Incomplete calendar")
    atomic_text(cache, body)
    atomic_text(stamp, store.digest(url))
    return body


def fetch_due(stamp: str = FETCH_STAMP) -> bool:
    """Only hit the network every VIPA_ICS_MIN_INTERVAL seconds (default 5 min)."""
    try:
        every = int(_env("VIPA_ICS_MIN_INTERVAL") or 300)
    except ValueError:
        every = 300
    if every <= 0:
        return True
    try:
        return (dt.datetime.now().timestamp() - os.path.getmtime(stamp)) >= every
    except OSError:
        return True


def write_cache(events: list[dict]) -> None:
    now = store.now()
    horizon = now + dt.timedelta(days=7)
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    inst = expand(events, midnight, horizon)
    seen = set()
    rows = [
        {
            "uid": e.get("uid"),
            "feed": int(e.get("feed") or 0),
            "name": e.get("name") or "me",
            "start": e["start"].isoformat(),
            "end": (e.get("end") or e["start"]).isoformat(),
            "summary": e.get("summary") or "(no title)",
            "location": e.get("location") or "",
            "all_day": bool(e.get("all_day")),
        }
        for e in inst
        if not (
            (e.get("uid") or e.get("summary"), e["start"]) in seen
            or seen.add((e.get("uid") or e.get("summary"), e["start"]))
        )
    ]
    tmp = CACHE + ".tmp"
    os.makedirs(os.path.dirname(CACHE), mode=0o700, exist_ok=True)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(
            {"updated": now.isoformat(), "events": rows},
            f,
            ensure_ascii=False,
            indent=1,
        )
    os.chmod(tmp, 0o600)
    os.replace(tmp, CACHE)


def maybe_notify(events: list[dict]) -> None:
    now = store.now()
    try:
        ledger = json.load(open(LEDGER, encoding="utf-8"))
    except Exception:
        ledger = {}
    changed = False
    for e in expand(events, now, now + dt.timedelta(hours=2)):
        if e.get("all_day"):
            continue
        mins = (e["start"] - now).total_seconds() / 60.0
        if not (WINDOW_BEFORE[0] <= mins <= WINDOW_BEFORE[1]):
            continue
        key = sync.event_key(e).removeprefix("event:")
        if key in ledger:
            continue
        text = sync.event_text(e, e["start"])
        push(text, key)
        ledger[key] = now.isoformat()
        changed = True
    if changed:
        tmp = LEDGER + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(ledger, f, ensure_ascii=False, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, LEDGER)


def push(text, key):
    with store.db(True) as c:
        store.post(c, "event:" + key, "assistant", text)


# ---------------------------------------------------------------- main


def main() -> int:
    urls = feeds()
    if not urls:
        print("VIPA_ICS_URL is not set (~/.vipa/settings.json)", file=sys.stderr)
        return 2

    names = feed_names(urls)
    events: list[dict] = []
    read = 0
    for i, url in enumerate(urls):
        stamp, cache = _feed_paths(i)
        label = "ical[%d]" % (i + 1)
        body = None
        try:
            with open(stamp) as f:
                matching = f.read().strip() == store.digest(url)
        except OSError:
            matching = False
        if not matching or not os.path.isfile(cache) or fetch_due(stamp):
            try:
                body = fetch_ics(url, stamp, cache, label)
            except Exception as e:
                print(
                    "%s: fetch failed: %s" % (label, type(e).__name__), file=sys.stderr
                )

        if body is None:
            if not matching:
                continue
            try:
                with open(cache, encoding="utf-8") as f:
                    body = f.read()
            except OSError as e:
                # one calendar being unreachable must not take the others down
                print("%s: no cached feed: %s" % (label, e), file=sys.stderr)
                continue

        read += 1
        for e in parse_events(body):
            e["feed"] = i
            e["name"] = names[i]
            events.append(e)

    if not read:
        print("no calendar could be read", file=sys.stderr)
        return 1

    write_cache(events)
    maybe_notify(events)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
