"""Bounded, read-only answers for unambiguous VIPA requests. No model or browser."""

import datetime as dt
from pathlib import Path
import re
import unicodedata

import ical
import policy
import store as s

# Match the entire utterance. Quoted instructions, edits and follow-ups go to Dot.
MEALS = r"(?:今日の食事(?:記録|履歴)|今日食べたもの|今日何食べた|今日の食事ログ)(?:は|を?(?:教えて|見せて)(?:ください)?)?|today['’]s (?:meals|food log)|what (?:did i|have i) (?:eat|eaten) today"
CALENDAR = r"(今日|明日)の(?:予定|カレンダー)(?:は|を?(?:教えて|見せて)(?:ください)?)?|(today|tomorrow)['’]s (?:schedule|calendar)|(?:what['’]s|what is) on my calendar (today|tomorrow)"
NEXT = r"(?:今日の)?次の予定(?:は|は何|は何時|を?教えて(?:ください)?)?|(?:what['’]s my |my )?next (?:appointment|event)(?: today)?"
TASKS = r"(?:今日の)?(?:google ?tasks|googleタスク|タスク一覧|タスク)(?:は|を?(?:見せて|教えて)(?:ください)?)?|(?:show )?(?:my )?(?:google )?tasks(?: today)?"


COUNT = r"google tasks open count(?: from vipa_routine)?|how many open google tasks (?:do i have|are there)|(?:google ?tasks|googleタスク)の?(?:未完了|未完了タスク)(?:は何件|の件数|はいくつ)"


def clean(text):
    return (
        " ".join(unicodedata.normalize("NFKC", text).casefold().split())
        .rstrip("?.。!")
        .strip()
    )


def wants_tasks(text):
    return bool(re.fullmatch(TASKS, clean(text)) or re.fullmatch(COUNT, clean(text)))


def count_answer(text, future):
    if future is None or not re.fullmatch(COUNT, clean(text)):
        return None
    try:
        snapshot = future.result(timeout=7)
    except TimeoutError:
        return None
    if not snapshot or not isinstance(snapshot.get("open"), list):
        return None
    stamp = snapshot.get("as_of", "")
    if not stamp.startswith(s.day() + "T"):
        return None
    n = len(snapshot["open"])
    return f"Google Tasks · {stamp[11:16]} · " + (
        f"未完了 {n}件" if re.search("[ぁ-んァ-ン一-龠]", text) else f"{n} open"
    )


def fresh(now):
    urls = ical.feeds()
    if not urls:
        return False
    for i, url in enumerate(urls):
        stamp = Path(ical._feed_paths(i)[0])
        if (
            stamp.read_text().strip() != s.digest(url)
            or not 0 <= now.timestamp() - stamp.stat().st_mtime <= 900
        ):
            return False
    return 0 <= now.timestamp() - (s.DATA / "now.json").stat().st_mtime <= 300


def answer(c, text):
    query = clean(text)
    meals = re.fullmatch(MEALS, query)
    calendar = re.fullmatch(CALENDAR, query)
    upcoming = re.fullmatch(NEXT, query)
    if not (calendar or upcoming or meals):
        return None
    # No writes, comparisons, advice, or guessed intent. Preserve ordering after edits.
    if s.pending(c) is not None:
        return None
    policy.read()
    now = s.now()
    ja = bool(re.search("[ぁ-んァ-ン一-龠]", query))
    if meals:
        entries = s.diary(c, now.date().isoformat())["entries"]
        rows = [(e["ts"], e["text"]) for e in entries if e["kind"] == "meal"]
        label = "今日の食事記録" if ja else "Today's meals"
    else:
        if not fresh(now):
            return None
        tomorrow = query.startswith("明日") or "tomorrow" in query
        day = (now.date() + dt.timedelta(days=int(tomorrow))).isoformat()
        events = s.calendar_events()
        if any(
            e["all_day"] and e["start"][:10] <= day <= e["end"][:10] for e in events
        ):
            return None
        rows = sorted(
            (e["start"][11:16], e["summary"]) for e in events if e["start"][:10] == day
        )
        if upcoming:
            rows = [r for r in rows if r[0] > now.strftime("%H:%M")]
            if rows:
                rows = [r for r in rows if r[0] == rows[0][0]]
        label = (
            ("明日" if tomorrow else "今日")
            if ja
            else ("Tomorrow" if tomorrow else "Today")
        )
    if not rows or len(rows) > 8:
        return None
    if any(
        not isinstance(body, str) or not body.strip() or len(body) > 100 or "\n" in body
        for _, body in rows
    ):
        return None
    return label + "\n" + "\n".join(f"{at} {body}" for at, body in rows)
