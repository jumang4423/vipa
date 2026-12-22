import datetime as dt
import json
import sqlite3
import sys
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

import actions as a
import checkins
import events
import main
import store as s
import sync


@pytest.fixture(autouse=True)
def home(monkeypatch):
    (s.ROOT / "settings.json").write_text(
        s.dump(
            dict(
                url="https://example.invalid",
                phone="owner",
                route="dot",
                active=True,
                dot_daily=True,
            )
        )
    )
    s.init()
    routine()
    clock(monkeypatch, "07:00")


def clock(monkeypatch, at, date="2026-11-01"):
    now = dt.datetime.fromisoformat(date + "T" + at + ":00+09:00")
    monkeypatch.setattr(s, "now", lambda: now)


def routine(*quiet):
    (s.DATA / "schedule.json").write_text(s.dump(dict(items=[], quiet_hours=quiet)))


def call(name, **kwargs):
    result = events.rpc("tools/call", dict(name="vipa_" + name, arguments=kwargs))
    if result.get("isError"):
        raise ValueError(result["content"][0]["text"])
    return json.loads(result["content"][0]["text"])


def send(reason, text, day=None):
    key = f"vipa:{day or s.day()}:{reason}"
    call("criteria", request_id=key)
    return call("notify", request_id=key, reason=reason, text=text, evidence="test")


def log(kind, text, **fields):
    with s.db(True) as c:
        return a.apply(
            c, s.uid(), a.Action(add=[dict(kind=kind, text=text, fields=fields)])
        )[0]


def messages():
    with s.db() as c:
        return s.inbox(c, 0)["messages"]


def test_backup_before_upgrade_once_and_preserve_revisions(tmp_path):
    s.DATA = tmp_path / "legacy"
    s.DATA.mkdir()
    with s.db(True) as c:
        c.execute(
            "create table diary(id text primary key,day text,body text,rev integer,deleted integer)"
        )
        c.execute("insert into diary values('old','2026-01-01','{}',7,1)")
    s.init()
    s.init()
    (path,) = (s.ROOT / "backups").glob("*.sqlite")
    assert path.stat().st_mode & 0o077 == 0
    with closing(sqlite3.connect(path)) as backup, s.db() as c:
        assert not backup.execute(
            "select 1 from sqlite_master where name='review_cache'"
        ).fetchone()
        assert (
            tuple(c.execute("select * from diary").fetchone())
            == backup.execute("select * from diary").fetchone()
        )


def test_morning_sleep_skip_and_stale_suppression(monkeypatch):
    assert send("morning", "晴れ", "2026-10-31") == "silent"
    log("sleep", "7時間", duration_hours=7)
    assert send("morning", "晴れ\n昨夜は眠れましたか？") == "queued"
    assert messages()[0]["text"] == "晴れ"
    clock(monkeypatch, "07:31")
    assert messages()[0]["quiet"]
    response = TestClient(main.app).get(
        "/api/thread", headers={"Authorization": "Bearer owner"}
    )
    assert response.json()["messages"][0]["quiet"]


@pytest.mark.parametrize("legacy", [False, True])
def test_deferred_morning_rechecks_sleep_after_restart(monkeypatch, legacy):
    routine(["06:45", "08:30"])
    clock(monkeypatch, "07:05")
    assert send("morning", "小雨です。") == "deferred"
    assert not messages()
    if legacy:
        with s.db(True) as c:
            item = checkins.state(c, "morning_pending")
            item.pop("scheduled_at", None)
            item.pop("task_id", None)
            checkins.save(c, "morning_pending", item)
    s.init()
    assert send("morning", "小雨です。").startswith("duplicate")
    clock(monkeypatch, "08:29")
    log("sleep", "よく眠れた", quality="high")
    checkins.tick()
    assert not messages()
    clock(monkeypatch, "08:30")
    checkins.tick()
    checkins.tick()
    assert [m["text"] for m in messages()] == ["小雨です。"]


