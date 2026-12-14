"""Inspect health without printing secrets, private URLs or conversation contents."""

import sys
import time

import httpx
import store as s
import sync


def bootstrap():
    cfg = s.conf()
    for _ in range(25):
        try:
            with httpx.Client(
                timeout=3, headers={"ngrok-skip-browser-warning": "1"}
            ) as client:
                for base in ["http://127.0.0.1:8100", cfg["url"]]:
                    meta = (
                        client.get(base + "/.well-known/oauth-protected-resource")
                        .raise_for_status()
                        .json()
                    )
                    if (
                        meta.get("resource") != cfg["url"] + "/mcp"
                        or client.get(base + "/api/day").status_code != 401
                    ):
                        raise ValueError("Wrong endpoint")
            print("Local service and protected tunnel ready.")
            if cfg["route"] == "dot":
                print("MCP URL:", cfg["url"] + "/mcp")
                print(
                    "Connect with OAuth, then follow server/DOT.md and run ./vipa check."
                )
            else:
                print("Codex route. Run ./vipa check.")
            return
        except (httpx.HTTPError, ValueError):
            time.sleep(1)
    raise SystemExit(
        "Startup check failed. Check ngrok domain, login and launchd logs. Resume with ./vipa setup."
    )


def check():
    cfg = s.conf()
    failures = []
    with s.db() as c:
        assert c.execute("pragma quick_check").fetchone()[0] == "ok"
        for table in ["diary", "sessions", "archive"]:
            print(table, c.execute(f"select count(*) from {table}").fetchone()[0])
        n = c.execute(
            "select count(*) from subscriptions where expires>?", (time.time(),)
        ).fetchone()[0]
        print("route", cfg["route"], "active subscriptions", n)
        if cfg["route"] == "dot":
            expiry = c.execute("select max(expires) from subscriptions").fetchone()[0]
            if expiry and 0 < expiry - time.time() < 43200:
                print("Inbox renewal overdue. Check Monitoring in Scheduled.")
            hint = sync.load()
            if hint and -60 <= (s.now() - hint.observed_at).total_seconds() < 7 * 86400:
                print(
                    "Dot timing cache",
                    len(hint.tasks),
                    "active, observed",
                    hint.observed_at.isoformat(),
                )
            else:
                print("Dot timing cache unavailable or stale. Using fallback sync.")
        if cfg["route"] == "dot" and not n:
            failures.append("subscription")
        print(
            "outstanding turns",
            c.execute(
                "select count(*) from messages where stage in ('dot','waiting','codex')"
            ).fetchone()[0],
        )
    for label, url in [("local", "http://127.0.0.1:8100"), ("tunnel", cfg["url"])]:
        try:
            with httpx.Client(base_url=url, timeout=10) as client:
                if client.get("/api/day").status_code != 401:
                    failures.append(label + " protection")
                r = client.get(
                    "/api/health",
                    headers={
                        "Authorization": "Bearer " + cfg["phone"],
                        "ngrok-skip-browser-warning": "1",
                    },
                )
                if not r.raise_for_status().json()["ok"]:
                    failures.append(label)
                else:
                    print(label, "ok")
        except (httpx.HTTPError, ValueError):
            failures.append(label)
    if failures:
        sys.exit("Check failed: " + ", ".join(failures))


if __name__ == "__main__":
    bootstrap() if sys.argv[1:] == ["--bootstrap"] else check()
