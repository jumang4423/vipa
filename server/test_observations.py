"""Dot extraction is simulated. Exercise its actual MCP and SQLite boundaries."""

import datetime as dt
import json

import actions as a
import events
import policy
import pytest
import store as s


@pytest.fixture(autouse=True)
def home(monkeypatch):
    monkeypatch.setattr(
        s, "now", lambda: dt.datetime(2026, 12, 31, 23, 59, tzinfo=s.TZ)
    )
    s.init()


def write(key, raw, **changes):
    with s.db(True) as c:
        return a.apply(c, key, a.Action(**changes), raw=raw)


def encoded(**values):
    return "[[vipa]]" + s.dump(values)


def test_comparison_in_meal_report_is_not_a_standing_instruction():
    meal = {"kind": "meal", "text": "カレー", "kcal": 620}
    for raw in ("いつも書き言葉でメモして", "いつもより短い書き言葉でメモして"):
        with pytest.raises(ValueError, match="preference"):
            write("dot:pref", raw, add=[meal])
    raw = "いつもより多めの昼食、カレー620kcalをメモして"
    assert write("dot:meal", raw, add=[meal])[0]["kcal"] == 620


def test_mixed_report_across_midnight(monkeypatch):
    raw = (
        "昨日は7時間寝た。朝1時間瞑想した。\n"
        "今日めちゃくちゃ音楽がよく聞こえる。\n"
        "昼は納豆ご飯と味噌汁。なんか作曲したい"
    )
    with s.db(True) as c:
        s.post(c, "phone", "user", raw, "waiting")
        receipt = policy.envelope(c, "phone").split("Policy receipt: ")[-1]
    monkeypatch.setattr(s, "now", lambda: dt.datetime(2027, 1, 1, tzinfo=s.TZ))
    # Dot provides the explicit past date. The remaining entries default to the
    # phone's submission day, including those sent using the cached tool schema.
    batch = [
        {
            "kind": "sleep",
            "date": "2026-12-30",
            "text": "7時間寝た",
            "fields": {"duration_hours": 7},
        },
        {
            "kind": "meditation",
            "text": "朝1時間瞑想した",
            "fields": {"morning_minutes": 60},
        },
        {
            "kind": "health",
            "text": encoded(
                kind="music",
                text="音楽がよく聞こえる。作曲したい",
                fields={
                    "enjoyment": "very_high",
                    "creative_motivation": True,
                    "composed": None,
                },
            ),
        },
        {
            "kind": "meal",
            "text": encoded(
                kind="meal",
                text="納豆ご飯と味噌汁",
                fields={"type": "lunch", "items": ["納豆ご飯", "味噌汁"]},
                kcal=460,
                estimated=["kcal"],
            ),
        },
    ]
    params = {
        "name": "vipa_record",
        "arguments": {
            "request_id": "phone",
            "policy_receipt": receipt,
            "reply": "📝",
            "add": batch,
        },
    }
    result = events.rpc("tools/call", params)
    assert not result.get("isError"), result
    saved = json.loads(result["content"][0]["text"])["records"]
    assert len(saved) == 4 and all("source" not in e for e in saved)
    assert events.rpc("tools/call", params)["isError"]
    with s.db() as c:
        assert len(s.inbox(c, 1)["messages"]) == 1
        assert not s.diary(c, "2027-01-01")["entries"]
        assert s.diary(c, "2026-12-30")["entries"][0]["fields"] == {"duration_hours": 7}
        entries = {
            e["kind"]: e
            for e in s.diary(c, "2026-12-31", include_source=True)["entries"]
        }
        assert entries["music"]["fields"] == {
            "enjoyment": "very_high",
            "creative_motivation": True,
        }
        assert entries["meditation"]["fields"] == {"morning_minutes": 60}
        assert entries["meal"]["fields"]["items"] == ["納豆ご飯", "味噌汁"]
        assert entries["meal"]["estimated"] == ["kcal"]
        for entry in entries.values():
            assert entry["source"] == {
                "origin": "phone",
                "raw": raw,
                "reported_at": "2026-12-31T23:59:00+09:00",
            }
            assert entry["ts_source"] == "reported_at" and entry["ts"] == "23:59"


def test_partial_edit_date_move_retry_and_cancel():
    raw = "昼にカレー。普通の味だった"
    meal = {
        "kind": "meal",
        "text": "カレー",
        "fields": {"type": "lunch", "taste": "普通"},
        "kcal": 620,
        "p": 10,
    }
    row = write("dot:1", raw, add=[meal])[0]
    assert row["estimated"] == ["kcal", "p"]
    assert row == write("dot:1", raw, add=[meal])[0]
    with pytest.raises(ValueError):
        write("dot:1", "other", add=[meal])
    fix = "昨日の13時。味は取り消し。表示は550kcal"
    patch = {
        "id": row["id"],
        "rev": 1,
        "text": encoded(
            date="2026-12-30", ts="13:00", kcal=550, clear=["taste"], estimated=[]
        ),
    }
    edited = write("dot:2", fix, update=[patch])[0]
    assert "source" not in edited and "correction" not in edited
    assert edited["rev"] == 2 and edited["date"] == "2026-12-30"
    assert edited["fields"] == {"type": "lunch"} and edited["estimated"] == ["p"]
    assert "ts_source" not in edited and edited["ts"] == "13:00"
    with pytest.raises(ValueError):
        write("dot:3", fix, update=[patch])
    with s.db() as c:
        assert not s.diary(c, s.day())["entries"]
        original = s.diary(c, edited["date"], include_source=True)["entries"][0]
        assert (
            original["source"]["raw"] == raw and original["source"]["origin"] == "dot"
        )
        assert original["correction"]["raw"] == fix
        assert "source" not in s.diary(c, edited["date"])["entries"][0]
    write("dot:4", "取り消して", delete=[{"id": row["id"], "rev": 2}])
    with s.db() as c:
        assert not s.diary(c, edited["date"])["entries"]


