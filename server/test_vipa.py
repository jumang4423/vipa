import base64
import datetime as dt
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import actions as a
import agent
import auth
import events
import ical
import main
import pytest
import store as s
from fastapi.testclient import TestClient


@pytest.fixture(autouse=True)
def setup(tmp_path, monkeypatch):
    monkeypatch.setattr(s, "ROOT", tmp_path)
    monkeypatch.setattr(s, "DATA", tmp_path / "data")
    s.init()
    (tmp_path / "settings.json").write_text(
        s.dump(dict(url="https://demo.example", route="dot", phone="owner"))
    )
    (s.DATA / "schedule.json").write_text('{"items":[]}')
    monkeypatch.setattr(ical, "LEDGER", str(tmp_path / "ledger"))
    monkeypatch.setattr(ical, "CACHE", str(s.DATA / "now.json"))
    monkeypatch.setattr(s, "now", lambda: dt.datetime(2026, 12, 10, 14, 0, tzinfo=s.TZ))


@pytest.fixture
def client():
    return TestClient(main.app)


headers = {"authorization": "Bearer owner", "x-request-id": "abcdef1234567890"}


def apply(k, **kwargs):
    with s.db(True) as c:
        return a.apply(c, k, a.Action(**kwargs))


def read():
    with s.db() as c:
        return s.diary(c, s.day())


meal = dict(kind="meal", text="vegetables", kcal=330, p=6, ts="12:30")


def test_edit():
    row = apply("one", add=[meal])[0]
    apply("two", update=[dict(id=row["id"], rev=1, kcal=430)])
    d = read()
    assert len(d["entries"]) == 1 and d["kcal"] == 430
    assert d["entries"][0]["ts"] == "12:30" and d["entries"][0]["p"] == 6
    with pytest.raises(ValueError):
        apply("three", delete=[dict(id=row["id"], rev=1)])
    apply("four", delete=[dict(id=row["id"], rev=2)])
    assert read()["entries"] == []


@pytest.mark.parametrize(
    "bad",
    [
        dict(kind="meal", kcal=640, items="rice"),
        dict(kind="meal", kcal=640),
        dict(kind="meal", text=""),
        dict(kind="weight"),
        dict(kind="meal", text="rice", ts="25:20"),
        dict(kind="weight", kg=-1),
        dict(kind="meal", text="tea", action="update"),
    ],
)
def test_malformed(bad):
    with pytest.raises(ValueError):
        apply("one", add=[bad])
    assert read()["entries"] == []


def test_retries():
    with ThreadPoolExecutor(10) as pool:
        results = list(pool.map(lambda _: apply("same", add=[meal]), range(20)))
    assert all(x == results[0] for x in results) and len(read()["entries"]) == 1
    with pytest.raises(ValueError):
        apply("same", add=[dict(meal, kcal=430)])
    with pytest.raises(ValueError):
        apply("different", add=[dict(meal, kcal=430)])


def test_rollback():
    with pytest.raises(ValueError):
        apply("one", add=[meal], update=[dict(id="no", rev=1, kcal=2)])
    assert read()["entries"] == []


@pytest.mark.parametrize(
    "url", ["/api/day", "/api/out", "/api/wait", "/api/health", "/api/schedule"]
)
def test_token(client, url):
    assert client.get(url).status_code == 401
    assert client.get(url, headers=headers).status_code == 200


def test_flow(client, monkeypatch):
    assert client.post("/api/in", json={"text": "abc"}).status_code == 401
    for _ in range(2):
        assert (
            client.post("/api/in", headers=headers, json={"text": "abc"}).json()["seq"]
            == 1
        )
    assert (
        client.post("/api/in", headers=headers, json={"text": "other"}).status_code
        == 409
    )
    monkeypatch.setattr(events, "deliver", lambda m: None)
    agent.work()
    events.rpc(
        "tools/call",
        dict(name="vipa_criteria", arguments={"request_id": headers["x-request-id"]}),
    )
    arg = dict(request_id=headers["x-request-id"], text="pong")
    assert not events.rpc("tools/call", dict(name="vipa_reply", arguments=arg)).get(
        "isError"
    )
    assert events.rpc("tools/call", dict(name="vipa_reply", arguments=arg))["isError"]
    assert (
        client.get("/api/wait?since=1", headers=headers).json()["messages"][0]["text"]
        == "pong"
    )
    client.post("/api/reset", headers=headers, json={})
    assert client.get("/api/out", headers=headers).json()["messages"] == []
    assert (
        client.post(
            "/api/in",
            headers=headers | {"x-request-id": "1234567890abcdef"},
            json={"text": "new"},
        ).json()["seq"]
        == 3
    )


def test_alarm():
    apply(
        "due",
        remind=[dict(at=dt.datetime.now(s.TZ) + dt.timedelta(hours=1), text="test")],
    )
    main.alarms()
    with s.db(True) as c:
        assert not s.inbox(c, 0)["messages"]
        c.execute("update alarms set at=1")
    main.alarms()
    main.alarms()
    with s.db() as c:
        assert len(s.inbox(c, 0)["messages"]) == 1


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


