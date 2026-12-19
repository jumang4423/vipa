"""Exercise the actual message path, without reading or printing unrelated messages."""

import time

import httpx
import store as s


def main():
    # A Mac diagnostic must not wake the owner during meditation or sleep.
    key = ("probe-" if s.quiet(s.now(), s.schedule(s.day(), [])) else "") + s.uid()
    cfg = s.conf()
    response = httpx.post(
        cfg["url"] + "/api/in",
        headers={
            "Authorization": "Bearer " + cfg["phone"],
            "X-Request-Id": key,
            "ngrok-skip-browser-warning": "1",
        },
        json={"text": "VIPA ping"},
        timeout=20,
    )
    if response.status_code != 202:
        raise SystemExit("VIPA ping not accepted. Run ./vipa check.")
    print("VIPA ping queued. Waiting for a matching reply…", flush=True)
    until = time.monotonic() + 310
    while time.monotonic() < until:
        with s.db() as c:
            row = c.execute("select stage from messages where key=?", (key,)).fetchone()
            if row and row[0] in ("closed", "done"):
                reply = c.execute(
                    "select text from messages where key=?", ("reply:" + key,)
                ).fetchone()
                if reply and reply[0].strip() == "VIPA pong":
                    print("VIPA pong received on the server. Confirm it on the phone.")
                    return
                raise SystemExit(
                    "No matching VIPA pong. Check the subscription and task instructions."
                )
        time.sleep(1)
    raise SystemExit(
        "Reply not confirmed. Check Scheduled and ./vipa check before retrying."
    )


if __name__ == "__main__":
    main()