def test_stale_deferred_is_discarded(monkeypatch):
    routine(["07:00", "08:00"])
    assert send("morning", "晴れ") == "deferred"
    clock(monkeypatch, "09:01")
    checkins.tick()
    assert not messages()


def test_early_morning_waits_for_due_time_and_survives_restart(monkeypatch):
    routine(["21:00", "07:00"])
    clock(monkeypatch, "06:49")
    assert send("morning", "晴れ") == "silent"
    clock(monkeypatch, "06:50")
    assert send("morning", "晴れ", "2026-10-31") == "silent"
    assert send("morning", "晴れ") == "deferred"
    s.init()
    clock(monkeypatch, "06:59")
    checkins.tick()
    assert send("morning", "別の文").startswith("duplicate")
    assert not messages()
    log("sleep", "よく眠れた", quality="high")
    clock(monkeypatch, "07:00")
    checkins.tick()
    checkins.tick()
    assert [m["text"] for m in messages()] == ["晴れ"]
    with s.db() as c:
        assert not checkins.state(c, "early_checks")
        assert c.execute("select count(*) from notices").fetchone()[0] == 1


@pytest.mark.parametrize("end, count", [("08:59", 1), ("09:00", 0)])
def test_early_morning_quiet_delay_starts_at_due_time(monkeypatch, end, count):
    clock(monkeypatch, "06:58")
    assert send("morning", "晴れ") == "deferred"
    routine(["07:00", end])
    clock(monkeypatch, "07:01")
    checkins.tick()
    assert not messages()
    clock(monkeypatch, end)
    checkins.tick()
    assert len(messages()) == count


def test_early_check_cannot_reserve_tomorrows_slot(monkeypatch):
    clock(monkeypatch, "23:58")
    with s.db(True) as c:
        checkins.save(c, "check_ids", {"evening": "eve"})
    call(
        "sync_schedule",
        complete=True,
        observed_at=s.now().isoformat(),
        tasks=[{"id": "eve", "next_run_at": "2026-11-02T00:02:00+09:00"}],
    )
    assert send("evening", checkins.MOOD) == "silent"
    assert send("evening", checkins.MOOD, "2026-11-02") == "silent"
    clock(monkeypatch, "00:02", "2026-11-02")
    assert send("evening", checkins.MOOD) == "queued"


@pytest.mark.parametrize(
    "move_at, next_tick",
    [("06:59", "07:00"), ("07:10", "07:45"), ("07:10", None)],
)
def test_move_only_frees_an_unsent_reservation(monkeypatch, move_at, next_tick):
    def move(at):
        with s.db(True) as c:
            checkins.save(c, "check_ids", {"morning": "wake"})
            sync.save(
                sync.Snapshot(
                    complete=True,
                    observed_at=s.now(),
                    tasks=[{"id": "wake", "time": at}],
                )
            )

    clock(monkeypatch, "06:55")
    move("07:00")
    assert send("morning", "古い") == "deferred"
    if move_at == "07:10":
        routine(["07:00", "07:45"])
        clock(monkeypatch, "07:00")
        checkins.tick()
        with s.db() as c:
            assert checkins.state(c, "morning_pending")
    clock(monkeypatch, move_at)
    move("08:00")
    if next_tick:
        clock(monkeypatch, next_tick)
        checkins.tick()
    assert not messages()
    clock(monkeypatch, "08:00")
    assert send("morning", "新しい") == "queued"
    checkins.tick()
    move("08:30")
    clock(monkeypatch, "08:30")
    assert send("morning", "再送").startswith("duplicate")
    assert [m["text"] for m in messages()] == ["新しい\n" + checkins.MORNING]


