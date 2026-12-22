"""Validated attributes on the existing diary JSON. Missing means unreported."""

import json
import re
import unicodedata
from typing import Annotated

import store as s
from pydantic import Field, StrictBool, StrictFloat, StrictInt

FIELD_NAMES = {
    kind: tuple(names.split())
    for kind, names in {
        "sleep": "bedtime wake_time duration_hours quality waking_mood waking_body awakened",
        "meditation": "morning_minutes evening_minutes other_minutes focus clarity equanimity reaction",
        "meal": "type items skipped taste clarity satisfaction craving caffeine alcohol supplements",
        "music": "enjoyment detail immersion want_listen creative_motivation composed",
        "sensitivity": "sound light smell touch comfort intensity",
        "mood": (
            "mood anxiety irritation boredom loneliness calm attachment reaction "
            "recovery_minutes idle_comfort urgency attention satisfaction stability"
        ),
        "activity": (
            "exercise walk outdoors sunlight_minutes social work_minutes creative_minutes "
            "sns_minutes ai_minutes offline_minutes spontaneous_thought"
        ),
    }.items()
}
BOOLS = {
    "awakened",
    "skipped",
    "want_listen",
    "creative_motivation",
    "composed",
    "exercise",
    "walk",
    "outdoors",
    "social",
    "spontaneous_thought",
}
NUTRIENTS = {"kcal", "p", "f", "c"}
SHORT = Annotated[str, Field(min_length=1, max_length=300)]
Value = (
    SHORT
    | StrictBool
    | StrictInt
    | StrictFloat
    | Annotated[list[SHORT], Field(min_length=1, max_length=50)]
)
DESCRIPTION = (
    "Optional attributes by kind. "
    + ". ".join(kind + ": " + ", ".join(keys) for kind, keys in FIELD_NAMES.items())
    + ". Booleans: "
    + ", ".join(sorted(BOOLS))
    + ". Use numbers for hours/minutes, HH:MM for times, list of strings for items, short strings otherwise."
)


def unpack(data):
    """Decode a tool argument from a cached schema, never the owner's message."""
    prefix = "[[vipa]]"
    if not isinstance(data, dict) or not isinstance(data.get("text"), str):
        return data
    text = data["text"].strip()
    if not text.startswith(prefix):
        return data
    if len(text) > 2000:
        raise ValueError("observation envelope too long")
    try:
        payload = json.loads(text[len(prefix) :])
    except (ValueError, RecursionError):
        raise ValueError("invalid observation JSON") from None
    if not isinstance(payload, dict) or {"id", "rev"} & payload.keys():
        raise ValueError("expected observation fields only")
    if str(payload.get("text", "")).lstrip().startswith(prefix):
        raise ValueError("nested observation")
    outer = {k: v for k, v in data.items() if k != "text" and v is not None}
    if outer.get("kind") == "health" and "kind" in payload:
        del outer["kind"]
    if any(outer[k] != payload[k] for k in outer.keys() & payload.keys()):
        raise ValueError("conflicting observation fields")
    return outer | payload


def validate(kind, fields):
    for key, value in fields.items():
        if key not in FIELD_NAMES.get(kind, ()):
            raise ValueError("unexpected attribute for this kind")
        if key in BOOLS:
            valid = isinstance(value, bool)
        elif key.endswith(("_minutes", "_hours")):
            valid = type(value) in (int, float) and 0 <= value
            if key != "recovery_minutes":
                valid = valid and value <= (24 if key == "duration_hours" else 1440)
        elif key == "items":
            valid = isinstance(value, list)
        elif key == "type":
            valid = value in ("breakfast", "lunch", "dinner", "snack")
        elif key in ("bedtime", "wake_time"):
            valid = isinstance(value, str) and re.fullmatch(
                r"([01][0-9]|2[0-3]):[0-5][0-9]", value
            )
        else:
            valid = isinstance(value, str)
        if not valid:
            raise ValueError("invalid value for " + key)
    if (
        kind == "meditation"
        and sum(v for k, v in fields.items() if k.endswith("_minutes")) > 1440
    ):
        raise ValueError("meditation exceeds one day")


