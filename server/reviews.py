"""Read-only JST reviews. Never infer sentiment from notes or fill in missing days."""

import datetime as dt
import json
import statistics
import unicodedata
from collections import Counter, defaultdict
from itertools import groupby

DAY = dt.timedelta(days=1)
LEVELS = ("very_low", "low", "neutral", "high", "very_high")
SESSIONS = ("morning_minutes", "evening_minutes", "other_minutes")
PAIRS = (
    ("sleep.duration_hours", "music.enjoyment"),
    ("sleep.quality", "mood.mood"),
    ("meditation.logged_minutes", "meditation.equanimity"),
    ("meditation.logged_minutes", "music.creative_motivation"),
    ("activity.exercise", "mood.mood"),
    ("activity.sns_minutes", "mood.attention"),
    ("activity.ai_minutes", "activity.spontaneous_thought"),
    ("activity.ai_minutes", "music.creative_motivation"),
    ("activity.social", "mood.mood"),
    ("activity.offline_minutes", "mood.satisfaction"),
    ("sensitivity.intensity", "mood.stability"),
)
METHOD = (
    "Descriptive only. Estimates, mixed readings and missing fields are excluded. "
    "High means explicit high/very_high or true. Durations use reported values only. "
    "Meditation sums reported slots, which may be incomplete. Pair counts are same-day "
    "and next-calendar-day respectively. Contrasts require 12 paired days and at least "
    "5 per group. Split the first field at its paired median or high vs other explicit answers. "
    "Compare the second field in both groups, checking missing outcomes separately. "
    "Food counts use same-meal satisfaction on distinct days. Selective reporting, "
    "different coverage, overlapping windows and confounders can explain differences. "
    "Report contrary and null results. No causal or medical conclusions."
)