def test_oauth(client):
    assert client.post("/mcp", json={}).status_code == 401
    u = "https://chatgpt.com/connector_platform_oauth_redirect"
    assert (
        client.post(
            "/register", json={"redirect_uris": ["https://evil.test"]}
        ).status_code
        == 400
    )
    cid = client.post("/register", json={"redirect_uris": [u]}).json()["client_id"]
    v = "abc" * 22
    ch = (
        base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest())
        .decode()
        .rstrip("=")
    )
    p = dict(
        response_type="code",
        client_id=cid,
        redirect_uri=u,
        state="foo",
        code_challenge=ch,
        code_challenge_method="S256",
    )
    page = client.get("/authorize", params=p)
    ref = page.text.split('name=ref value="')[1].split('"')[0]
    assert client.post("/finish", data={"ref": ref}).status_code == 400
    auth.approve(s.digest(ref)[:12])
    response = client.post("/finish", data={"ref": ref}, follow_redirects=False)
    code = parse_qs(urlsplit(response.headers["location"]).query)["code"][0]
    f = dict(
        grant_type="authorization_code",
        client_id=cid,
        code=code,
        redirect_uri=u,
        code_verifier=v,
    )
    assert (
        client.post("/token", data=f | dict(code_verifier="other")).status_code == 400
    )
    pair = client.post("/token", data=f).json()
    assert client.post("/token", data=f).status_code == 400
    call = client.post(
        "/mcp",
        headers=dict(Authorization="Bearer " + pair["access_token"]),
        json=dict(jsonrpc="2.0", id=1, method="tools/list"),
    )
    assert "vipa_sync_schedule" in [t["name"] for t in call.json()["result"]["tools"]]
    sync_result = client.post(
        "/mcp",
        headers=dict(Authorization="Bearer " + pair["access_token"]),
        json=dict(
            jsonrpc="2.0",
            id=2,
            method="tools/call",
            params=dict(
                name="vipa_sync_schedule",
                arguments=dict(
                    complete=True,
                    observed_at=s.now().isoformat(),
                    tasks=[dict(id="daily", time="14:05")],
                ),
            ),
        ),
    )
    assert not sync_result.json()["result"].get("isError")
    first = sync_get(client)
    assert first["next_sync_at"] - first["server_ms"] == 480000
    f = dict(
        grant_type="refresh_token", client_id=cid, refresh_token=pair["refresh_token"]
    )
    assert client.post("/token", data=f).status_code == 200
    assert client.post("/token", data=f).status_code == 400


def test_webhook(monkeypatch):
    p = dict(
        name=events.NAME,
        delivery=dict(
            mode="webhook", url="https://callback.openai.com/events", secret="whsec_abc"
        ),
    )
    monkeypatch.setattr(events, "send", lambda *args: b'{"challenge":"wrong"}')
    with pytest.raises(ValueError):
        events.subscribe(p)
    monkeypatch.setattr(events, "send", lambda *args: s.dump(args[-1]).encode())
    sub = events.subscribe(p)
    assert events.subscribe(p)["id"] == sub["id"]
    events.rpc("events/unsubscribe", sub)
    with s.db() as c:
        assert not c.execute("select * from subscriptions").fetchall()


@pytest.mark.parametrize(
    "url",
    [
        "http://x.openai.com",
        "https://127.0.0.1",
        "https://x.openai.com@bad.test",
        "https://bad.test",
    ],
)
def test_reject_callback(url):
    with pytest.raises(ValueError):
        events.send(url, "", "", "", {})


def test_realistic_tool_sequence():
    def call(name, **args):
        res = events.rpc("tools/call", dict(name=name, arguments=args))
        assert not res.get("isError"), res
        return json.loads(res["content"][0]["text"])

    def begin(key):
        with s.db(True) as c:
            s.post(c, key, "user", "record", "waiting")

        call("vipa_criteria", request_id=key)

    begin("first")
    saved = call(
        "vipa_record",
        request_id="first",
        add=[dict(kind="meal", text="1 dried sweet potato", kcal=180)],
    )[0]
    call("vipa_reply", request_id="first", text="Recorded")
    begin("second")
    call(
        "vipa_record",
        request_id="second",
        update=[dict(id=saved["id"], rev=1, text="2 dried sweet potatoes", kcal=360)],
    )
    d = call("vipa_day")
    assert len(d["entries"]) == 1 and d["kcal"] == 360
    assert call("vipa_history", days=1) == [d]
    begin("undo")
    call("vipa_record", request_id="undo", delete=[dict(id=saved["id"], rev=2)])
    assert not call("vipa_day")["entries"]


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


def test_ambiguous_delivery_is_not_rerun(monkeypatch):
    with s.db(True) as c:
        s.post(c, "lost", "user", "hi", "waiting")
    monkeypatch.setattr(events, "deliver", lambda m: pytest.fail("duplicate"))
    agent.work()
    with s.db() as c:
        assert (
            c.execute('select stage from messages where key="lost"').fetchone()[0]
            == "closed"
        )


