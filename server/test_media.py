"""Voice uploads, editable captions, photos and previews."""

import base64
import json
import time

import httpx
import pytest

import agent
import events
import main
import store as s
from testing import headers

pytestmark = pytest.mark.usefixtures("demo_home")


def test_voice_and_caption_share_recognition_only_voice_posts(client, monkeypatch):
    config = s.conf() | {"GROQ_API_KEY": "synthetic"}
    monkeypatch.setattr(s, "conf", lambda: config)
    audio = b"a" * 1200

    async def transcribe(self, url, *, headers, data, files):
        assert data["model"] == "whisper-large-v3-turbo"
        assert files["file"] == ("rec.m4a", audio, "audio/mp4")
        return httpx.Response(
            200, json={"text": " 今日の lunch "}, request=httpx.Request("POST", url)
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", transcribe)
    draft = client.post("/api/caption", headers=headers, content=audio)
    assert draft.json() == {"text": "今日の lunch"}
    assert client.get("/api/thread", headers=headers).json()["messages"] == []
    sent = client.post("/api/voice", headers=headers, content=audio)
    assert sent.status_code == 202
    (message,) = client.get("/api/thread", headers=headers).json()["messages"]
    assert message["text"] == draft.json()["text"]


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

    with s.db() as c:
        uploads.append("old", 0, 70000, b"0" * uploads.CHUNK, s.epoch(c))
    os.utime(uploads.path("old"), (1, 1))
    uploads.expire()
    assert not uploads.path("old").exists()


@pytest.mark.parametrize("language", [None, "auto", "ja", "en"])
def test_voice_language(monkeypatch, language):
    monkeypatch.setattr(s, "conf", lambda: {"language": language} if language else {})
    assert main.speech_options().get("language") == (
        None if language in (None, "auto") else language
    )
    assert ("prompt" in main.speech_options()) == (language in (None, "auto"))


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
    assert upload(packet).json()["seq"] == 1
    with s.db() as c:
        for table in ("messages", "photos", "photo_sources"):
            assert c.execute(f"select count(*) from {table}").fetchone()[0] == 0


def test_upgrade_only_removes_previous_epochs():
    with s.db(True) as c:
        old = s.post(c, "old", "user", "past")
        c.execute("insert into photos values(?,?)", (old, b"old"))
        c.execute("update state set v=v+1 where k='epoch'")
        new = s.post(c, "now", "user", "current")
        c.execute("insert into photos values(?,?)", (new, b"current"))
    s.init()
    s.init()
    with s.db(True) as c:
        assert s.post(c, "old", "user", "past") == old
        assert [tuple(x) for x in c.execute("select seq,text from messages")] == [(new, "current")]
        assert [tuple(x) for x in c.execute("select * from photos")] == [(new, b"current")]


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
