import datetime as dt
import json

import pytest
import reviews
import store as s

END = dt.date(2026, 1, 4)


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(s, "DATA", tmp_path / "data")
    s.init()
    with s.db(True) as c:
        yield c


def add(c, ago, kind, **fields):
    entry = {"id": s.uid(), "kind": kind, "text": kind, "ts": "12:00", "fields": fields}
    c.execute(
        "insert into diary(id,day,body) values(?,?,?)",
        (entry["id"], str(END - dt.timedelta(days=ago)), s.dump(entry)),
    )
    return entry["id"]


def test_daily_preserves_conflicts_without_mutating_or_including_raw(db):
    first = add(db, 0, "sleep", duration_hours=7, quality="high")
    second = add(db, 0, "sleep", duration_hours=5)
    db.execute(
        """update diary set rev=2,body=json_set(body,'$.text',' Ｓｌｅｅｐ ',
           '$.source.raw','private','$.estimated',json('["quality"]')) where id=?""",
        (first,),
    )
    add(db, 0, "meditation", morning_minutes=60)
    add(db, 0, "meditation", evening_minutes=30)
    add(db, 0, "music", creative_motivation=False)
    add(db, 1, "mood", mood="high")
    count = db.total_changes
    daily = reviews.report(db, "daily", END)
    assert daily["possible_duplicates"] == [[first, second]]
    assert daily["multiple_values"] == ["sleep.duration_hours"]
    assert daily["estimates_excluded"] == 1
    assert "sleep.quality" not in daily["signals"]
    assert "sleep.duration_hours" not in daily["signals"]
    assert daily["signals"]["music.creative_motivation"] is False
    assert daily["signals"]["meditation.logged_minutes"] == 90
    assert "mood" not in daily["notes"]
    assert daily["notes"]["sleep"][0]["rev"] == 2
    assert "private" not in s.dump(daily)
    assert db.total_changes == count
    db.execute("update diary set deleted=1 where id=?", (first,))
    corrected = reviews.report(db, "daily", END)
    assert corrected["signals"]["sleep.duration_hours"] == 5
    assert corrected["possible_duplicates"] == []


def test_sparse_windows_do_not_count_unknown_as_zero_or_bridge_gaps(db):
    assert reviews.report(db, "monthly", END)["windows"]["all"] is None
    assert reviews.report(db, "daily", END)["notes"] == {}
    db.execute(
        "insert into diary(id,day,body) values(?,?,?)",
        ("legacy", str(END), json.dumps({"kind": "meal", "text": "soup"})),
    )
    add(db, 0, "music", enjoyment="心地よかったかもしれない")
    add(db, 2, "music", enjoyment="low")
    add(db, 4, "sleep", duration_hours=5)
    add(db, 29, "sleep", duration_hours=7)
    add(db, 30, "sleep", duration_hours=9)
    add(db, 89, "activity", ai_minutes=0)
    add(db, 90, "activity", ai_minutes=30)
    add(db, -1, "activity", ai_minutes=200)
    windows = reviews.report(db, "monthly", END)["windows"]
    last = windows["last_30"]
    assert last["logged_days"] == 4 and last["days"] == 30
    assert last["days_by_kind"]["meal"] == 1
    assert last["observations"]["music.enjoyment"] == {"days": 1, "high_or_true": 0}
    assert last["observations"]["sleep.duration_hours"] == {"days": 2, "median": 6}
    assert last["associations"]["sleep.duration_hours × music.enjoyment"] == {
        "paired_days": [0, 0]
    }
    assert windows["last_90"]["observations"]["activity.ai_minutes"] == {
        "days": 1,
        "median": 0,
    }
    assert windows["all"]["observations"]["activity.ai_minutes"] == {
        "days": 2,
        "median": 15,
    }
    assert windows["all"]["days"] == 91
    assert reviews.highlight(reviews.report(db, "weekly", END)) is None


