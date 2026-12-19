import asyncio
import hmac
import os
import re
import threading
import time
from contextlib import asynccontextmanager

import actions as a
import agent
import checkins
import uploads
import photos
from starlette.middleware.gzip import GZipMiddleware
import auth
import events
import httpx
import ical
import store as s
import sync
import quick
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse


def alarms():
    with s.db(True) as c:
        for row in c.execute(
            "select * from alarms where sent=0 and at<=?", (time.time(),)
        ).fetchall():
            s.post(c, "alarm:" + row["key"], "assistant", row["text"])
            c.execute("update alarms set sent=1 where key=?", (row["key"],))


def daily():
    t = s.now()
    if t.hour not in (7, 14, 19):
        return
    key = "daily:" + s.day() + ":" + str(t.hour)
    with s.db() as c:
        if c.execute("select 1 from messages where key=?", (key,)).fetchone():
            return
        missing = a.missing(c)
    if t.hour == 14:
        if not missing:
            return
        text = "What did you have for " + " and ".join(missing) + "?"
    elif t.hour == 19:
        text = "Did you drink alcohol today? How are you feeling?"
    else:
        parts = []
        try:
            coords = s.conf().get("location")
            if not coords:
                raise ValueError("no weather location")
            f = (
                httpx.get(
                    "https://api.open-meteo.com/v1/forecast",
                    params=dict(
                        latitude=coords[0],
                        longitude=coords[1],
                        daily="temperature_2m_max,precipitation_probability_max",
                        timezone="Asia/Tokyo",
                        forecast_days=1,
                    ),
                    timeout=10,
                )
                .raise_for_status()
                .json()["daily"]
            )
            parts.append(
                f"High of {round(f['temperature_2m_max'][0])}°C, chance of rain {f['precipitation_probability_max'][0]}%"
            )
        except Exception:
            print("weather unavailable", flush=True)
        parts += [
            e["at"] + " " + e["title"]
            for e in s.schedule(s.day())["items"]
            if e.get("cal")
        ]
        if not parts:
            return
        text = "\n".join(parts)
    with s.db(True) as c:
        if not c.execute("select 1 from messages where key=?", (key,)).fetchone():
            s.post(c, key, "assistant", text)


def repeat(stop, fn, seconds):
    while not stop.is_set():
        try:
            fn()
        except Exception as e:
            print(fn.__name__, type(e).__name__, flush=True)
        if fn is agent.work:
            s.changed.wait(seconds)
            s.changed.clear()
        else:
            stop.wait(seconds)


@asynccontextmanager
async def lifespan(app):
    s.init()
    stop = threading.Event()
    jobs = [(agent.work, 1), (uploads.expire, 3600), (alarms, 1)]
    if s.conf().get("active"):
        jobs.append((checkins.tick, 60))
        if ical.feeds():
            jobs.append((ical.main, 60))
        if not s.conf().get("dot_daily"):
            jobs.append((daily, 60))
    for fn, seconds in jobs:
        threading.Thread(target=repeat, args=(stop, fn, seconds), daemon=True).start()
    yield
    stop.set()
    s.changed.set()


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=512, compresslevel=4)
app.include_router(auth.router)
app.include_router(events.router)


@app.middleware("http")
async def guard(req: Request, call_next):
    if req.method == "POST":
        size = req.headers.get("content-length", "")
        if not size.isdecimal() or int(size) > (
            14000000 if req.url.path == "/api/voice" else 128000
        ):
            return JSONResponse({}, 413)
    if req.url.path.startswith("/api/"):
        expected = "Bearer " + s.conf()["phone"]
        if not hmac.compare_digest(
            req.headers.get("authorization", "").encode(), expected.encode()
        ):
            return JSONResponse({}, 401)
    if req.headers.get("origin") and req.headers.get("origin") != s.conf()["url"]:
        return JSONResponse({}, 403)
    res = await call_next(req)
    res.headers["Cache-Control"] = "no-store"
    return res