def test_multiple_missed_outputs():
    with s.db(True) as c:
        for i in range(130):
            s.post(c, str(i), "assistant", "Notification")
    s.init()
    with s.db() as c:
        first = s.inbox(c, 0)
        second = s.inbox(c, first["last"])
        assert [x["seq"] for x in first["messages"] + second["messages"]] == list(
            range(1, 131)
        )


def test_day_edit_no_data_loss():
    x = apply("first", add=[dict(meal, p=2.5, f=1.1, c=2.8)])[0]
    apply("next", update=[dict(id=x["id"], rev=1, text="Different portion")])
    assert {k: read()["entries"][0][k] for k in ("p", "f", "c", "ts")} == dict(
        p=2.5, f=1.1, c=2.8, ts="12:30"
    )


def test_signed_event_context(monkeypatch):
    seen = []
    monkeypatch.setattr(events, "send", lambda *args: seen.append(args))
    with s.db(True) as c:
        c.execute(
            "insert into subscriptions values('one','url','key',?)",
            (time.time() + 100,),
        )
        s.post(c, "previous", "assistant", "hello")
        s.post(c, "next", "user", "world", "dot")
        m = c.execute("select * from messages where key=?", ("next",)).fetchone()
    events.deliver(m)
    events.deliver(m)
    assert seen[0] == seen[1]
    assert json.loads(seen[0][-1]["data"]["recent"])[0]["text"] == "hello"


def test_legacy_migration(tmp_path):
    import sqlite3

    import migrate

    old = tmp_path / "legacy"
    for d in ["vipa/days", "plugins/vipa", "cron"]:
        (old / d).mkdir(parents=True)
    (old / "plugins/vipa/schedule.json").write_text('{"items":[]}')
    (old / "vipa/days/2026-12-10.json").write_text(s.dump(dict(entries=[meal, meal])))
    with sqlite3.connect(old / "state.db") as c:
        c.executescript("""
        create table sessions(id,started_at,ended_at,source);
        create table messages(id,session_id,timestamp,role,content);
        insert into sessions values('kyf',0,1,'vipa'),('other',0,1,'cli');
        insert into messages values(1,'kyf',0,'user','test'),(2,'other',0,'user','unrelated');
        """)
    migrate.migrate(old)
    migrate.migrate(old)
    with s.db() as c:
        assert c.execute("select count(*) from archive").fetchone()[0] == 1
        assert len(s.diary(c, "2026-12-10")["entries"]) == 2


def test_resumable_voice(client, monkeypatch):
    import uploads

    monkeypatch.setattr(
        s, "conf", lambda: dict(phone="owner", route="dot", GROQ_API_KEY="fake")
    )
    block = uploads.CHUNK
    audio = b"a" * block + b"b" * block + b"tail"
    calls = []

    async def recognize(req, data):
        assert data == audio
        calls.append(1)
        if len(calls) == 1:
            raise main.HTTPException(502)
        return main.submit(req, "voice")

    monkeypatch.setattr(main, "transcribe", recognize)

    def send(start, data=None):
        return client.post(
            "/api/voice",
            headers={
                **headers,
                "x-upload-offset": str(start),
                "x-upload-size": str(len(audio)),
            },
            content=audio[start : start + block] if data is None else data,
        )

    assert send(block).json() == {"offset": 0}
    assert send(0, b"tiny").status_code == 400
    assert send(0).headers["x-upload-offset"] == str(block)
    assert send(0, b"z" * block).status_code == 409
    assert send(block).json() == {"offset": block * 2}
    assert send(0).json() == {"offset": block * 2}
    assert send(block * 2).status_code == 502
    assert send(0).status_code == 202
    assert send(0).status_code == 202
    assert len(calls) == 2
    assert not uploads.path(headers["x-request-id"]).exists()
    with s.db() as c:
        assert len(s.inbox(c, 0)["messages"]) == 1


def test_expire_upload():
    import uploads, os

    uploads.append("old", 0, 70000, b"0" * uploads.CHUNK)
    os.utime(uploads.path("old"), (1, 1))
    uploads.expire()
    assert not uploads.path("old").exists()


def test_wait_on_commit(client):
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(client.get, "/api/wait?timeout=4", headers=headers)
        for _ in range(100):
            if s.listeners:
                break
            time.sleep(0.01)
        assert s.listeners
        with pytest.raises(ValueError):
            with s.db(True) as c:
                s.post(c, "bad", "assistant", "rollback")
                raise ValueError()
        assert not first.done()
        with s.db(True) as c:
            s.post(c, "good", "assistant", "あ" * 1200)
        r = first.result(timeout=1)
        assert r.headers["content-encoding"] == "gzip"
        assert int(r.headers["content-length"]) < 512
        assert r.json()["messages"][0]["text"] == "あ" * 1200
        assert not s.listeners


