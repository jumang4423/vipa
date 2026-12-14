"""Read Google Tasks using the owner's already connected Playwright extension."""

from concurrent.futures import Future
import json
import os
import re
import subprocess
import tempfile
import threading
import time
from pathlib import Path

import store as s


def browser(js):
    env = os.environ.copy()
    if not env.get("PLAYWRIGHT_MCP_EXTENSION_TOKEN"):
        config = Path.home() / ".config/opencode/opencode.jsonc"
        match = re.search(
            r'"PLAYWRIGHT_MCP_EXTENSION_TOKEN"\s*:\s*"([^"]+)"', config.read_text()
        )
        if not match:
            raise ValueError("Playwright extension not configured")
        env["PLAYWRIGHT_MCP_EXTENSION_TOKEN"] = match[1]
    env.setdefault(
        "PLAYWRIGHT_MCP_EXECUTABLE_PATH",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    )
    with tempfile.TemporaryDirectory() as folder:

        def run(*args, timeout=25):
            r = subprocess.run(
                ["playwright", "cli", "-s=vipa-tasks", *args, "--raw"],
                env=env,
                cwd=folder,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            if r.returncode:
                raise ValueError("Playwright " + args[0] + " failed")
            return r.stdout

        try:
            run("attach", "--extension=chrome", "--idle-timeout=60000")
            return json.loads(run("run-code", js, timeout=40))
        finally:
            run("detach", timeout=10)


def read(owner):
    js = (s.HERE / "read_tasks.js").read_text().replace("__OWNER__", json.dumps(owner))
    rows = browser(js)
    if not isinstance(rows, list):
        raise ValueError("Invalid task list")
    return {"as_of": s.now().isoformat(timespec="seconds"), "open": rows}


_lock = threading.Lock()
_cache = None
_until = 0


def snapshot():
    """Cache successful reads briefly. Never serve yesterday's relative dates."""
    global _cache, _until
    owner = s.conf().get("tasks_account")
    if not owner:
        return None
    with _lock:
        key = (owner, s.day())
        if _cache and _cache[0] == key and time.monotonic() < _until:
            return _cache[1]
        try:
            result = read(owner)
            ttl = 300
        except (ValueError, OSError, subprocess.SubprocessError):
            print("Google Tasks unavailable", flush=True)
            result = {"status": "unavailable"}
            ttl = 60
        _cache = (key, result)
        _until = time.monotonic() + ttl
        return result


def prefetch():
    """Overlap an explicit Tasks read with Dot startup, sharing the normal cache."""
    if not s.conf().get("tasks_account"):
        return None
    result = Future()

    def run():
        try:
            result.set_result(snapshot())
        except Exception:
            result.set_result(None)

    threading.Thread(target=run, daemon=True, name="vipa-task-read").start()
    return result