def test_quiet_morning_moved_within_late_window(monkeypatch):
    routine(["07:00", "08:30"])
    with s.db(True) as c:
        checkins.save(c, "check_ids", {"morning": "wake"})
    clock(monkeypatch, "07:08")
    assert send("morning", "古い") == "deferred"
    assert send("morning", "再送").startswith("duplicate")
    clock(monkeypatch, "07:10")
    call(
        "sync_schedule",
        complete=True,
        observed_at=s.now().isoformat(),
        tasks=[{"id": "wake", "time": "07:05"}],
    )
    assert send("morning", "新しい") == "deferred"
    clock(monkeypatch, "08:30")
    checkins.tick()
    assert [m["text"] for m in messages()] == ["新しい\n" + checkins.MORNING]


def test_overlapping_early_checks_recheck_records_independently(monkeypatch):
    clock(monkeypatch, "17:55")
    with s.db(True) as c:
        checkins.save(c, "check_ids", {"meal_check": "meal"})
        sync.save(
            sync.Snapshot(
                complete=True,
                observed_at=s.now(),
                tasks=[{"id": "meal", "time": "17:57"}],
            )
        )
    assert send("meal_check", "朝食と昼食") == "deferred"
    assert send("nutrition", "夕食の提案") == "deferred"
    log("meal", "朝食なし", type="breakfast", skipped=True)
    clock(monkeypatch, "17:57")
    checkins.tick()
    assert [m["text"] for m in messages()] == ["昼食は何を食べましたか？"]
    log("meal", "夕食", type="dinner")
    clock(monkeypatch, "18:00")
    checkins.tick()
    assert len(messages()) == 1
    with s.db() as c:
        assert not checkins.state(c, "early_checks")


@pytest.mark.parametrize(
    "change", ["paused", "rescheduled", "relinked", "clear", "pending"]
)
def test_early_check_rechecks_task_and_conversation(monkeypatch, change):
    clock(monkeypatch, "13:57")
    with s.db(True) as c:
        checkins.save(c, "check_ids", {"meal_check": "meal"})
    assert send("meal_check", "昼食") == "deferred"
    clock(monkeypatch, "14:01")
    with s.db(True) as c:
        if change in ("paused", "rescheduled"):
            tasks = [] if change == "paused" else [{"id": "meal", "time": "13:59"}]
            sync.save(sync.Snapshot(complete=True, observed_at=s.now(), tasks=tasks))
        elif change == "relinked":
            checkins.save(c, "check_ids", {"meal_check": "replacement"})
        elif change == "clear":
            checkins.save(c, "epoch", s.epoch(c) + 1)
        elif change == "pending":
            s.post(c, "open", "user", "質問", "dot")
    checkins.tick()
    assert not [m for m in messages() if m["role"] == "assistant"]
    with s.db() as c:
        assert not checkins.state(c, "early_checks")


@pytest.mark.parametrize(
    "time, day, quiet",
    [
        ("14:01", "2026-11-01", [["14:00", "14:01"]]),
        ("14:01", "2026-11-01", [["14:01", "14:02"]]),
        ("14:30", "2026-11-01", []),
        ("14:00", "2026-11-02", []),
    ],
)
def test_early_meal_drops_when_quiet_or_late(monkeypatch, time, day, quiet):
    clock(monkeypatch, "13:57")
    assert send("meal_check", "昼食") == "deferred"
    routine(*quiet)
    clock(monkeypatch, time, day)
    checkins.tick()
    assert not messages()
    with s.db() as c:
        assert not checkins.state(c, "early_checks")


def test_meal_check_respects_skips_late_records_and_snacks(monkeypatch):
    clock(monkeypatch, "14:01")
    log("meal", "朝食なし", type="breakfast", skipped=True)
    log("meal", "みかん", type="snack")
    assert send("meal_check", "朝食と昼食") == "queued"
    assert messages()[0]["text"].startswith("昼食は")
    clock(monkeypatch, "14:04", "2026-11-02")
    log("meal", "朝", type="breakfast")
    log("meal", "遅めの昼", type="lunch")
    assert send("meal_check", "朝食と昼食") == "silent"
    assert call("day")["kcal"] is None and call("day")["kcal_missing"] == 2
    assert len(messages()) == 1