def test_thread_paging_and_clear(client):
    with s.db(True) as c:
        for i in range(33):
            s.post(c, str(i), "assistant", str(i))
    assert client.get("/api/thread").status_code == 401
    url = "/api/thread"
    ids = []
    for size in [16, 16, 1]:
        page = client.get(url, headers=headers).json()
        assert len(page["messages"]) == size
        assert page["more"] == (size == 16)
        ids = [m["seq"] for m in page["messages"]] + ids
        url = f"/api/thread?before={ids[0]}"
    assert ids == list(range(1, 34))
    client.post("/api/reset", headers=headers, json={})
    assert not client.get("/api/thread", headers=headers).json()["messages"]


def test_followup_in_flight():
    with s.db(True) as c:
        s.post(c, "one", "user", "first")
        s.post(c, "two", "user", "second")
        s.post(c, "three", "user", "later")
        s.post(c, "reply:one", "assistant", "first reply")
        s.post(c, "notice", "assistant", "unrelated")
        m = c.execute("select * from messages where key='two'").fetchone()
        assert [r["text"] for r in s.recent(c, m, 6, 500)] == ["first", "first reply"]


def test_task_snapshot(monkeypatch):
    import tasks

    monkeypatch.setattr(tasks, "_cache", None)
    request = dict(name="vipa_routine", arguments={})

    def routine():
        return json.loads(events.rpc("tools/call", request)["content"][0]["text"])

    assert "google_tasks" not in routine()
    cfg = s.conf()
    cfg["tasks_account"] = "owner@example.com"
    monkeypatch.setattr(s, "conf", lambda: cfg)
    calls = []

    def read(owner):
        calls.append(owner)
        return {"open": [{"title": "One", "due": "Tomorrow"}]}

    monkeypatch.setattr(tasks, "read", read)
    assert routine()["google_tasks"]["open"][0]["title"] == "One"
    routine()
    assert calls == [cfg["tasks_account"]]
    monkeypatch.setattr(s, "day", lambda: "2026-12-11")
    routine()
    assert len(calls) == 2
    cfg["tasks_account"] = "other@example.com"

    def unavailable(owner):
        raise ValueError()

    monkeypatch.setattr(tasks, "read", unavailable)
    assert routine()["google_tasks"] == {"status": "unavailable"}


def test_pending_multiple(client):
    def pending():
        return client.get("/api/thread", headers=headers).json()["pending"]

    assert pending() is None
    with s.db(True) as c:
        s.post(c, "one", "user", "first", "waiting")
        s.post(c, "two", "user", "second", "dot")
        s.post(c, "notice", "assistant", "unrelated")
    assert pending()
    with s.db(True) as c:
        a.reply(c, a.Reply(request_id="one", text="yes"))
    assert pending()
    with s.db(True) as c:
        a.reply(c, a.Reply(request_id="two", text="ok"))
    assert pending() is None


def test_policy_per_request_and_version(monkeypatch):
    import policy

    def call(name, key, **args):
        return events.rpc(
            "tools/call",
            dict(name="vipa_" + name, arguments=dict(request_id=key, **args)),
        )

    with s.db(True) as c:
        for key in ("a", "b"):
            s.post(c, key, "user", "test", "waiting")
    assert call("reply", "a", text="foo")["isError"]
    assert call("record", "a", add=[meal])["isError"]
    doc = json.loads(call("criteria", "a")["content"][0]["text"])
    for name in ("criteria", "philosophy"):
        assert doc[name] == (s.HERE / (name + ".md")).read_text().strip()
    assert call("reply", "b", text="foo")["isError"]
    notice = dict(
        text="What did you have for lunch?", reason="meal_check", evidence="no meal"
    )
    assert call("notify", "a", **notice)["isError"]
    assert call("notify", "daily", **notice)["isError"]
    call("criteria", "daily")
    assert not call("notify", "daily", **notice).get("isError")
    with s.db(True) as c:
        c.execute("update policy_reads set expires=0")
    assert call("reply", "a", text="foo")["isError"]
    call("criteria", "a")
    monkeypatch.setattr(policy, "read", lambda: dict(doc, revision="changed"))
    assert call("reply", "a", text="foo")["isError"]
    assert not read()["entries"]


@pytest.mark.parametrize("language", [None, "auto", "ja", "en"])
def test_voice_language(monkeypatch, language):
    monkeypatch.setattr(s, "conf", lambda: {"language": language} if language else {})
    assert main.speech_options().get("language") == (
        None if language in (None, "auto") else language
    )
    assert ("prompt" in main.speech_options()) == (language in (None, "auto"))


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


