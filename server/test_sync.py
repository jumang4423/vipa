"""Calendar feeds, scheduled notifications and the phone wake plan."""

import datetime as dt
import json
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

import actions as a
import agent
import checkins
import events
import ical
import jobs
import main
import store as s
import uploads
from testing import apply, headers, meal, sync_get

pytestmark = pytest.mark.usefixtures("demo_home")


def test_daily_jobs_respect_active_backend_and_dot_ownership(monkeypatch):
    config = {"active": False, "dot_daily": True}
    monkeypatch.setattr(s, "conf", lambda: config)
    base = [(agent.work, 1), (uploads.expire, 3600), (jobs.alarms, 1)]
    assert jobs.scheduled_jobs() == base
    config["active"] = True
    assert jobs.scheduled_jobs() == base + [(checkins.tick, 60)]
    config.update(VIPA_ICS_URL="https://example.invalid/calendar", dot_daily=False)
    assert jobs.scheduled_jobs() == base + [
        (checkins.tick, 60),
        (ical.main, 60),
        (jobs.daily, 60),
    ]


def test_no_spam():
    apply("one", add=[meal, dict(meal, text="breakfast", ts="08:00")])
    with s.db(True) as c:
        for reason, text in [
            ("meal_check", "What did you have for lunch?"),
            ("deadline", "Followers"),
            ("deadline", "フォロワー数"),
        ]:
            assert (
                a.notify(
                    c,
                    a.Notify(request_id="a", evidence="test", reason=reason, text=text),
                )
                == "silent"
            )
        assert not s.inbox(c, 0)["messages"]


def test_calendar():
    e = dict(
        uid="meeting",
        start=s.now() + dt.timedelta(minutes=29),
        end=s.now() + dt.timedelta(hours=1),
        summary="test",
        all_day=False,
    )
    ical.write_cache([e])
    ical.maybe_notify([e])
    ical.maybe_notify([e])
    assert s.schedule(s.day())["items"][0]["until"] == "15:00"
    with s.db() as c:
        assert len(s.inbox(c, 0)["messages"]) == 1


def test_recurrence():
    start = s.now() - dt.timedelta(days=7)
    rows = ical.expand(
        [
            dict(
                start=start,
                end=start + dt.timedelta(hours=1),
                uid="x",
                rrule="FREQ=WEEKLY;COUNT=3",
            )
        ],
        s.now(),
        s.now() + dt.timedelta(hours=3),
    )
    assert len(rows) == 1 and rows[0]["start"] == s.now()


def test_delivery_probe_across_clear():
    with s.db(True) as c:

        def send(key, text="VIPA · Delivery test", reason="commitment"):
            return a.notify(
                c,
                a.Notify(
                    request_id=key, reason=reason, text=text, evidence="requested"
                ),
            )

        assert send("first") == "queued"
        c.execute("update state set v=v+1 where k='epoch'")
        assert send("first").startswith("duplicate")
        assert send("second") == "queued"
        assert send("second").startswith("duplicate")
        assert len(s.inbox(c, 0)["messages"]) == 1
        assert send("one", "Reply today") == "queued"
        assert send("two", "Reply today").startswith("duplicate")
        assert send("lunch", "What did you have for lunch?", "meal_check") == "queued"
        assert send("lunch2", "Lunch?", "meal_check").startswith("duplicate")


def test_calendar_accent_follows_feed_order(monkeypatch):
    monkeypatch.setattr(ical, "feeds", lambda: ["https://a.test", "https://b.test"])
    monkeypatch.setattr(ical, "feed_names", lambda urls: ["home", "office"])
    (s.DATA / "now.json").write_text(
        s.dump(
            {
                "events": [
                    dict(
                        name=name,
                        start=s.day() + "T14:00",
                        end=s.day() + "T15:00",
                        all_day=False,
                        summary="event",
                    )
                    for name in ("office", "home")
                ]
            }
        )
    )
    assert [i["accent"] for i in s.schedule(s.day())["items"]] == ["orange", "blue"]


def sync_call(tasks, **kw):
    args = dict(complete=True, observed_at=s.now().isoformat(), tasks=tasks)
    args.update(kw)
    return events.rpc("tools/call", dict(name="vipa_sync_schedule", arguments=args))


