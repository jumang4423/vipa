#!/usr/bin/env python3
"""Macで毎分予定を確認し、開始前30分以内に一度だけ通知する。非公開の配信URLは設定に置き、取得結果と通知履歴はデータ領域に保存する。"""

from __future__ import annotations

import datetime as dt
import gzip
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
import store

HOME = str(store.DATA)
CACHE = os.path.join(HOME, "now.json")
LEDGER = os.path.join(HOME, "notified.json")
TZ = dt.timezone(dt.timedelta(hours=9))

WINDOW_BEFORE = (0, 30)  # 通知対象となる開始前の分数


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
    """iCalの行をプロパティ名、パラメーター、値に分解する。"""
    head, _, value = line.partition(":")
    parts = head.split(";")
    params = {}
    for p in parts[1:]:
        k, _, v = p.partition("=")
        params[k.upper()] = v
    return parts[0].upper(), params, value


def _when(params: dict, value: str) -> tuple[dt.datetime | None, bool]:
    """日本時間の日時と終日フラグを返す。"""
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
    """繰り返しを展開し、指定した期間と重なる予定を返す。"""
    # 個別に変更・取り消しされた回は、元の繰り返し規則から再作成しない。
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
                    out.append(
                        dict(e, start=occ, end=occ + dur, recurrence_id=occ.isoformat())
                    )
        except Exception:
            continue
    out.sort(key=lambda x: x["start"])
    return out


# ---------------------------------------------------------------- io

FETCH_STAMP = os.path.join(HOME, "ical.stamp")
ICAL_CACHE = os.path.join(HOME, "ical.ics")


def feeds() -> list[str]:
    """設定順に配信URLを取得する。複数指定の VIPA_ICS_URLS を優先する。"""
    raw = _env("VIPA_ICS_URLS") or _env("VIPA_ICS_URL")
    return [u for u in re.split(r"[\s,]+", raw.strip()) if u.startswith("http")]


def feed_names(urls: list[str]) -> list[str]:
    """各配信元に短い名前を付ける。VIPA_ICS_NAMES はURLと同じ順で指定する。"""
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
    """配信元ごとの取得時刻とキャッシュのパス。最初の配信元は従来のファイル名を保つ。"""
    if i == 0:
        return FETCH_STAMP, ICAL_CACHE
    n = i + 1
    return (
        os.path.join(HOME, "ical-%d.stamp" % n),
        os.path.join(HOME, "ical-%d.ics" % n),
    )


# 条件付き取得に対応していない配信元でも、gzipと取得間隔の調整で通信量を抑える。
GZIP_OK = True


def fetch_ics(
    url: str, stamp: str, cache: str, label: str = "ical", timeout: int = 30
) -> str | None:
    """可能ならgzipで取得し、変更がない場合や取得できない場合は None を返す。"""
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
        "%s から %d バイト取得%s"
        % (label, len(raw), " (gzip)" if enc == "gzip" else "")
    )

    os.makedirs(os.path.dirname(stamp), mode=0o700, exist_ok=True)
    with open(stamp, "w") as f:
        f.write(str(int(dt.datetime.now().timestamp())))
    with open(cache, "w", encoding="utf-8") as f:
        f.write(body)
        os.chmod(f.name, 0o600)
    return body


def fetch_due(stamp: str = FETCH_STAMP) -> bool:
    """VIPA_ICS_MIN_INTERVAL 秒ごとに取得する。初期値は10分。"""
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
    now = store.now()
    horizon = now + dt.timedelta(days=7)
    inst = expand(events, now - dt.timedelta(hours=6), horizon)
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
            (e.get("uid"), e["start"]) in seen or seen.add((e.get("uid"), e["start"]))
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
        key = "%s@%s" % (e.get("uid") or e.get("summary"), e["start"].isoformat())
        if key in ledger:
            continue
        hhmm = e["start"].strftime("%H:%M")
        text = "%s %s（30分前）" % (hhmm, e.get("summary") or "予定")
        if e.get("location"):
            text += " " + e["location"][:24]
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
        print("VIPA_ICS_URL が未設定です（~/.vipa/settings.json）", file=sys.stderr)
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
                print("%s の取得に失敗しました。%s" % (label, e), file=sys.stderr)

        if body is None:
            try:
                body = open(cache, encoding="utf-8").read()
            except OSError as e:
                # 一つの配信元で失敗しても残りの処理を続ける。
                print("%s のキャッシュがありません。%s" % (label, e), file=sys.stderr)
                continue

        read += 1
        for e in parse_events(body):
            e["feed"] = i
            e["name"] = names[i]
            events.append(e)

    if not read:
        print("カレンダーを一つも読み込めませんでした。", file=sys.stderr)
        return 1

    write_cache(events)
    maybe_notify(events)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