def combine(op, previous):
    """Partial edits preserve untouched values and their estimate labels."""
    values = op.model_dump(
        exclude_none=True, exclude={"id", "rev", "date", "fields", "clear", "estimated"}
    )
    fields = op.fields or {}
    touched = values.keys() | fields.keys()
    clear = set(getattr(op, "clear", None) or ())
    if not touched and not clear and op.date is None:
        raise ValueError("empty patch")
    if clear & touched:
        raise ValueError("cannot set and clear the same field")
    entry = previous | values
    merged = previous.get("fields", {}) | fields
    for name in clear:
        if name in merged:
            del merged[name]
        elif name in NUTRIENTS and name in entry:
            del entry[name]
        else:
            raise ValueError("clear only a recorded attribute or nutrient")
    if merged:
        entry["fields"] = merged
    else:
        entry.pop("fields", None)
    # Conservative default for older tools with no estimate flags.
    flags = set(previous.get("estimated", [])) - touched - clear
    flags.update(op.estimated if op.estimated is not None else touched & NUTRIENTS)
    if flags or op.estimated is not None or "estimated" in previous:
        entry["estimated"] = sorted(flags)
    if op.ts is not None:
        entry.pop("ts_source", None)
    return entry


def report(c, key, raw):
    at = s.now()
    if raw is not None:
        if not raw.strip():
            raise ValueError("missing Dot report")
        origin = "dot"
    else:
        message = c.execute(
            "select text,ts from messages where key=? and role='user'", (key,)
        ).fetchone()
        if not message:
            return at, None  # Local maintenance, no phone or Dot turn.
        at = s.reported_at(key, message["ts"])
        raw, origin = message["text"], "phone"
    return at, {"origin": origin, "raw": raw, "reported_at": at.isoformat()}


def check_report(source, day, at):
    if day > at.date():
        raise ValueError("future observations are not records")
    if not source:
        return
    # Dot separates mixed statements. Catch clear single non-reports even if a
    # client proposes a write. Do not attempt to infer a date or fact here.
    text = unicodedata.normalize("NFKC", source["raw"]).strip().casefold()
    if re.search(r"[。!?\n]|\.\s", text.rstrip("。.!?")):
        return
    recurring = re.match(
        r"毎回|今後|これから|いつも|今度から|(?:食事|睡眠)?の?記録[はをの]|書式|.{0,24}次から.{0,12}記録",
        text,
    )
    standing_note = "メモして" in text and not re.match(r"いつも(?:より|と同じ|通り|どおり)", text)
    preference = (
        recurring
        and (
            standing_note
            or re.search(r"書き言葉|文体|書式|要点だけ|記録するよう|まとめて保存するよう|覚えて|忘れて|撤回|記憶して", text)
        )
    ) or re.match(r"(?:メモリ[ーに]|覚えて|忘れて).*(?:記録|書式|好み)", text)
    if preference and not re.search(r"食べた|食べました|飲んだ|飲みました|寝た|寝ました|起きた|起きました", text):
        raise ValueError("a preference is not a report")
    question = text.rstrip("。.!").endswith(
        ("?", "ですか", "ますか", "ましたか", "でしょうか")
    )
    if (
        question
        and not re.search(
            r"記録して|残して|訂正して|消して|(?:please|can you|could you) (?:log|record|correct|delete)\b",
            text,
        )
        or re.match(
            r"(?:もし(?:も)?(?:[、, ]|.*(?:なら|たら|れば))|仮に|(?:what )?if\b|suppose\b)",
            text,
        )
    ):
        raise ValueError("a question or hypothetical is not a report")
    if (
        day == at.date()
        and "今日" not in text
        and re.match(
            r"昔は|以前は|子供の頃|子どもの頃|昨日[は、, ]|一昨日|yesterday\b|i used to\b",
            text,
        )
    ):
        raise ValueError("check the date of this past report")


def slots(entry):
    fields = entry.get("fields", {})
    if entry["kind"] == "meditation":
        return {k for k in fields if k.endswith("_minutes")}
    return {fields["type"]} if "type" in fields else set()


def check_duplicate(c, date, entry):
    # The same words can describe separate meals or meditation sessions.
    reported = slots(entry)
    for row in c.execute(
        """select body from diary
           where day=? and deleted=0 and id!=? and json_extract(body,'$.kind')=?
           and (json_extract(body,'$.text')=? or json_extract(body,'$.kg')=?)""",
        (date, entry["id"], entry["kind"], entry.get("text"), entry.get("kg")),
    ):
        previous = slots(json.loads(row[0]))
        if not reported or not previous or reported & previous:
            raise ValueError("already recorded, update by id")


def receipt(result):
    """Keep verbatim reports in SQLite. Only echo changed values to the agent."""
    for e in result:
        e.pop("source", None)
        e.pop("correction", None)
    return result
