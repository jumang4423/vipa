"""Offline, repeatable import. Never call the legacy reader (it can rewrite old files)."""

import json
import os
import secrets
import shutil
import sqlite3
import sys
from pathlib import Path

import store as s
from dotenv import dotenv_values


def migrate(src):
    s.init()
    base = src / "vipa"
    plugin = src / "plugins/vipa"
    old = sqlite3.connect((src / "state.db").as_uri() + "?mode=ro", uri=True)
    old.execute("begin")
    sessions = list(
        old.execute("select id,started_at,ended_at from sessions where source='vipa'")
    )
    rows = list(
        old.execute(
            "select m.id,m.session_id,m.timestamp,m.role,m.content from messages m join sessions s on s.id=m.session_id where s.source='vipa' and m.role in ('user','assistant') and m.content is not null and m.content!=''"
        )
    )
    old.close()
    days = sorted((base / "days").glob("*.json"))
    if not days or not sessions:
        raise ValueError("empty legacy source")
    seen = set()
    with s.db(True) as c:
        for f in days + [
            plugin / "schedule.json",
            plugin / "criteria.md",
            plugin / "philosophy.md",
            src / "cron/jobs.json",
            base / "notified.json",
        ]:
            if not f.exists():
                continue
            body = f.read_text()
            key = str(f.relative_to(src))
            before = c.execute(
                "select sha from original where path=?", (key,)
            ).fetchone()
            if before and before[0] != s.digest(body) and f in days:
                raise ValueError(
                    f"legacy changed since import: {f.name}, reconcile before cutover"
                )
            c.execute(
                "insert or ignore into original values(?,?,?)",
                (key, body, s.digest(body)),
            )
            if f not in days:
                continue
            for i, e in enumerate(json.loads(body)["entries"]):
                if not e.get("id"):
                    e["id"] = "legacy-" + s.digest(f.stem + ":" + str(i))[:20]
                if e["id"] in seen:
                    raise ValueError("duplicate legacy id")
                seen.add(e["id"])
                c.execute(
                    "insert or ignore into diary(id,day,body) values(?,?,?)",
                    (e["id"], f.stem, s.dump(e)),
                )
                rec = c.execute("select * from diary where id=?", (e["id"],)).fetchone()
                if rec["day"] != f.stem or (
                    rec["rev"] == 1 and json.loads(rec["body"]) != e
                ):
                    raise ValueError("mismatch")
        c.executemany("insert or ignore into sessions values(?,?,?)", sessions)
        c.executemany("insert or ignore into archive values(?,?,?,?,?)", rows)
        if sorted(rows) != [
            tuple(x) for x in c.execute("select * from archive order by mid")
        ]:
            raise ValueError("archive mismatch")
    for f in [
        plugin / "schedule.json",
        base / "now.json",
        base / "notified.json",
        *base.glob("ical*.ics"),
    ]:
        if f.exists() and not (s.DATA / f.name).exists():
            shutil.copyfile(f, s.DATA / f.name)
    if json.loads((plugin / "schedule.json").read_text()) != json.loads(
        (s.DATA / "schedule.json").read_text()
    ):
        raise ValueError("routine mismatch")
    print(
        "verified days, entries, sessions, messages:",
        len(days),
        len(seen),
        len(sessions),
        len(rows),
    )


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) != 2 and not (s.ROOT / "settings.json").exists():
        raise SystemExit("Provide the ngrok HTTPS origin")
    for d in ["run", "backup"]:
        (s.ROOT / d).mkdir(mode=0o700, parents=True, exist_ok=True)
    src = Path.home() / ".hermes"
    migrate(src)
    cfg = s.ROOT / "settings.json"
    if not cfg.exists():
        v = dotenv_values(src / ".env", interpolate=False)
        keys = [
            "GROQ_API_KEY",
            "VIPA_ICS_URLS",
            "VIPA_ICS_URL",
            "VIPA_ICS_NAMES",
            "VIPA_ICS_MIN_INTERVAL",
        ]
        out = {k: v[k] for k in keys if v.get(k)}
        out.update(
            phone=secrets.token_urlsafe(40),
            url=sys.argv[1],
            codex=shutil.which("codex"),
            route="dot",
            dot_daily=True,
            active=False,
        )
        with cfg.open("x") as f:
            json.dump(out, f)