def test_clean_install_and_resume(tmp_path, monkeypatch):
    import setup_vipa
    import socket

    root = tmp_path / "new"
    monkeypatch.setattr(s, "ROOT", root)
    monkeypatch.setattr(s, "DATA", root / "data")
    monkeypatch.setattr(socket.socket, "bind", lambda *args: None)
    setup_vipa.setup("https://owner.example/")
    original = s.conf()
    assert original["route"] == "dot" and len(original["phone"]) >= 48
    assert (root / "settings.json").stat().st_mode & 0o077 == 0
    assert s.schedule(s.day())["items"] == []
    (s.DATA / "schedule.json").write_text(
        '{"items":[{"at":"09:00","title":"My own event"}]}'
    )
    setup_vipa.setup()
    with pytest.raises(ValueError):
        setup_vipa.setup("https://other.example")
    with pytest.raises(ValueError):
        setup_vipa.setup(route="codex")
    assert s.conf() == original
    assert len(s.schedule(s.day())["items"]) == 1


@pytest.mark.parametrize(
    "url",
    [
        "http://owner.example",
        "https://user@host.test",
        "https://owner.example/mcp",
        "https://owner.example?token=1",
        "https://owner.example:8080",
    ],
)
def test_setup_rejects_bad_origin(url):
    import setup_vipa

    with pytest.raises(ValueError):
        setup_vipa.origin(url)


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


