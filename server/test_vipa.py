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
            ("morning", "Weather"),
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
    assert len(call.json()["result"]["tools"]) >= 6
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
    notice = dict(text="What did you have for lunch?", reason="meal_check", evidence="no meal")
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