@app.get("/api/health")
def health():
    return dict(ok=True, stt=bool(s.conf().get("GROQ_API_KEY")), lan=[], version=2)


@app.get("/api/schedule")
def routine():
    return s.schedule(s.day())


@app.get("/api/day")
def body(date: s.dt.date | None = None):
    with s.db() as c:
        result = s.diary(c, str(date or s.day()))
        for entry in result["entries"]:
            entry.pop("fields", None)
        return result


@app.get("/api/thread")
def thread(before: int = 9223372036854775807, plan: str | None = None):
    with s.db() as c:
        rows = c.execute(
            "select seq,role,text,ts,key,photos.seq is not null as has_photo from messages left join photos using(seq) where epoch=? and seq<? order by seq desc limit 17",
            (s.epoch(c), min(before, 9223372036854775807)),
        ).fetchall()
        return dict(
            messages=[s.wire_message(r) for r in reversed(rows[:16])],
            more=len(rows) > 16,
            **(sync.bundle(c, plan) if plan is not None else {}),
            pending=s.pending(c),
        )


@app.get("/api/out")
@app.get("/api/wait")
async def wait(
    request: Request, since: int = 0, timeout: int = 0, plan: str | None = None
):
    until = time.monotonic() + min(timeout, 245)
    event = asyncio.Event()
    listener = (asyncio.get_running_loop(), event)
    with s.listener_lock:
        s.listeners.add(listener)
    try:
        while True:
            event.clear()
            with s.db() as c:
                res = s.inbox(c, max(since, 0))
                remaining = until - time.monotonic()
                if res["messages"] or res.get("rewind") or remaining <= 0:
                    if plan is not None:
                        res.update(sync.bundle(c, plan, res["messages"]))
                    return res
            if await request.is_disconnected():
                return res
            try:
                await asyncio.wait_for(event.wait(), min(remaining, 5))
            except asyncio.TimeoutError:
                pass
    finally:
        with s.listener_lock:
            s.listeners.discard(listener)


def submit(req, text):
    key = req.headers.get("x-request-id", "")
    if not re.fullmatch("[a-z0-9-]{16,64}", key) or not 0 < len(text.strip()) <= 8000:
        raise HTTPException(400)
    with s.db(True) as c:
        cfg = s.conf()
        answer = None
        if (
            cfg.get("quick_reads", True)
            and not c.execute("select 1 from messages where key=?", (key,)).fetchone()
        ):
            try:
                answer = quick.answer(c, text)
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                # An optional cache failure must never drop a phone message.
                pass
        try:
            seq = s.post(
                c, key, "user", text.strip(), "done" if answer else cfg["route"]
            )
            if answer:
                s.post(c, "reply:" + key, "assistant", answer)
        except ValueError:
            raise HTTPException(409)
    return dict(ok=True, seq=seq)


@app.post("/api/in", status_code=202)
def incoming(req: Request, body: dict):
    if not isinstance(body.get("text"), str):
        raise HTTPException(400)
    return submit(req, body["text"])


@app.post("/api/photo", status_code=202)
async def photo(req: Request):
    key = req.headers.get("x-request-id", "")
    raw = await req.body()
    # Two-byte big-endian UTF-8 caption length, caption, then JPEG.
    n = int.from_bytes(raw[:2], "big")
    if (
        not re.fullmatch("[a-z0-9-]{16,64}", key)
        or n > 4000
        or not 0 < len(raw) - 2 - n <= 48000
    ):
        raise HTTPException(400)
    try:
        caption = raw[2 : 2 + n].decode().strip() or "Photo"
        jpeg = await asyncio.to_thread(photos.compact, raw[2 + n :])
    except ValueError:
        raise HTTPException(422)
    with s.db(True) as c:
        old = c.execute(
            "select text,seq,jpeg from messages left join photos using(seq) where key=?",
            (key,),
        ).fetchone()
        if old:
            if old["text"] != caption or old["jpeg"] != jpeg:
                raise HTTPException(409)
            return dict(ok=True, seq=old["seq"])
        seq = s.post(c, key, "user", caption, s.conf()["route"])
        photos.attach(c, seq, jpeg)
    return dict(ok=True, seq=seq)


