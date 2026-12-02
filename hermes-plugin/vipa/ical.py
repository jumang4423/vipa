#!/usr/bin/env python3
"""Keep the phone's calendar cache warm, and speak 30 minutes before an event.

Two jobs, one process, run every minute by launchd:

  1. fetch the iCal feed (conditional GET — a few hundred bytes when nothing changed),
     expand recurrences, and write ~/.hermes/vipa/now.json
  2. for every event starting in 25..35 minutes, POST one line to the phone once
     (a ledger in ~/.hermes/vipa/notified.json keeps it from repeating)

No agent, no browser. The secret feed URL lives in ~/.hermes/.env as VIPA_ICS_URL and is
never written into this repository.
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

# Google's secret iCal address answers 200 with `no-store` and no ETag/Last-Modified,
# so a conditional GET can never save a byte. What does help is gzip (420KB -> 68KB)
# and simply asking less often. On 128kbps that difference is ~600MB/day vs ~10MB/day.
GZIP_OK = True


def fetch_ics(url: str, timeout: int = 30) -> str | None:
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

    print("ical: fetched %d bytes%s" % (len(raw), " (gzip)" if enc == "gzip" else ""))

    os.makedirs(os.path.dirname(FETCH_STAMP), mode=0o700, exist_ok=True)
    with open(FETCH_STAMP, "w") as f:
        f.write(str(int(dt.datetime.now().timestamp())))
    with open(ICAL_CACHE, "w", encoding="utf-8") as f:
        f.write(body)
        os.chmod(f.name, 0o600)
    return body


def fetch_due() -> bool:
    """Only hit the network every VIPA_ICS_MIN_INTERVAL seconds (default 10 min)."""
    try:
        every = int(_env("VIPA_ICS_MIN_INTERVAL") or 600)
    except ValueError:
        every = 600
    if every <= 0:
        return True
    try:
        return (dt.datetime.now().timestamp() - os.path.getmtime(FETCH_STAMP)) >= every
    except OSError:
        return True


def write_cache(events: list[dict]) -> None:
    now = dt.datetime.now(TZ)
    horizon = now + dt.timedelta(days=7)
    inst = expand(events, now - dt.timedelta(hours=6), horizon)
    seen = set()
    rows = [{
        "uid": e.get("uid"),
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
    url = _env("VIPA_ICS_URL")
    if not url:
        print("VIPA_ICS_URL is not set (~/.hermes/.env)", file=sys.stderr)
        return 2

    body = None
    if fetch_due():
        try:
            body = fetch_ics(url)
        except Exception as e:
            print("fetch failed: %s" % e, file=sys.stderr)

    if body is None:
        try:
            body = open(ICAL_CACHE, encoding="utf-8").read()
        except OSError as e:
            print("no cached feed: %s" % e, file=sys.stderr)
            return 1

    events = parse_events(body)
    write_cache(events)
    maybe_notify(events)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