def test_sync_tool_schema_and_security(client):
    tool = next(
        t
        for t in events.rpc("tools/list", {})["tools"]
        if t["name"] == "vipa_sync_schedule"
    )
    assert not tool["annotations"]["readOnlyHint"]
    assert set(tool["inputSchema"]["required"]) == {"tasks", "observed_at", "complete"}
    assert "$ref" not in str(tool)
    assert (
        client.post(
            "/mcp",
            json={
                "id": 1,
                "method": "tools/call",
                "params": {"name": "vipa_sync_schedule", "arguments": {}},
            },
        ).status_code
        == 401
    )
    assert client.get("/api/wait?plan=").status_code == 401
    assert client.get("/api/thread?plan=").status_code == 401
    assert "plan" not in client.get("/api/out", headers=headers).json()


def test_snapshot_lifecycle(client, monkeypatch):
    import sync

    now = s.now()
    tasks = [dict(id="meal", time="14:05"), dict(id="mood", time="14:25")]
    for i, (snapshot, minutes) in enumerate(
        [
            (tasks, 8),
            ([dict(id="meal", time="14:06"), tasks[1]], 9),
            ([tasks[1]], 10),
            (tasks, 8),
            ([], 10),
        ]
    ):
        monkeypatch.setattr(s, "now", lambda: now + dt.timedelta(seconds=i))
        assert not sync_call(snapshot).get("isError")
        assert json.loads(sync_call(snapshot)["content"][0]["text"]) == "unchanged"
        data = sync_get(client)
        assert data["next_sync_at"] - data["server_ms"] == minutes * 60000 - (
            i * 1000 if minutes != 10 else 0
        )
        assert len(sync.load().tasks) == len(snapshot)
        assert "meal" not in str(data)
    assert (s.DATA / "dot_schedule.json").stat().st_mode & 0o777 == 0o600
    assert json.loads((s.DATA / "schedule.json").read_text()) == {"items": []}
    assert sync_call(tasks, observed_at=now.isoformat())["isError"]
    assert sync.load().tasks == []


@pytest.mark.parametrize(
    "bad",
    [
        dict(complete=False),
        dict(observed_at="2026-12-10T14:00:00"),
        dict(observed_at="2026-12-10T14:02:00+09:00"),
        dict(observed_at="2026-12-10T13:49:00+09:00"),
        dict(tasks=[dict(id="a", time="24:00")]),
        dict(tasks=[dict(id="a", time="14:10", weekdays=[0])]),
        dict(tasks=[dict(id="a", time="14:10", weekdays=[3, 3])]),
        dict(tasks=[dict(id="a", time="14:10", prompt="private")]),
        dict(tasks=[dict(id="a", time="14:10")] * 2),
        dict(tasks=[dict(id="a", next_run_at="2026-12-10T14:10:00")]),
        dict(tasks=[dict(id="a", time="14:00", next_run_at="2026-12-10T14:10:00Z")]),
        dict(tasks=[dict(id="a")]),
        dict(tasks=[dict(id="a", time="14:00")] * 65),
    ],
)
def test_bad_snapshot_is_never_applied(bad):
    assert not sync_call([dict(id="good", time="07:00")]).get("isError")
    file = s.DATA / "dot_schedule.json"
    original = file.read_bytes()
    assert sync_call(**(dict(tasks=[]) | bad))["isError"]
    assert file.read_bytes() == original


def test_competing_updates_and_atomic_failure(monkeypatch):
    import sync

    with ThreadPoolExecutor(8) as pool:
        list(
            pool.map(
                lambda i: sync_call(
                    [dict(id=str(i), time="14:05")],
                    observed_at=(s.now() - dt.timedelta(seconds=i)).isoformat(),
                ),
                range(20),
            )
        )
    assert sync.load().tasks[0].id == "0"

    def fail(*args):
        raise OSError("disk")

    monkeypatch.setattr(sync.os, "replace", fail)
    with pytest.raises(OSError):
        sync_call([], observed_at=(s.now() + dt.timedelta(seconds=1)).isoformat())
    assert sync.load().tasks[0].id == "0"