def _normalize(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _summarize(rows, daily):
    kinds = set()
    fields = defaultdict(set)
    foods = defaultdict(set)
    notes = defaultdict(list)
    seen, duplicates = {}, []
    excluded = 0
    for row in rows:
        entry = json.loads(row["body"])
        kind = entry["kind"]
        kinds.add(kind)
        estimates = set(entry.get("estimated") or [])
        excluded += len(estimates)
        values = {
            k: v
            for k, v in (entry.get("fields") or {}).items()
            if k not in estimates and v is not None
        }
        for name, value in values.items():
            if isinstance(value, (bool, int, float, str)):
                fields[f"{kind}.{name}"].add(value)
        if (
            kind == "meal"
            and not values.get("skipped")
            and values.get("satisfaction") in LEVELS
        ):
            for item in values.get("items", []):
                foods[_normalize(item)].add(values["satisfaction"])
        if daily:
            text = entry.get("text") or ""
            if text:
                notes[kind].append(
                    {
                        "id": row["id"],
                        "rev": row["rev"],
                        "ts": entry.get("ts"),
                        "ts_source": entry.get("ts_source"),
                        "estimated": sorted(estimates),
                        "excerpt": text[:160],
                    }
                )
            key = (
                kind,
                _normalize(text) or entry.get("kg"),
                values.get("type"),
                tuple(k for k in SESSIONS if k in values),
            )
            if key[1] is not None and key in seen:
                duplicates.append([seen[key], row["id"]])
            seen[key] = row["id"]

    mixed = sorted(k for k, v in fields.items() if len(v) > 1)
    signals = {k: next(iter(v)) for k, v in fields.items() if len(v) == 1}
    slots = [f"meditation.{slot}" for slot in SESSIONS]
    minutes = [signals[k] for k in slots if k in signals]
    if minutes and not set(slots).intersection(mixed) and sum(minutes) <= 1440:
        signals["meditation.logged_minutes"] = sum(minutes)
    return {
        "kinds": sorted(kinds),
        "signals": signals,
        "estimates_excluded": excluded,
        "foods": {k: next(iter(v)) for k, v in foods.items() if len(v) == 1},
        "notes": dict(notes),
        "possible_duplicates": duplicates,
        "multiple_values": mixed,
    }


def _measure(value):
    if value in LEVELS:
        return value in ("high", "very_high")
    if isinstance(value, (bool, int, float)):
        return value
    return None


def _counts(values):
    return {"days": len(values), "high_or_true": sum(values)}


def _contrast(pairs):
    """Compare observed frequencies. The split never depends on the outcome."""
    xs = [x for x, y in pairs if y is not None]
    if len(xs) < 12:
        return None
    split = {}
    if isinstance(xs[0], bool):
        groups = pairs
    else:
        median = statistics.median(xs)
        # Keep ties together, even if one group becomes too small to compare.
        inclusive = sum(x < median for x in xs) > sum(x > median for x in xs)
        groups = [(x >= median if inclusive else x > median, y) for x, y in pairs]
        split = {"at_least" if inclusive else "above": median}
    for name, upper in (("upper", True), ("lower", False)):
        values = [y for high, y in groups if high == upper]
        observed = [y for y in values if y is not None]
        if len(observed) < 5:
            return None
        split[name] = _counts(observed)
        if len(values) > len(observed):
            split[name]["missing_outcomes"] = len(values) - len(observed)
    return split


def _associations(data, end):
    results = {}
    for x, y in PAIRS:
        counts, contrasts = [], {}
        for lag in (0, 1):
            pairs = []
            for day, signals in data.items():
                if x in signals and (not lag or day < end):
                    outcome = data.get(day + DAY * lag, {}).get(y)
                    pairs.append((signals[x], outcome))
            counts.append(sum(y is not None for x, y in pairs))
            contrast = _contrast(pairs)
            if contrast:
                contrasts["next_day" if lag else "same_day"] = contrast
        results[f"{x} × {y}"] = dict(paired_days=counts, **contrasts)
    return results


def _window(days, start, end, *, analyze=False):
    by_kind = Counter()
    observations = defaultdict(list)
    food_days = defaultdict(list)
    data = {}
    excluded = 0
    for day, record in days.items():
        if not start <= day <= end:
            continue
        by_kind.update(record["kinds"])
        excluded += record["estimates_excluded"]
        data[day] = {}
        for field, raw in record["signals"].items():
            value = _measure(raw)
            if value is not None:
                data[day][field] = value
                observations[field].append(value)
        for item, value in record["foods"].items():
            food_days[item].append(_measure(value))

    summary = {
        k: _counts(v)
        if isinstance(v[0], bool)
        else {"days": len(v), "median": statistics.median(v)}
        for k, v in sorted(observations.items())
    }
    # Choose common foods by coverage only. A day may mention more than one food.
    common = sorted(food_days, key=lambda item: (-len(food_days[item]), item))
    meals = {k: _counts(food_days[k]) for k in common[:6] if len(food_days[k]) >= 5}
    return dict(
        start=start.isoformat(),
        end=end.isoformat(),
        days=(end - start).days + 1,
        logged_days=len(data),
        days_by_kind=dict(by_kind),
        estimates_excluded=excluded,
        observations=summary,
        meal_satisfaction_by_item=meals,
        **({"associations": _associations(data, end)} if analyze else {}),
    )


def _shift(days, end):
    """Only a large difference from both earlier weeks can reach the phone."""
    for field in ("music.enjoyment", "music.creative_motivation"):
        weeks = []
        for week in range(3):
            values = [
                _measure(row["signals"].get(field))
                for d, row in days.items()
                if (end - d).days // 7 == week
            ]
            weeks.append([v for v in values if v is not None])
        if min(map(len, weeks)) < 6:
            continue
        now, prev, earlier = map(statistics.mean, weeks)
        if now - max(prev, earlier) >= 0.6 or min(prev, earlier) - now >= 0.6:
            return {
                "field": field,
                "recent": _counts(weeks[0]),
                "previous": _counts(weeks[1] + weeks[2]),
            }


def highlight(report):
    shift = report.get("shift")
    if report["period"] != "weekly" or not shift:
        return None
    label = {
        "music.enjoyment": "音楽がとても心地よかった",
        "music.creative_motivation": "自然に作曲したくなった",
    }[shift["field"]]
    a, b = shift["recent"], shift["previous"]
    return (
        f"{label}との記録は、この7日間で{a['days']}日中{a['high_or_true']}日、"
        f"その前の14日間で{b['days']}日中{b['high_or_true']}日でした。"
    )


def report(c, period, end):
    if period not in ("daily", "weekly", "monthly"):
        raise ValueError("Unknown review period")
    if period != "daily" and end.toordinal() < (90 if period == "monthly" else 14):
        raise ValueError("Review date does not fit the requested period")
    rows = c.execute(
        """select day,id,rev,body from diary where deleted=0 and day between ? and ?
        order by day,json_extract(body,'$.ts'),rowid""",
        (str(end) if period == "daily" else "0001-01-01", str(end)),
    )
    days = {
        dt.date.fromisoformat(day): _summarize(group, period == "daily")
        for day, group in groupby(rows, lambda row: row["day"])
    }
    result = {"period": period, "end": str(end)}
    if period == "daily":
        return dict(**result, **(days.get(end) or _summarize([], True)))
    result["method"] = METHOD
    if period == "weekly":
        start = end - 6 * DAY
        previous_end = start - DAY
        result["windows"] = {
            "recent": _window(days, start, end),
            "previous": _window(days, start - 7 * DAY, previous_end),
            "prior": _window(days, min(days), previous_end)
            if days and min(days) < start
            else None,
        }
        result["shift"] = _shift(days, end)
    else:
        result["windows"] = {
            "last_30": _window(days, end - 29 * DAY, end, analyze=True),
            "last_90": _window(days, end - 89 * DAY, end, analyze=True),
            "all": _window(days, min(days), end, analyze=True) if days else None,
        }
    return result