def test_associations_preserve_reverse_and_next_day_patterns(db):
    for i in range(14):
        add(db, i, "sleep", duration_hours=8 if i % 2 else 5)
        add(db, i, "music", enjoyment="low" if i % 2 else "very_high")
        add(db, i, "activity", social=bool(i % 2), exercise=i < 4)
        add(db, i, "mood", mood="low" if i % 2 else "high")
    window = reviews.report(db, "monthly", END)["windows"]["last_30"]
    pairs = window["associations"]
    contrast = pairs["sleep.duration_hours × music.enjoyment"]
    assert contrast["paired_days"] == [14, 13]
    assert contrast["same_day"]["above"] == 6.5
    assert contrast["same_day"]["upper"] == {"days": 7, "high_or_true": 0}
    assert contrast["same_day"]["lower"] == {"days": 7, "high_or_true": 7}
    assert pairs["activity.social × mood.mood"]["next_day"]["upper"] == {
        "days": 7,
        "high_or_true": 7,
    }
    assert pairs["activity.exercise × mood.mood"] == {"paired_days": [14, 13]}


def test_foods_are_paired_with_same_meal_and_counted_once_per_day(db):
    for i in range(7):
        add(db, i, "meal", items=["ご飯", "ご飯"], satisfaction="high")
        add(db, i, "meal", items=["パン"], satisfaction="neutral")
        add(db, i, "meal", items=["みそ汁"])
    add(db, 0, "meal", items=["パン"], satisfaction="very_high")
    w = reviews.report(db, "weekly", END)["windows"]
    assert w["recent"]["meal_satisfaction_by_item"] == {
        "ご飯": {"days": 7, "high_or_true": 7},
        "パン": {"days": 6, "high_or_true": 0},
    }
    assert w["prior"] is None


@pytest.mark.parametrize("field", ["enjoyment", "creative_motivation"])
@pytest.mark.parametrize("reverse", [False, True])
def test_weekly_only_large_repeated_contrasts_reach_phone(db, field, reverse):
    for i in range(21):
        high = (i < 7) != reverse
        value = ("high" if high else "low") if field == "enjoyment" else high
        add(db, i, "music", **{field: value})
        if i == 18:
            assert reviews.highlight(reviews.report(db, "weekly", END)) is None
    weekly = reviews.report(db, "weekly", END)
    assert weekly["windows"]["previous"]["logged_days"] == 7
    assert weekly["windows"]["prior"]["logged_days"] == 14
    assert weekly["shift"]["field"] == "music." + field
    text = reviews.highlight(weekly)
    assert "7日中" in text and "14日中" in text
    assert reviews.highlight(reviews.report(db, "monthly", END)) is None
    assert reviews.highlight(reviews.report(db, "daily", END)) is None


def test_weekly_silent_when_shift_is_unconfirmed_or_estimated(db):
    for i in range(21):
        add(
            db,
            i,
            "music",
            enjoyment="high" if i < 14 else "low",
            creative_motivation=i < 7,
        )
    db.execute(
        """update diary set body=json_set(body,'$.estimated',json('["creative_motivation"]'))"""
    )
    weekly = reviews.report(db, "weekly", END)
    assert reviews.highlight(weekly) is None
    assert (
        "music.creative_motivation" not in weekly["windows"]["recent"]["observations"]
    )


def test_coverage_differences_are_visible_when_outcomes_selectively_reported(db):
    for i in range(21):
        add(db, i, "activity", social=i >= 7)
        if i < 12:
            add(db, i, "mood", mood="high")
    pairs = reviews.report(db, "monthly", END)["windows"]["all"]["associations"]
    comparison = pairs["activity.social × mood.mood"]
    assert comparison["paired_days"][0] == 12
    assert comparison["same_day"]["upper"] == {
        "days": 5,
        "high_or_true": 5,
        "missing_outcomes": 9,
    }
    assert comparison["same_day"]["lower"] == {"days": 7, "high_or_true": 7}