@pytest.mark.parametrize(
    "clock,tasks,delay",
    [
        ("23:58", [dict(id="t", time="00:02", weekdays=[5])], 7),
        ("00:00", [dict(id="t", time="23:59", weekdays=[3])], 2),
        ("23:58", [dict(id="t", time="00:02", weekdays=[4])], 10),
        ("14:00", [dict(id="t", next_run_at="2026-12-10T05:06:00Z")], 9),
        ("14:00", [dict(id="t", next_run_at="2026-12-10T05:07:00Z")], 10),
        ("14:00", [dict(id="t", next_run_at="2026-12-10T05:08:00Z")], 10),
        ("14:00", [dict(id="t", next_run_at="2026-12-09T05:08:00Z")], 10),
        ("14:00", [dict(id="t", time="14:00")], 3),
    ],
)
def test_sync_japan_time(client, monkeypatch, clock, tasks, delay):
    now = dt.datetime.combine(s.now().date(), dt.time.fromisoformat(clock), s.TZ)
    monkeypatch.setattr(s, "now", lambda: now)
    assert not sync_call(tasks).get("isError")
    data = sync_get(client)
    assert data["next_sync_at"] - data["server_ms"] == delay * 60000


def test_delivery_without_valid_snapshot(client, monkeypatch):
    now = s.now().replace(hour=23, minute=50)
    monkeypatch.setattr(s, "now", lambda: now)
    file = s.DATA / "dot_schedule.json"
    for bad in (
        "{",
        "null",
        "[]",
        s.dump(
            dict(
                complete=True,
                observed_at=(now - dt.timedelta(days=8)).isoformat(),
                tasks=[dict(id="t", time="23:51")],
            )
        ),
    ):
        file.write_text(bad)
        data = sync_get(client)
        assert data["next_sync_at"] - data["server_ms"] == 600000
    with s.db(True) as c:
        for reason in ("morning", "meal_check", "evening", "commitment"):
            notice = a.Notify(
                request_id=reason, reason=reason, text=reason, evidence="test"
            )
            assert a.notify(c, notice) == "queued"
            assert a.notify(c, notice).startswith("duplicate")
    assert len(sync_get(client)["messages"]) == 4


def test_compact_plan_change_move_cancel_and_alarms(client):
    event = dict(
        uid="a",
        summary="Briefing",
        start=s.now() + dt.timedelta(minutes=50),
        all_day=False,
    )
    tomorrow = dict(event, uid="b", start=event["start"] + dt.timedelta(days=1))
    ical.write_cache([event, tomorrow, dict(event, uid="c", all_day=True)])
    first = client.get("/api/thread?plan=", headers=headers).json()
    assert len(first["plan"]["alerts"]) == 2
    assert first["plan"]["alerts"][0]["at"] == first["server_ms"] + 1200000
    assert list(first["plan"]["days"]) == [s.day(), "2026-12-11"]
    delta = sync_get(client, first["revision"])
    assert "plan" not in delta and len(s.dump(delta)) < 200
    ical.write_cache(
        [
            dict(event, start=event["start"] + dt.timedelta(minutes=20)),
            dict(tomorrow, status="CANCELLED"),
        ]
    )
    moved = sync_get(client, first["revision"])
    assert len(moved["plan"]["alerts"]) == 1
    assert moved["plan"]["alerts"][0]["id"] != first["plan"]["alerts"][0]["id"]
    ical.write_cache([])
    assert not sync_get(client, moved["revision"])["plan"]["alerts"]
    with s.db(True) as c:
        c.execute("insert into alarms values ('one',?,'test',0)", (time.time() + 60,))
    reminder = sync_get(client)["plan"]["alerts"][0]
    (s.DATA / "now.json").write_text("{")
    assert sync_get(client)["reminders"] == [reminder]
    with s.db(True) as c:
        c.execute("update alarms set at=1")
    main.alarms()
    msg = sync_get(client)["messages"][0]
    assert msg["alert_id"] == reminder["id"] and "key" not in msg


