"""Private, temporary staging for interrupted phone recordings."""

import os
import threading
import time

from fastapi import HTTPException

import store as s

CHUNK = 65536
MAX = 14000000
lock = threading.Lock()


def path(key):
    return s.ROOT / "uploads" / (s.digest(key) + ".part")


def expire():
    with lock:
        for p in (s.ROOT / "uploads").glob("*.part"):
            if p.stat().st_mtime < time.time() - 86400:
                p.unlink(missing_ok=True)


def append(key, offset, size, data, epoch):
    if not (0 <= offset < size <= MAX and len(data) == min(CHUNK, size - offset)):
        raise HTTPException(400)
    p = path(key)
    with lock:
        with s.db() as c:
            if epoch != s.epoch(c):
                raise HTTPException(409)
        p.parent.mkdir(mode=0o700, exist_ok=True)
        with p.open("a+b") as f:
            have = f.tell()
            if offset > have:
                return have
            if offset < have:
                f.seek(offset)
                if f.read(len(data)) != data or have > size:
                    raise HTTPException(409)
            else:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
                have += len(data)
            if have < size:
                return have
            f.seek(0)
            return f.read()


def discard(key):
    with lock:
        path(key).unlink(missing_ok=True)
