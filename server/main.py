"""Authenticated phone API and entry point for the single-owner Mac service."""

import asyncio
import hmac
import os
import re
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.middleware.gzip import GZipMiddleware

import auth
import events
import photos
import quick
import store as s
import sync
import uploads
from jobs import alarms as alarms, lifespan
from speech import recognize, speech_options as speech_options

MAX_SEQUENCE = 2**63 - 1  # SQLite INTEGER
THREAD_PAGE_SIZE = 16
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=512, compresslevel=4)
app.include_router(auth.router)
app.include_router(events.router)


@app.middleware("http")
async def guard(req: Request, call_next):
    if req.method == "POST":
        size = req.headers.get("content-length", "")
        if not size.isdecimal() or int(size) > (
            uploads.MAX if req.url.path == "/api/voice" else 128000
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
    if req.method == "POST" and req.url.path in ("/api/in", "/api/photo", "/api/voice"):
        with s.db() as c:
            req.state.epoch = s.epoch(c)
            retired = s.cleared(c, req.headers.get("x-request-id", ""))
            if retired:
                if retired[0] < 1:
                    return JSONResponse({}, 409)
                return JSONResponse({"ok": True, "seq": retired[0]}, 202)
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
def thread(before: int = MAX_SEQUENCE, plan: str | None = None):
    with s.db() as c:
        rows = c.execute(
            """select seq,role,text,ts,key,photos.seq is not null as has_photo
            from messages left join photos using(seq)
            where epoch=? and seq<? order by seq desc limit ?""",
            (s.epoch(c), min(before, MAX_SEQUENCE), THREAD_PAGE_SIZE + 1),
        ).fetchall()
        return dict(
            messages=[s.wire_message(r) for r in reversed(rows[:THREAD_PAGE_SIZE])],
            more=len(rows) > THREAD_PAGE_SIZE,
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


def request_id(req: Request) -> str:
    """Each phone send keeps one idempotency key across upload retries."""
    key = req.headers.get("x-request-id", "")
    if not re.fullmatch("[a-z0-9-]{16,64}", key):
        raise HTTPException(400)
    return key


def submit(req, text):
    key = request_id(req)
    text = text.strip()
    if not 0 < len(text) <= 8000:
        raise HTTPException(400)
    with s.db(True) as c:
        if req.state.epoch != s.epoch(c):
            raise HTTPException(409)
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
            seq = s.post(c, key, "user", text, "done" if answer else cfg["route"])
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
    key = request_id(req)
    raw = await req.body()
    # Two-byte big-endian UTF-8 caption length, caption, then JPEG.
    n = int.from_bytes(raw[:2], "big")
    if n > 4000 or not 0 < len(raw) - 2 - n <= 48000:
        raise HTTPException(400)
    try:
        caption = raw[2 : 2 + n].decode().strip() or "Photo"
        jpeg = await asyncio.to_thread(photos.compact, raw[2 + n :])
    except ValueError:
        raise HTTPException(422)
    with s.db(True) as c:
        if req.state.epoch != s.epoch(c):
            raise HTTPException(409)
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
    key = request_id(req)
    audio = await req.body()
    if not s.conf().get("GROQ_API_KEY"):
        raise HTTPException(422, "voice disabled")
    with s.db() as c:
        if req.state.epoch != s.epoch(c):
            raise HTTPException(409)
        old = c.execute(
            "select seq from messages where role='user' and key=?",
            (key,),
        ).fetchone()
        if old:
            return dict(ok=True, seq=old[0])
    if "x-upload-offset" in req.headers:
        try:
            offset = int(req.headers["x-upload-offset"])
            size = int(req.headers["x-upload-size"])
        except (KeyError, ValueError):
            raise HTTPException(400)
        audio = await asyncio.to_thread(uploads.append, key, offset, size, audio, req.state.epoch)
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


@app.post("/api/caption")
async def caption(req: Request):
    """Return an editable draft without submitting a chat message."""
    if not s.conf().get("GROQ_API_KEY"):
        raise HTTPException(422, "voice disabled")
    return {"text": await recognize(await req.body())}


async def transcribe(req, audio):
    return submit(req, await recognize(audio))


@app.post("/api/reset")
def clear():
    with uploads.lock, s.db(True) as c:
        c.execute("update state set v=v+1 where k='epoch'")
        s.purge_cleared(c)
        for part in (s.ROOT / "uploads").glob("*.part"):
            if re.fullmatch(r"[a-f0-9]{64}", part.stem):
                c.execute("insert or ignore into cleared values(?,-1)", (part.stem,))
                part.unlink(missing_ok=True)
        c.posted = True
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