def test_calendar_alert_identity(client):
    event = dict(
        uid="meeting",
        summary="Briefing",
        start=s.now() + dt.timedelta(minutes=29),
        all_day=False,
    )
    ical.write_cache([event])
    ical.maybe_notify([event])
    data = sync_get(client)
    assert data["plan"]["alerts"][0]["id"] == data["messages"][0]["alert_id"]


def test_changed_delivery_corrects_next_day_then_expires(client, monkeypatch):
    day = s.now()
    assert not sync_call([dict(id="a", time="16:00")]).get("isError")
    with s.db(True) as c:
        key = "daily:" + s.day() + ":morning"
        s.post(c, key, "assistant", "check")
        c.execute(
            "update messages set ts=? where key=?",
            (int(day.timestamp() + 300) * 1000, key),
        )
    monkeypatch.setattr(s, "now", lambda: day + dt.timedelta(days=1))
    data = sync_get(client)
    assert data["next_sync_at"] - data["server_ms"] == 480000
    assert not sync_call([]).get("isError")
    data = sync_get(client)
    assert data["next_sync_at"] - data["server_ms"] == 600000


def test_closed_phone_does_not_buzz_for_cancelled_event(client):
    event = dict(
        uid="meeting",
        summary="Briefing",
        start=s.now() + dt.timedelta(minutes=29),
        all_day=False,
    )
    ical.write_cache([event])
    ical.maybe_notify([event])
    ical.write_cache([dict(event, status="CANCELLED")])
    data = sync_get(client)
    assert not data["plan"]["alerts"]
    assert data["messages"][0]["quiet"]
    assert "key" not in data["messages"][0]


def test_early_morning_and_old_duplicate(monkeypatch):
    now = s.now().replace(hour=2)
    monkeypatch.setattr(s, "now", lambda: now)
    with s.db(True) as c:
        s.post(c, "daily:" + s.day() + ":7", "assistant", "legacy")

        def send(reason):
            return a.notify(
                c,
                a.Notify(
                    request_id=reason, reason=reason, text="test", evidence="test"
                ),
            )

        assert send("morning").startswith("duplicate")
        assert send("evening") == "queued"
        assert send("deadline") == "queued"


def test_first_sync_just_before_target(client):
    assert not sync_call(
        [dict(id="x", next_run_at=(s.now() - dt.timedelta(seconds=170)).isoformat())]
    ).get("isError")
    d = sync_get(client)
    assert d["next_sync_at"] - d["server_ms"] == 60000


def test_notify_replay_and_competition():
    with s.db(True) as c:

        def send(key, body):
            return a.notify(
                c,
                a.Notify(
                    request_id=key, reason="commitment", text=body, evidence="test"
                ),
            )

        assert send("one", "Call back by noon") == "queued"
        assert send("one", "Call back at 12").startswith("duplicate")
        assert send("two", "CALL  BACK by noon").startswith("duplicate")
        assert send("three", "ＦＯＬＬＯＷＥＲＳ 300") == "silent"
        assert len(s.inbox(c, 0)["messages"]) == 1


def test_timezone_and_dst():
    raw = """BEGIN:VEVENT
UID:weekly
DTSTART;TZID=America/New_York:20260301T090000
DTEND;TZID=America/New_York:20260301T100000
RRULE:FREQ=WEEKLY;COUNT=2
END:VEVENT"""
    start = dt.datetime(2026, 3, 1, tzinfo=s.TZ)
    meetings = ical.expand(ical.parse_events(raw), start, start + dt.timedelta(days=10))
    assert [m["start"].hour for m in meetings] == [23, 22]
    assert all(m["start"].tzinfo == s.TZ for m in meetings)


def test_cancelled_exception_without_start():
    raw = """BEGIN:VEVENT
UID:weekly
DTSTART:20261210T150000
RRULE:FREQ=DAILY;COUNT=2
END:VEVENT
BEGIN:VEVENT
UID:weekly
RECURRENCE-ID:20261211T150000
STATUS:CANCELLED
END:VEVENT"""
    events = ical.parse_events(raw)
    assert len(ical.expand(events, s.now(), s.now() + dt.timedelta(days=2))) == 1
    events[1]["feed"] = 1
    assert len(ical.expand(events, s.now(), s.now() + dt.timedelta(days=2))) == 2