def test_evening_one_optional_no_nag_or_repeat(monkeypatch):
    clock(monkeypatch, "19:00")
    text = checkins.MOOD + "\n" + checkins.MUSIC
    assert send("evening", text) == "queued"
    assert messages()[0]["text"] == text
    s.init()
    assert send("evening", "別の質問").startswith("duplicate")
    clock(monkeypatch, "19:00", "2026-11-02")
    assert send("evening", text) == "queued"
    assert messages()[-1]["text"] == checkins.MOOD
    clock(monkeypatch, "19:00", "2026-11-03")
    log("music", "きれい", enjoyment="high")
    log("mood", "平静", mood="neutral")
    assert send("evening", text) == "silent"
    clock(monkeypatch, "19:00", "2026-11-04")
    log("mood", "普通", mood="neutral")
    assert send("evening", text) == "queued"
    assert messages()[-1]["text"] == checkins.MUSIC


def test_no_late_or_quiet_prompts_and_no_nutrition_after_dinner(monkeypatch):
    clock(monkeypatch, "14:30")
    assert send("meal_check", "朝食") == "silent"
    clock(monkeypatch, "18:00")
    log("meal", "夕食", type="dinner")
    assert send("nutrition", "食事") == "silent"
    clock(monkeypatch, "19:00")
    routine(["18:45", "20:15"])
    assert send("evening", checkins.MOOD) == "silent"
    assert not messages()


def test_partial_check_links_preserve_other_checks_and_review_state(monkeypatch):
    def run(*options):
        monkeypatch.setattr(sys, "argv", ["reviews", *options])
        checkins.setup()
        return call("schedule")

    original = run("--enable", "--link", "M", "L", "D", "E")
    updated = run("--link-check", "morning", "A", "--link-check", "meal_check", "B")
    assert updated["scheduling_policy"]["required_owner"] == "main_dot"
    assert updated["scheduling_policy"]["ownership_verified_by_server"] is False
    assert updated["task_ids"] == {
        "morning": "A",
        "meal_check": "B",
        "nutrition": "D",
        "evening": "E",
    }
    assert updated["local_reviews"] == original["local_reviews"]
    for extra in [
        ["morning", "D"],
        ["morning", "bad id"],
        ["other", "X"],
        ["morning", "X", "--link-check", "morning", "Y"],
        ["morning", "X", "--link", "a", "b", "c", "d"],
    ]:
        with pytest.raises(SystemExit):
            run("--disable", "--link-check", *extra)
        assert call("schedule") == updated


def test_synced_time_change_does_not_generate_a_second_timer(monkeypatch):
    monkeypatch.setattr(
        sys, "argv", ["reviews", "--link-check", "meal_check", "meal-task"]
    )
    checkins.setup()
    assert call("schedule")["task_ids"] == {"meal_check": "meal-task"}
    with s.db(True):
        sync.save(
            sync.Snapshot(
                complete=True,
                observed_at=s.now(),
                tasks=[dict(id="meal-task", time="13:00")],
            )
        )
    clock(monkeypatch, "13:05")
    checkins.tick()
    assert not messages()
    assert send("meal_check", "朝食") == "queued"


def test_live_chat_policy_no_reply_and_information_minimization():
    key = "chat:report-001"
    args = dict(
        request_id=key,
        raw="今朝は音がとてもよく聴こえた",
        add=[dict(kind="music", text="音が良い", fields={"enjoyment": "very_high"})],
    )
    with pytest.raises(ValueError):
        call("chat_record", **args)
    call("criteria", request_id=key)
    for forbidden in [dict(request_id="phone"), dict(reply="yes"), dict(remind=[])]:
        with pytest.raises(ValueError):
            call("chat_record", **(args | forbidden))
    first = call("chat_record", **args)
    assert first == call("chat_record", **args)
    assert not messages()
    assert "source" not in first[0]
    assert "source" not in call("history", days=1)[0]["entries"][0]
    assert (
        call("day", include_source=True)["entries"][0]["source"]["raw"] == args["raw"]
    )
    day = (
        TestClient(main.app)
        .get("/api/day", headers={"Authorization": "Bearer owner"})
        .json()
    )
    assert not {"source", "fields", "correction"}.intersection(day["entries"][0])
    assert call("review", period="daily")["signals"] == {"music.enjoyment": "very_high"}
    with pytest.raises(ValueError):
        call("review", period="weekly", end="2026-11-02")


