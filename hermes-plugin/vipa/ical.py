#!/usr/bin/env python3
"""Keep the phone's calendar cache warm, and speak 30 minutes before an event.

Two jobs, one process, run every minute by launchd:

  1. fetch the iCal feed (conditional GET — a few hundred bytes when nothing changed),
     expand recurrences, and write ~/.hermes/vipa/now.json
  2. for every event starting in 25..35 minutes, POST one line to the phone once
     (a ledger in ~/.hermes/vipa/notified.json keeps it from repeating)

No agent, no browser. The secret feed URLs live in ~/.hermes/.env as VIPA_ICS_URL (or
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

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.expanduser("~/.hermes")
CACHE = os.path.join(HOME, "vipa", "now.json")
LEDGER = os.path.join(HOME, "vipa", "notified.json")
TZ = dt.timezone(dt.timedelta(hours=9))

WINDOW_BEFORE = (25, 35)      # minutes before an event to speak


def _env(name: str) -> str:
    v = os.environ.get(name, "").strip()
    if v:
        return v
    try:
        with open(os.path.join(HOME, ".env"), encoding="utf-8") as f:
            for line in f:
                if line.startswith(name + "="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except OSError:
        pass
    return ""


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
    """Return (aware datetime in JST, all_day)."""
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
    return d.replace(tzinfo=TZ), False


def parse_events(text: str) -> list[dict]:
    events, cur, in_event = [], {}, False
    for line in _unfold(text):
        if line == "BEGIN:VEVENT":
            cur, in_event = {}, True
            continue
        if line == "END:VEVENT":
            in_event = False
            if cur.get("start"):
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
            overridden.add((e["uid"], e["recurrence_id"]))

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
                if (e.get("uid"), occ) in overridden:
                    continue
                if occ < end and occ + dur > start:
                    out.append(dict(e, start=occ, end=occ + dur, recurrence_id=occ.isoformat()))
        except Exception:
            continue
    out.sort(key=lambda x: x["start"])
    return out


# ---------------------------------------------------------------- io

FETCH_STAMP = os.path.join(HOME, "vipa", "ical.stamp")
ICAL_CACHE = os.path.join(HOME, "vipa", "ical.ics")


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

    VIPA_ICS_NAMES ("me,kiei") names them in the same order as VIPA_ICS_URLS; without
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
    return (os.path.join(HOME, "vipa", "ical-%d.stamp" % n),
            os.path.join(HOME, "vipa", "ical-%d.ics" % n))


# Google's secret iCal address answers 200 with `no-store` and no ETag/Last-Modified,
# so a conditional GET can never save a byte. What does help is gzip (420KB -> 68KB)
# and simply asking less often. On 128kbps that difference is ~600MB/day vs ~10MB/day.
GZIP_OK = True


def fetch_ics(url: str, stamp: str, cache: str, label: str = "ical",
              timeout: int = 30) -> str | None:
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

    print("%s: fetched %d bytes%s" % (label, len(raw), " (gzip)" if enc == "gzip" else ""))

    os.makedirs(os.path.dirname(stamp), mode=0o700, exist_ok=True)
    with open(stamp, "w") as f:
        f.write(str(int(dt.datetime.now().timestamp())))
    with open(cache, "w", encoding="utf-8") as f:
        f.write(body)
        os.chmod(f.name, 0o600)
    return body


def fetch_due(stamp: str = FETCH_STAMP) -> bool:
    """Only hit the network every VIPA_ICS_MIN_INTERVAL seconds (default 10 min)."""
    try:
        every = int(_env("VIPA_ICS_MIN_INTERVAL") or 600)
    except ValueError:
        every = 600
    if every <= 0:
        return True
    try:
        return (dt.datetime.now().timestamp() - os.path.getmtime(stamp)) >= every
    except OSError:
        return True


def write_cache(events: list[dict]) -> None:
    now = dt.datetime.now(TZ)
    horizon = now + dt.timedelta(days=7)
    inst = expand(events, now - dt.timedelta(hours=6), horizon)
    seen = set()
    rows = [{
        "uid": e.get("uid"),
        "feed": int(e.get("feed") or 0),
        "name": e.get("name") or "me",
        "start": e["start"].isoformat(),
        "end": (e.get("end") or e["start"]).isoformat(),
        "summary": e.get("summary") or "(no title)",
        "location": e.get("location") or "",
        "all_day": bool(e.get("all_day")),
    } for e in inst if not ((e.get("uid"), e["start"]) in seen or seen.add((e.get("uid"), e["start"])))]
    tmp = CACHE + ".tmp"
    os.makedirs(os.path.dirname(CACHE), mode=0o700, exist_ok=True)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"updated": now.isoformat(), "events": rows}, f, ensure_ascii=False, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, CACHE)


def maybe_notify(events: list[dict]) -> None:
    now = dt.datetime.now(TZ)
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
        key = "%s@%s" % (e.get("uid") or e.get("summary"), e["start"].isoformat())
        if key in ledger:
            continue
        hhmm = e["start"].strftime("%H:%M")
        text = "%s %s（30分前）" % (hhmm, e.get("summary") or "予定")
        if e.get("location"):
            text += " " + e["location"][:24]
        push(text)
        ledger[key] = now.isoformat()
        changed = True
    if changed:
        tmp = LEDGER + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(ledger, f, ensure_ascii=False, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, LEDGER)


def push(text: str, port: int | None = None) -> None:
    port = port or int(_env("VIPA_PORT") or 8099)
    body = json.dumps({"text": text}).encode()
    req = urllib.request.Request("http://127.0.0.1:%d/api/push" % port, data=body,
                                 headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=8).read()
    except Exception as e:
        print("push failed: %s" % e, file=sys.stderr)


# ---------------------------------------------------------------- main

def main() -> int:
    urls = feeds()
    if not urls:
        print("VIPA_ICS_URL is not set (~/.hermes/.env)", file=sys.stderr)
        return 2

    names = feed_names(urls)
    events: list[dict] = []
    read = 0
    for i, url in enumerate(urls):
        stamp, cache = _feed_paths(i)
        label = "ical[%d]" % (i + 1)
        body = None
        if fetch_due(stamp):
            try:
                body = fetch_ics(url, stamp, cache, label)
            except Exception as e:
                print("%s: fetch failed: %s" % (label, e), file=sys.stderr)

        if body is None:
            try:
                body = open(cache, encoding="utf-8").read()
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