def test_bad_feed_keeps_last_good_snapshot(tmp_path, monkeypatch):
    import io

    class Response(io.BytesIO):
        headers = {}

    stamp, cache = tmp_path / "stamp", tmp_path / "feed"
    url = "https://calendar.example/test"
    valid = b"BEGIN:VCALENDAR\nEND:VCALENDAR"
    responses = iter([valid, b"Maintenance"])
    monkeypatch.setattr(
        ical.urllib.request, "urlopen", lambda *args, **kw: Response(next(responses))
    )
    ical.fetch_ics(url, stamp, cache, "test")
    assert stamp.read_text() == s.digest(url)
    with pytest.raises(ValueError):
        ical.fetch_ics(url, stamp, cache, "test")
    assert cache.read_bytes() == valid
    assert cache.stat().st_mode & 0o777 == 0o600


def test_bad_routine_preserves_calendar(client):
    (s.DATA / "schedule.json").write_text("{")
    ical.write_cache(
        [
            dict(
                uid="work",
                start=s.now() + dt.timedelta(hours=2),
                summary="Work",
                all_day=False,
            )
        ]
    )
    plan = sync_get(client)["plan"]
    assert plan["days"][s.day()]["routine_status"] == "unavailable"
    assert len(plan["alerts"]) == 1
    (s.DATA / "now.json").write_text("{")
    assert s.schedule(s.day())["calendar_status"] == "unavailable"


def test_private_quiet_hours(monkeypatch):
    import sync

    routine = dict(items=[], quiet_hours=[["21:00", "07:00"], ["07:15", "08:30"]])
    (s.DATA / "schedule.json").write_text(json.dumps(routine))
    base = s.now()
    for h, m, expected in [
        (6, 59, True),
        (7, 0, False),
        (7, 14, False),
        (7, 15, True),
        (8, 29, True),
        (8, 30, False),
        (20, 59, False),
        (21, 0, True),
        (0, 0, True),
    ]:
        assert s.quiet(base.replace(hour=h, minute=m), routine) is expected
    now = base.replace(hour=7, minute=20)
    monkeypatch.setattr(s, "now", lambda: now)
    event = dict(
        start=now.replace(hour=8, minute=0).isoformat(),
        end=now.replace(hour=9).isoformat(),
        summary="meeting",
        all_day=False,
    )
    monkeypatch.setattr(s, "calendar_events", lambda: [event])
    with s.db(True) as c:
        c.execute(
            "insert into alarms values ('a',?,'alarm',0)", (now.timestamp() + 600,)
        )
        plan = sync.bundle(c, None)["plan"]
        assert [x["text"] for x in plan["alerts"]] == ["alarm"]
        assert plan["days"][s.day()]["items"][0]["title"] == "meeting"
        for reason, urgent in [
            ("nutrition", True),
            ("commitment", False),
            ("deadline", True),
        ]:
            notice = a.Notify(
                reason=reason,
                urgent=urgent,
                text=reason,
                request_id=reason,
                evidence="confirmed",
            )
            assert a.notify(c, notice) == "queued"
            assert a.notify(c, notice).startswith("duplicate")
        s.post(c, "reply:owner", "assistant", "reply")
        assert [m.get("quiet", False) for m in s.inbox(c, 0)["messages"]] == [
            True,
            True,
            False,
            False,
        ]


def test_switch_keeps_finished_events_on_their_own_day(client):
    morning = s.now().replace(hour=6)
    ical.write_cache(
        [
            dict(
                uid=str(i),
                summary=f"event {i}",
                start=morning + dt.timedelta(days=i),
                end=morning + dt.timedelta(days=i, hours=1),
                all_day=False,
            )
            for i in [0, 1]
        ]
    )
    page = client.get("/api/schedule", headers=headers).json()
    assert [row["title"] for row in page["items"]] == ["event 0"]
    plan = client.get("/api/thread?plan=", headers=headers).json()["plan"]
    assert plan["days"][s.day()] == page
    assert len(plan["alerts"]) == 1