def enable():
    for period in ("daily", "weekly", "monthly"):
        rev = call("schedule")["local_reviews"]["rev"]
        args = dict(
            request_id="schedule:change-" + period, rev=rev, period=period, enabled=True
        )
        with pytest.raises(ValueError):
            call("set_review", **args)
        call("criteria", request_id=args["request_id"])
        assert call("set_review", **args)["rev"] == rev + 1
        with pytest.raises(ValueError):
            call("set_review", **args)


def test_sunday_first_reviews_are_private_and_invalidated_by_edits(monkeypatch):
    enable()
    row = log("music", "とてもよい", enjoyment="high")
    clock(monkeypatch, "17:01")
    checkins.tick()
    with s.db() as c:
        assert {r[0] for r in c.execute("select period from review_cache")} == {
            "weekly",
            "monthly",
        }
    clock(monkeypatch, "21:00")
    checkins.tick()
    assert not messages()
    with s.db(True) as c:
        assert c.execute("select count(*) from review_cache").fetchone()[0] == 3
        a.apply(c, s.uid(), a.Action(delete=[dict(id=row["id"], rev=1)]))
        assert not c.execute("select 1 from review_cache").fetchone()
    assert call("review", period="weekly")["windows"]["recent"]["logged_days"] == 0
    assert not call("review", period="daily")["notes"]


@pytest.mark.parametrize("at,expected", [("17:02", 1), ("19:00", 0)])
def test_only_timely_strong_weekly_observations_once(monkeypatch, at, expected):
    enable()
    clock(monkeypatch, at)
    with s.db(True) as c:
        for ago in range(21):
            a.apply(
                c,
                s.uid(),
                a.Action(
                    add=[
                        dict(
                            kind="music",
                            text="音楽",
                            date=s.now().date() - dt.timedelta(days=ago),
                            fields=dict(creative_motivation=ago < 7),
                        )
                    ]
                ),
            )
    checkins.tick()
    s.init()
    checkins.tick()
    assert len(messages()) == expected
    if expected:
        assert "7日中7日" in messages()[0]["text"]


def test_offline_handset_midnight_replay(monkeypatch):
    clock(monkeypatch, "00:04")
    sent = s.now() - dt.timedelta(minutes=5)
    stamp = int(sent.timestamp() * 1000)
    key = f"{stamp}-41111111-1111-4111-b111-111111111111"
    received = int(s.now().timestamp() * 1000)
    assert s.reported_at(key, received) == sent
    for bad in (
        key[:13] + "-abc",
        key.replace(str(stamp), str(received + 1)),
        key.replace(str(stamp), str(stamp - 8 * 86400000)),
    ):
        assert s.reported_at(bad, received) == s.now()
    client = TestClient(main.app)
    data = dict(
        headers={"Authorization": "Bearer owner", "X-Request-Id": key},
        json={"text": "今日の音楽が心地いい"},
    )
    assert (
        client.post("/api/in", **data).json() == client.post("/api/in", **data).json()
    )
    captured = []
    monkeypatch.setattr(events, "send", lambda *args: captured.append(args[-1]))
    with s.db(True) as c:
        c.execute("insert into subscriptions values('sub','url','key',1e12)")
        row = c.execute("select * from messages where key=?", (key,)).fetchone()
    events.deliver(row)
    assert captured[0]["timestamp"] == sent.isoformat()
    call("criteria", request_id=key)
    call(
        "record",
        request_id=key,
        add=[dict(kind="music", text="心地いい", fields=dict(enjoyment="high"))],
        reply="📝",
    )
    assert len(messages()) == 2
    assert call("day")["entries"] == []
    assert call("day", date=str(sent.date()))["entries"][0]["ts"] == "23:59"