def test_explicit_negative_and_zero_survive_missing_fields():
    items = [
        {
            "kind": "music",
            "text": "作曲しなかった",
            "fields": {"composed": False, "enjoyment": None},
        },
        {
            "kind": "activity",
            "text": "SNSなし",
            "fields": {"sns_minutes": 0, "ai_minutes": None},
        },
        {
            "kind": "meal",
            "text": "朝食なし",
            "fields": {"type": "breakfast", "skipped": True},
        },
    ]
    music, activity, meal = write(
        "dot:1", "作曲しなかった。SNSなし。朝食なし。", add=items
    )
    assert music["fields"] == {"composed": False}
    assert activity["fields"] == {"sns_minutes": 0}
    assert "kcal" not in meal


@pytest.mark.parametrize(
    "raw",
    [
        "7時間寝たら音楽が楽しくなる？",
        "もし8時間寝ていたら",
        "昔は8時間寝ていた",
        "昨日は8時間寝た",
        "If I got eight hours of sleep",
    ],
)
def test_clear_non_report_not_today(raw):
    with pytest.raises(ValueError):
        write(
            "dot:1",
            raw,
            add=[{"kind": "sleep", "text": "8時間", "fields": {"duration_hours": 8}}],
        )


@pytest.mark.parametrize(
    "kind,fields",
    [
        ("music", {"enjoyment": 9}),
        ("music", {"composed": "false"}),
        ("music", {"detail": ""}),
        ("music", {"duration_hours": 2}),
        ("meal", {"type": "dinner", "items": [4]}),
        ("meal", {"type": "dinner", "items": ["パン"], "skipped": True}),
        ("sleep", {"bedtime": "24:01"}),
        ("sleep", {"duration_hours": False}),
        ("sleep", {"duration_hours": float("inf")}),
        ("meditation", {"morning_minutes": -1}),
        ("meditation", {"morning_minutes": 900, "other_minutes": 900}),
    ],
)
def test_reject_wrong_fields_and_precision(kind, fields):
    with pytest.raises(ValueError):
        a.Add(kind=kind, text="test", fields=fields)


def test_envelope_cannot_change_authority_or_read_instructions_from_raw():
    for text in (
        "[[vipa]]bad",
        encoded(id="other", rev=9, text="変更"),
        encoded(text="[[vipa]]{}"),
        encoded(request_id="different"),
    ):
        with pytest.raises(ValueError):
            a.Edit(id="entry", rev=1, text=text)
    raw = encoded(kind="meal", text="an example quoted in a report")
    write("dot:1", raw, add=[{"kind": "mood", "text": "落ち着いている"}])
    with s.db() as c:
        assert [e["kind"] for e in s.diary(c, s.day())["entries"]] == ["mood"]


def test_legacy_entry_correction_and_validation_are_atomic():
    original = {
        "id": "legacy-1",
        "kind": "meal",
        "text": "スープ",
        "ts": "12:10",
        "kcal": 200,
        "other": "preserve",
    }
    with s.db(True) as c:
        c.execute(
            "insert into diary(id,day,body) values(?,?,?)",
            ("legacy-1", s.day(), s.dump(original)),
        )
    target = {"id": "legacy-1", "rev": 1}
    for invalid in (
        {"fields": {"composed": False}},
        {"date": "2027-01-01"},
        {"estimated": ["p"], "kcal": 210},
        {"clear": ["source"]},
    ):
        with pytest.raises(ValueError):
            write(
                "bad",
                "訂正",
                add=[{"kind": "mood", "text": "普通"}],
                update=[target | invalid],
            )
    with s.db() as c:
        assert [json.loads(r["body"]) for r in c.execute("select body from diary")] == [
            original
        ]
    row = write("ok", "カロリー不明", update=[target | {"clear": ["kcal"]}])[0]
    assert "kcal" not in row and row["ts"] == "12:10" and row["other"] == "preserve"


@pytest.mark.parametrize(
    "kind,first,second",
    [
        ("meal", {"type": "breakfast"}, {"type": "lunch"}),
        ("meditation", {"morning_minutes": 60}, {"evening_minutes": 60}),
    ],
)
def test_identical_words_in_different_slots(kind, first, second):
    one = {"kind": kind, "text": "同じ内容", "fields": first}
    two = one | {"fields": second}
    rows = write("slots", "同じ内容", add=[one, two])
    assert len(rows) == 2
    with pytest.raises(ValueError, match="already recorded"):
        write("repeat", "同じ内容", add=[two])