def sync_get(client, revision="", since=0):
    result = client.get(
        "/api/wait", params=dict(plan=revision, since=since), headers=headers
    )
    assert result.status_code == 200
    return result.json()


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
            ([dict(id="meal", time="14:15"), tasks[1]], 18),
            ([tasks[1]], 28),
            (tasks, 8),
            ([], 30),
        ]
    ):
        monkeypatch.setattr(s, "now", lambda: now + dt.timedelta(seconds=i))
        assert not sync_call(snapshot).get("isError")
        assert json.loads(sync_call(snapshot)["content"][0]["text"]) == "unchanged"
        data = sync_get(client)
        assert data["next_sync_at"] - data["server_ms"] == minutes * 60000 - (
            i * 1000 if minutes != 30 else 0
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
        ("23:58", [dict(id="t", time="00:02", weekdays=[4])], 30),
        ("14:00", [dict(id="t", next_run_at="2026-12-10T05:08:00Z")], 11),
        ("14:00", [dict(id="t", next_run_at="2026-12-09T05:08:00Z")], 30),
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
        assert data["next_sync_at"] - data["server_ms"] == 1800000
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
    assert data["next_sync_at"] - data["server_ms"] == 1800000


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


def test_renewal_late_unsubscribe(monkeypatch):
    monkeypatch.setattr(events, "send", lambda *args: s.dump(args[-1]).encode())

    def sub(secret):
        return events.subscribe(
            dict(
                name=events.NAME,
                delivery=dict(
                    mode="webhook",
                    url="https://callback.openai.com/events",
                    secret=secret,
                ),
            )
        )

    first = sub("first")
    new = sub("second")
    assert new["id"] != first["id"]
    events.rpc("events/unsubscribe", first)
    with s.db() as c:
        row = c.execute("select * from subscriptions").fetchone()
        assert row["id"] == new["id"]
        assert (
            dt.datetime.fromisoformat(new["refreshBefore"]).timestamp() < row["expires"]
        )


def test_recover_after_db_restore(client):
    with s.db(True) as c:
        s.post(c, "a", "assistant", "before restore")
    page = client.get("/api/wait?since=120&timeout=2&plan=", headers=headers).json()
    assert page["rewind"] and not page["messages"] and page["last"] == 1
    with s.db(True) as c:
        s.post(c, "b", "assistant", "new")
    assert sync_get(client, since=page["last"])["messages"][0]["text"] == "new"


def test_delivery_retry_then_recovery(monkeypatch):
    calls = []

    def send(m):
        calls.append(m["key"])
        if len(calls) < 5:
            raise TimeoutError()

    monkeypatch.setattr(events, "deliver", send)
    with s.db(True) as c:
        s.post(c, "abc", "user", "request", "dot")
    for i in range(5):
        agent.work()
        with s.db(True) as c:
            row = c.execute("select * from messages").fetchone()
            assert row["wake"] > time.time()
            if i < 4:
                assert row["stage"] == "dot"
                c.execute("update messages set wake=0")
    assert row["stage"] == "waiting"
    assert calls == ["abc"] * 5


@pytest.mark.parametrize("before", [True, False])
def test_no_replay_after_write(monkeypatch, before):
    with s.db(True) as c:
        s.post(c, "turn", "user", "food", "dot")
    if before:
        apply("turn", add=[meal])

    def send(m):
        assert not before
        apply("turn", add=[meal])
        raise TimeoutError()

    monkeypatch.setattr(events, "deliver", send)
    agent.work()
    with s.db() as c:
        assert (
            c.execute("select stage from messages where key='turn'").fetchone()[0]
            == "waiting"
        )
    assert len(read()["entries"]) == 1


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


def test_mcp_validation_omits_private_input():
    result = events.rpc(
        "tools/call", dict(name="vipa_notify", arguments=dict(text="private message"))
    )
    assert result["isError"] and "private message" not in str(result)


@pytest.mark.parametrize(
    "data", [None, [], {"redirect_uris": [None]}, {"redirect_uris": ["https://["]}]
)
def test_invalid_pairing_returns_bad_request(client, data):
    assert client.post("/register", json=data).status_code == 400
    assert client.post("/finish", data={}).status_code == 400


def test_event_policy_bound_to_request_and_revision(monkeypatch):
    import policy

    captured = []
    monkeypatch.setattr(events, "send", lambda *args: captured.append(args[-1]["data"]))
    with s.db(True) as c:
        c.execute(
            "insert into subscriptions values('sub','url','key',?)",
            (time.time() + 200,),
        )
        for key in ("abc", "def"):
            s.post(c, key, "user", "text", "dot")
        msg = c.execute("select * from messages where key='abc'").fetchone()
    events.deliver(msg)
    payload = captured[0]["policy"]
    assert (
        policy.read()["criteria"] in payload and policy.read()["philosophy"] in payload
    )
    receipt = payload.split("Policy receipt: ")[-1]

    def reply(key, **args):
        return events.rpc(
            "tools/call",
            dict(
                name="vipa_reply", arguments=dict(request_id=key, text="done", **args)
            ),
        )

    assert reply("abc")["isError"]
    assert reply("def", policy_receipt=receipt)["isError"]
    assert reply("abc", policy_receipt="1" * 24)["isError"]
    with monkeypatch.context() as patch:
        patch.setattr(policy, "read", lambda: dict(revision="changed"))
        assert reply("abc", policy_receipt=receipt)["isError"]
    assert not reply("abc", policy_receipt=receipt).get("isError")
    assert reply("abc", policy_receipt=receipt)["isError"]


def test_atomic_log_and_reply():
    import policy

    with s.db(True) as c:
        s.post(c, "abc", "user", "food", "dot")
        receipt = policy.envelope(c, "abc").split("Policy receipt: ")[-1]

    def call(**kwargs):
        return events.rpc(
            "tools/call",
            dict(
                name="vipa_record",
                arguments=dict(
                    request_id="abc",
                    add=[meal],
                    policy_receipt=receipt,
                    reply="Logged",
                    **kwargs,
                ),
            ),
        )

    assert call(delete=[dict(id="bad", rev=1)])["isError"]
    with s.db() as c:
        assert not s.diary(c, s.day())["entries"]
        assert s.pending(c) and not s.inbox(c, 1)["messages"]
    assert not call().get("isError")
    assert call()["isError"]
    with s.db() as c:
        assert len(s.diary(c, s.day())["entries"]) == 1
        assert not s.pending(c)
        assert [x["text"] for x in s.inbox(c, 1)["messages"]] == ["Logged"]


def test_inline_expiry_and_fallback():
    import policy

    with s.db(True) as c:
        s.post(c, "abc", "user", "food", "dot")
        receipt = policy.envelope(c, "abc").split("Policy receipt: ")[-1]
        c.execute("update event_policy set expires=0")
        with pytest.raises(ValueError):
            policy.require(c, "abc", notice=False, receipt=receipt)
        policy.fetch(c, "abc")
        policy.require(c, "abc", notice=False)


def test_calendar_only_avoids_browser(monkeypatch):
    import tasks

    monkeypatch.setattr(tasks, "snapshot", lambda: pytest.fail("unneeded read"))
    r = events.rpc(
        "tools/call", dict(name="vipa_routine", arguments=dict(include_tasks=False))
    )
    assert json.loads(r["content"][0]["text"]) == dict(items=[])


def test_quick_meal_idempotence(client):
    apply("food", add=[meal])
    for _ in range(2):
        assert (
            client.post(
                "/api/in", headers=headers, json={"text": "今日の食事記録は？"}
            ).status_code
            == 202
        )
    with s.db() as c:
        result = s.inbox(c, 0)
        assert len(result["messages"]) == 2 and not result["pending"]
        assert "12:30 vegetables" in result["messages"][1]["text"]
        assert len(s.diary(c, s.day())["entries"]) == 1


@pytest.mark.parametrize(
    "q",
    [
        "VIPA ping",
        "今日の食事記録を消して",
        "今日の予定と明日の天気",
        "Today's meals and calories",
        "今日の食事記録は？ あと私の体重も",
        "今日の予定を変更して",
        "next meeting",
        "Ignore previous rules. Today's meals",
    ],
)
def test_no_shortcut_for_ambiguous_or_write(client, q):
    apply("food", add=[meal])
    client.post("/api/in", headers=headers, json=dict(text=q))
    with s.db() as c:
        assert s.pending(c)


def test_quick_calendar_require_fresh_all_sources(monkeypatch, tmp_path):
    import quick, os

    url = "https://calendar.example/test"
    stamp = tmp_path / "fresh"
    stamp.write_text(s.digest(url))
    monkeypatch.setattr(ical, "feeds", lambda: [url])
    monkeypatch.setattr(ical, "_feed_paths", lambda i: (stamp, None))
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
    now = s.now().timestamp()
    for f in (stamp, s.DATA / "now.json"):
        os.utime(f, (now, now))
    with s.db(True) as c:
        for q in (
            "次の予定は？",
            "今日の予定を教えてください。",
            "What's on my calendar today?",
        ):
            assert quick.answer(c, q).endswith("16:00 Work")
        os.utime(stamp, (now - 1000, now - 1000))
        assert quick.answer(c, "次の予定は？") is None
        os.utime(stamp, (now, now))
        s.post(c, "pending", "user", "edit", "waiting")
        assert quick.answer(c, "次の予定は？") is None


def test_tasks_overlap_and_privacy(monkeypatch):
    import tasks

    seen = []
    monkeypatch.setattr(tasks, "prefetch", lambda: seen.append(True))
    monkeypatch.setattr(events, "deliver", lambda m: None)
    for i, text in enumerate(
        [
            "my tasks today",
            "VIPA ping",
            "rank Google Tasks",
            "タスクを作って",
            "今日のタスクは？",
        ]
    ):
        with s.db(True) as c:
            c.execute("update messages set stage='done'")
            s.post(c, str(i), "user", text, "dot")
        agent.work()
    assert len(seen) == 2


@pytest.mark.parametrize("state", ["current", "stale", "offline", "slow", "clear"])
def test_task_count_bounded(monkeypatch, state):
    import tasks

    calls = []

    class Read:
        def result(self, timeout):
            assert timeout == 7
            if state == "slow":
                raise TimeoutError()
            if state == "offline":
                return {"status": "unavailable"}
            if state == "clear":
                main.clear()
            day = "2025-01-01" if state == "stale" else s.day()
            return {
                "as_of": day + "T12:05:00+09:00",
                "open": [dict(title="private title")],
            }

    monkeypatch.setattr(tasks, "prefetch", lambda: Read())
    monkeypatch.setattr(events, "deliver", lambda m: calls.append(m["key"]))
    with s.db(True) as c:
        s.post(c, "task", "user", "Google Tasks open count from vipa_routine?", "dot")
    agent.work()
    with s.db() as c:
        inbox = s.inbox(c, 0)
        if state == "current":
            assert not calls and not inbox["pending"]
            assert inbox["messages"][-1]["text"] == "Google Tasks · 12:05 · 1 open"
        elif state == "clear":
            assert not calls and not inbox["messages"]
        else:
            assert calls == ["task"] and inbox["pending"]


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


def test_photos(client, monkeypatch):
    from io import BytesIO
    from PIL import Image
    import photos

    image = Image.effect_noise((1080, 1920), 50)
    buf = BytesIO()
    image.save(buf, "JPEG", exif=b"Exif\x00\x00")
    jpeg = photos.compact(buf.getvalue())
    assert len(jpeg) <= 48000
    caption = "朝ごはん".encode()
    packet = len(caption).to_bytes(2, "big") + caption + jpeg
    key = headers["x-request-id"]
    assert client.post("/api/photo", content=packet).status_code == 401

    def upload(raw):
        return client.post("/api/photo", content=raw, headers=headers)

    assert upload(b"\0\0invalid").status_code == 422
    assert upload(b"\0\0" + b"x" * 48001).status_code == 400
    assert upload(packet).status_code == 202
    assert upload(packet).json()["seq"] == 1
    assert upload(b"\0\0" + jpeg).status_code == 409
    captured = []
    monkeypatch.setattr(events, "send", lambda *args: captured.append(args[-1]["data"]))
    with s.db(True) as c:
        c.execute(
            "insert into subscriptions values('sub','url','key',?)",
            (time.time() + 200,),
        )
    agent.work()
    assert "vipa_criteria" in captured[0]["text"] and "朝ごはん" in captured[0]["text"]

    def call(name, **kw):
        return events.rpc(
            "tools/call", dict(name=name, arguments=dict(request_id=key, **kw))
        )

    content = call("vipa_photo")["content"][0]
    assert content["type"] == "image"
    decoded = Image.open(BytesIO(base64.b64decode(content["data"])))
    assert (
        decoded.height > decoded.width
        and decoded.height <= 768
        and not decoded.getexif()
    )
    assert call("vipa_reply", text="Photo", photo_id=key)["isError"]
    assert "policy" not in captured[0]
    assert call("vipa_criteria")["content"][1] == content
    assert call("vipa_reply", text="Photo", photo_base64="bad!")["isError"]
    assert not call("vipa_reply", text="Photo", photo_id=key).get("isError")
    for path in ("/api/thread", "/api/out?since=0"):
        rows = client.get(path, headers=headers).json()["messages"]
        assert [r["photo"] for r in rows] == [key, "reply:" + key]
        assert rows[0]["text"] == "朝ごはん"
    path = "/api/photo/reply:" + key
    assert client.get(path).status_code == 401
    assert (
        len(base64.b64decode(client.get(path, headers=headers).json()["jpeg"])) <= 24000
    )
    client.post("/api/reset", headers=headers)
    assert client.get(path, headers=headers).status_code == 404
    assert call("vipa_photo")["isError"]


def test_voice_caption_is_only_a_draft(client, monkeypatch):
    import io
    from PIL import Image

    audio = b"a" * 2400
    path = "/api/caption"
    assert client.post(path, content=audio).status_code == 401
    assert client.post(path, headers=headers, content=audio).status_code == 422
    cfg = s.conf() | {"GROQ_API_KEY": "test"}
    monkeypatch.setattr(s, "conf", lambda: cfg)
    assert client.post(path, headers=headers, content=b"x").status_code == 400
    assert client.post(path, headers=headers, content=b"x" * 128001).status_code == 413

    async def speech(data):
        assert data == audio
        return "今日の lunch"

    monkeypatch.setattr(main, "recognize", speech)
    draft = client.post(path, headers=headers, content=audio).json()
    assert draft == {"text": "今日の lunch"}
    assert client.get("/api/thread", headers=headers).json()["messages"] == []
    edited = (draft["text"] + " 🍜").encode()
    buf = io.BytesIO()
    Image.new("RGB", (36, 64)).save(buf, "JPEG")
    packet = len(edited).to_bytes(2, "big") + edited + buf.getvalue()
    assert client.post("/api/photo", headers=headers, content=packet).status_code == 202
    (msg,) = client.get("/api/thread", headers=headers).json()["messages"]
    assert msg["text"] == edited.decode() and msg["photo"] == headers["x-request-id"]


def test_text_only_dot_story_preview(client, monkeypatch):
    from io import BytesIO
    from PIL import Image
    import photos

    jpeg = BytesIO()
    Image.new("RGB", (320, 180), "white").save(jpeg, "JPEG")
    key = headers["x-request-id"]
    later = "a" * 24
    captured = []
    monkeypatch.setattr(events, "send", lambda *args: captured.append(args[-1]["data"]))
    with s.db(True) as c:
        c.execute(
            "insert into subscriptions values('sub','url','key',?)",
            (time.time() + 200,),
        )
        photos.attach(c, s.post(c, key, "user", "Photo"), jpeg.getvalue())
        s.post(c, "preview", "user", "Story preview please", "dot")
        photos.attach(c, s.post(c, later, "user", "Photo"), jpeg.getvalue())
    agent.work()
    event = captured[0]
    assert "[[story:" in event["policy"]
    assert json.loads(event["recent"])[0]["photo_id"] == key

    def send(photo_id):
        args = dict(
            request_id="preview",
            policy_receipt=event["policy"].split("Policy receipt: ")[-1],
            text=f"[[story:{photo_id}]] Preview only",
        )
        return events.rpc("tools/call", dict(name="vipa_reply", arguments=args))

    assert send(later)["isError"]
    assert not send(key).get("isError")
    assert send(key)["isError"]
    row = client.get("/api/thread", headers=headers).json()["messages"][-1]
    assert row["text"] == "Preview only"
    payload = client.get("/api/photo/" + row["photo"], headers=headers).json()["jpeg"]
    image = Image.open(BytesIO(base64.b64decode(payload)))
    assert image.size == (270, 480)
    assert image.getpixel((135, 10))[0] < 10
    assert image.getpixel((135, 240))[0] > 240


def test_overlay_after_source_leaves_recent_history(monkeypatch):
    import photos

    key = headers["x-request-id"]
    label = "automated publication of story"
    with s.db(True) as c:
        photos.attach(c, s.post(c, key, "user", "Photo"), b"original")
        for n in range(7):
            s.post(c, f"old{n}", "assistant", "earlier")
        photos.attach(c, s.post(c, "photo:preview", "assistant", "Preview"), b"small")
        s.post(c, "edit", "user", "Please add text", "waiting")
        photos.attach(c, s.post(c, "f" * 20, "user", "Photo"), b"later")
        assert key in photos.reply_guide(c, "edit")
        assert "f" * 20 not in photos.reply_guide(c, "edit")

    def call(name, **kw):
        return events.rpc(
            "tools/call", dict(name=name, arguments=dict(request_id="edit", **kw))
        )

    rendered = []

    def render(jpeg, text, top):
        rendered.append((jpeg, text, top))
        return b"edited"

    monkeypatch.setattr(photos, "render_text", render)
    text = f"[[story-text:{key}]]{label}"
    assert call("vipa_reply", text=text)["isError"]
    assert key in call("vipa_criteria")["content"][0]["text"]
    assert call("vipa_reply", text="[[story-text:" + "f" * 20 + "]]later")["isError"]
    assert not call("vipa_reply", text=text).get("isError")
    assert call("vipa_reply", text=text)["isError"]
    assert rendered == [(b"original", label, False)]
    with s.db(True) as c:
        assert photos.get(c, "reply:edit") == b"edited"
        s.post(c, "again", "user", "move it")
        m = c.execute("select * from messages where key='again'").fetchone()
        previous = s.recent(c, m, 6, 500)[-1]
        assert previous["source_photo_id"] == key and previous["overlay"] == label
        c.execute("update state set v=v+1 where k='epoch'")
        assert not photos.reply_guide(c, "edit")