@app.get("/api/photo/{photo_id}")
def download(photo_id: str):
    with s.db() as c:
        try:
            jpeg = photos.get(c, photo_id)
        except ValueError:
            raise HTTPException(404)
    return dict(jpeg=photos.encoded(photos.compact(jpeg, 480, 24000)))


@app.post("/api/voice", status_code=202)
async def voice(req: Request):
    audio = await req.body()
    if not re.fullmatch("[a-z0-9-]{16,64}", req.headers.get("x-request-id", "")):
        raise HTTPException(400)
    if not s.conf().get("GROQ_API_KEY"):
        raise HTTPException(422, "voice disabled")
    key = req.headers["x-request-id"]
    with s.db() as c:
        old = c.execute(
            "select seq from messages where role='user' and key=?",
            (req.headers.get("x-request-id", ""),),
        ).fetchone()
        if old:
            return dict(ok=True, seq=old[0])
    if "x-upload-offset" in req.headers:
        try:
            offset = int(req.headers["x-upload-offset"])
            size = int(req.headers["x-upload-size"])
        except (KeyError, ValueError):
            raise HTTPException(400)
        audio = await asyncio.to_thread(uploads.append, key, offset, size, audio)
        if isinstance(audio, int):
            return JSONResponse(
                {"offset": audio}, headers={"X-Upload-Offset": str(audio)}
            )
    try:
        result = await transcribe(req, audio)
    except HTTPException as e:
        if e.status_code < 500:
            uploads.discard(key)
        raise
    uploads.discard(key)
    return result


def speech_options():
    options = dict(
        model="whisper-large-v3-turbo", temperature="0", response_format="verbose_json"
    )
    language = s.conf().get("language")
    if language and language != "auto":
        options["language"] = language
    else:
        # Alternate languages in the context so Whisper keeps code switches.
        options["prompt"] = (
            "こんにちは。 Hello, how are you? 今日はどうですか？ See you tomorrow."
        )
    return options


@app.post("/api/caption")
async def caption(req: Request):
    """Return an editable draft without submitting a chat message."""
    if not s.conf().get("GROQ_API_KEY"):
        raise HTTPException(422, "voice disabled")
    return {"text": await recognize(await req.body())}


async def transcribe(req, audio):
    return submit(req, await recognize(audio))


async def recognize(audio):
    if len(audio) < 1200:
        raise HTTPException(400)
    async with httpx.AsyncClient(timeout=90) as client:
        try:
            r = await client.post(
                "https://api.groq.com/openai/v1/audio/transcriptions",
                headers={"Authorization": "Bearer " + s.conf()["GROQ_API_KEY"]},
                data=speech_options(),
                files={"file": ("rec.m4a", audio, "audio/mp4")},
            )
            data = r.raise_for_status().json()
        except Exception:
            raise HTTPException(502, "transcription failed")
    text = data.get("text", "").strip()
    if (
        not text
        or re.fullmatch(r"[\W_]+|ご視聴ありがとうございました。?", text)
        or (
            data.get("segments")
            and all(x.get("no_speech_prob", 0) > 0.75 for x in data["segments"])
        )
    ):
        raise HTTPException(422, "unclear")
    return text


@app.post("/api/reset")
def clear():
    with s.db(True) as c:
        c.execute("update state set v=v+1 where k='epoch'")
        c.execute(
            "update messages set stage='closed' where stage in ('dot','waiting','codex')"
        )
    return dict(ok=True)


if __name__ == "__main__":
    import uvicorn

    os.umask(0o077)
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=8100,
        access_log=False,
        proxy_headers=False,
        timeout_graceful_shutdown=2,
    )