@pytest.mark.parametrize(
    "tasks",
    [
        [],
        [dict(id="meal", time="14:00", weekdays=[1])],
        [dict(id="meal", next_run_at="2026-11-02T14:00:00+09:00")],
    ],
)
def test_no_paused_or_off_day_prompt(monkeypatch, tasks):
    clock(monkeypatch, "14:00")
    with s.db(True) as c:
        checkins.save(c, "check_ids", {"meal_check": "meal"})
        sync.save(sync.Snapshot(complete=True, observed_at=s.now(), tasks=tasks))
    assert send("meal_check", "昼食") == "silent"
    assert not messages()


def test_no_nutrition_if_only_skipped_meal(monkeypatch):
    clock(monkeypatch, "18:00")
    log("meal", "抜いた", type="lunch", skipped=True)
    assert send("nutrition", "夕食") == "silent"


def test_mac_diagnostic_during_sleep_is_quiet_even_after_reconnect(monkeypatch):
    import ping

    routine(["21:00", "07:00"])
    clock(monkeypatch, "23:30")
    client = TestClient(main.app)

    def post(url, headers, json, timeout):
        result = client.post("/api/in", headers=headers, json=json)
        key = headers["X-Request-Id"]
        assert key.startswith("probe-")
        call("criteria", request_id=key)
        call("reply", request_id=key, text="VIPA pong")
        return result

    monkeypatch.setattr(ping.httpx, "post", post)
    (s.ROOT / "settings.json").write_text(
        s.dump(dict(url="https://example.invalid", phone="owner", route="dot"))
    )
    ping.main()
    clock(monkeypatch, "08:30", "2026-11-02")
    assert messages()[-1]["quiet"]


@pytest.mark.parametrize("key", ["chat:owner-001", "schedule:owner-001"])
def test_separate_policy_reads_cannot_authorize_notifications(key):
    call("criteria", request_id=key)
    with pytest.raises(ValueError):
        call(
            "notify",
            request_id=key,
            reason="commitment",
            text="notice",
            evidence="example",
        )
    assert not messages()


def test_review_tools_via_authenticated_mcp():
    client = TestClient(main.app)
    request = dict(
        jsonrpc="2.0",
        id=1,
        method="tools/call",
        params=dict(name="vipa_review", arguments={"period": "monthly"}),
    )
    assert client.post("/mcp", json=request).status_code == 401
    assert (
        client.post(
            "/mcp", json=request, headers={"Authorization": "Bearer owner"}
        ).status_code
        == 401
    )
    with s.db(True) as c:
        c.execute(
            "insert into oauth values(?,?,1e12)",
            ("access:" + s.digest("test-dot"), "{}"),
        )
    headers = {"Authorization": "Bearer test-dot"}
    res = client.post("/mcp", json=request, headers=headers).json()["result"]
    assert json.loads(res["content"][0]["text"])["windows"]["all"] is None
    request.update(method="tools/list", params={})
    tools = {
        t["name"]: t
        for t in client.post("/mcp", json=request, headers=headers).json()["result"][
            "tools"
        ]
    }
    for name in ("vipa_day", "vipa_review", "vipa_schedule"):
        assert tools[name]["annotations"]["readOnlyHint"]
    for name in ("vipa_chat_record", "vipa_set_review", "vipa_record"):
        assert tools[name]["annotations"]["destructiveHint"]
    assert (
        "fields"
        in tools["vipa_record"]["inputSchema"]["properties"]["add"]["items"][
            "properties"
        ]
    )
    assert "$ref" not in s.dump(tools)
