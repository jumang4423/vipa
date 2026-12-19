"""OAuth, event delivery, request-scoped policy and MCP actions."""

import base64
import datetime as dt
import hashlib
import json
import time
from urllib.parse import parse_qs, urlsplit

import pytest

import agent
import auth
import events
import store as s
from testing import apply, meal, read, sync_get

pytestmark = pytest.mark.usefixtures("demo_home")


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
