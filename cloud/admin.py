"""Owner-only Cloudflare operations. Keep tokens and private content off stdout."""

import argparse
import base64
import getpass
import hashlib
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path


WORKER_ORIGIN = re.compile(r"https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev")
ROOT = Path(__file__).resolve().parent.parent
HOME = Path(os.environ.get("VIPA_HOME", Path.home() / ".vipa")).expanduser().resolve()
CLOUD = HOME / "cloud"
# Only explicitly listed columns, state and files can leave the Mac.
TRANSFER = json.loads((ROOT / "cloud/src/transfer.json").read_text())
LAYOUT = TRANSFER["tables"]


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def encode(obj):
    return json.dumps(
        obj, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    ).encode()


def read(path):
    return json.loads(path.read_bytes())


def save(path, payload):
    with path.open("xb") as f:
        f.write(payload)
        f.flush()
        os.fsync(f.fileno())


def init(origin):
    require(
        WORKER_ORIGIN.fullmatch(origin),
        "Use a workers.dev HTTPS origin.",
    )
    old = read(HOME / "settings.json")

    def items(key):
        return json.dumps(re.split(r"[\s,]+", old[key].strip()) if old.get(key) else [])

    config = {
        "ORIGIN": origin,
        "OWNER_TOKEN": secrets.token_urlsafe(48),
        "PHONE_TOKEN": secrets.token_urlsafe(48),
        "ICS_URLS": items("VIPA_ICS_URLS"),
        "ICS_NAMES": items("VIPA_ICS_NAMES"),
        "LANGUAGE": old.get("language", "auto"),
    }
    if old.get("GROQ_API_KEY"):
        config["GROQ_API_KEY"] = old["GROQ_API_KEY"]
    save(CLOUD / "secrets.json", encode(config))


def backup():
    dest = HOME / "backups"
    dest.mkdir(exist_ok=True)
    out = Path(
        tempfile.mkdtemp(prefix=time.strftime("pre-cloud-%Y%m%d-%H%M%S-"), dir=dest)
    )
    source = HOME / "data"
    with (
        sqlite3.connect((source / "life.sqlite").as_uri() + "?mode=ro", uri=True) as db,
        sqlite3.connect(out / "life.sqlite") as copy,
    ):
        db.backup(copy)
        require(
            copy.execute("pragma quick_check").fetchall() == [("ok",)],
            "Database check failed.",
        )
    for src in [
        HOME / "settings.json",
        *source.glob("*.json"),
        *source.glob("ical*.ics"),
        *source.glob("ical*.stamp"),
    ]:
        save(out / src.name, src.read_bytes())
    print("Verified private backup", out)
    return out


def snapshot(folder):
    with sqlite3.connect(
        (folder / "life.sqlite").as_uri() + "?mode=ro", uri=True
    ) as db:
        db.execute("begin")
        state = {
            k: json.loads(v)
            for k, v in db.execute("select k,v from state")
            if k in TRANSFER["state"]
        }
        result = {"version": TRANSFER["version"], "state": state}
        for key, name in TRANSFER["files"].items():
            if (folder / name).exists():
                state[key] = read(folder / name)
        require("routine" in state and "epoch" in state, "Missing schedule or epoch.")
        for table, columns in LAYOUT.items():
            if table == "cleared":
                result[table] = []
                if db.execute("select 1 from sqlite_master where type='table' and name='cleared'").fetchone():
                    result[table].extend(map(list, db.execute("select token,seq from cleared order by rowid")))
                for key, seq in db.execute("select key,seq from messages where epoch<?", (state["epoch"],)):
                    result[table].append([hashlib.sha256(key.encode()).hexdigest(), seq])
                continue
            sql = f"select {columns} from {table}"
            args = ()
            if table in ("messages", "photos", "photo_sources"):
                sql += " where seq in (select seq from messages where epoch=?)"
                args = (state["epoch"],)
            rows = db.execute(sql + " order by rowid", args)
            result[table] = [
                [
                    base64.b64encode(v).decode() if isinstance(v, bytes) else v
                    for v in row
                ]
                for row in rows
            ]
    require(
        all(m[6] in ("closed", "done") for m in result["messages"]),
        "Finish pending messages first.",
    )
    return result


class Admin:
    def __init__(self, local):
        import httpx

        self.config = cfg = read(CLOUD / ("local.json" if local else "secrets.json"))
        require(
            cfg["ORIGIN"] == "http://127.0.0.1:8796"
            if local
            else WORKER_ORIGIN.fullmatch(cfg["ORIGIN"]),
            "Unexpected worker origin.",
        )
        self.http = httpx.Client(
            base_url=cfg["ORIGIN"],
            headers={"User-Agent": "VIPA-Admin/3.0"},
            timeout=45,
            follow_redirects=False,
            trust_env=False,
        )

    def call(self, path, body=None, **headers):
        import httpx

        admin = path.startswith("/owner/")
        key = self.config["OWNER_TOKEN" if admin else "PHONE_TOKEN"]
        try:
            r = self.http.request(
                "GET" if body is None else "POST",
                path,
                content=body,
                headers={"Authorization": "Bearer " + key, **headers},
            )
        except httpx.HTTPError:
            raise SystemExit("Request failed. Check status before retrying.") from None
        require(
            r.is_success,
            f"{path} returned HTTP {r.status_code}. Check status before retrying.",
        )
        return r.content if path == "/owner/export-photo" else r.json()

    def owner(self, command, body=b"", **headers):
        return self.call("/owner/" + command, body, **headers)

    def verify(self, expected):
        actual = self.owner("export")
        # The Worker downloads its own calendar cache.
        actual["state"].pop("calendar", None)
        require(
            actual == expected, "The source and target differ. Keep the worker offline."
        )
        print("Matched all rows and settings", {k: len(actual[k]) for k in LAYOUT})

    def migrate(self):
        require(not self.owner("status")["installed"], "Already installed. Use verify.")
        folder = backup()
        source = snapshot(folder)
        payload = encode(source)
        save(folder / "import.json", payload)
        digest = hashlib.sha256(payload).hexdigest()
        self.owner("import", payload, **{"X-Vipa-Digest": digest})
        self.verify(source)
        self.verify(snapshot(HOME / "data"))

    def pair(self, apk=None):
        install = [ROOT / "app/install.sh"]
        if apk is not None:
            require(apk.is_file(), "APK not found.")
            install.append(apk.resolve())
        status = self.owner("status")
        require(
            status["active"] and status["subscribed"], "Service or inbox unavailable."
        )
        require(self.call("/api/health")["ok"], "Phone token check failed.")
        with tempfile.TemporaryDirectory(dir=CLOUD) as tmp:
            folder = Path(tmp)
            (folder / "env").symlink_to(HOME / "env", target_is_directory=True)
            save(
                folder / "settings.json",
                encode(
                    {"url": self.config["ORIGIN"], "phone": self.config["PHONE_TOKEN"]}
                ),
            )
            subprocess.run(install, env={**os.environ, "VIPA_HOME": tmp}, check=True)

        (CLOUD / "paired").touch(mode=0o600)

    def check(self):
        state = self.owner("status")
        require(self.call("/api/health")["ok"], "Phone authentication failed.")
        print("VIPA Cloud", state)
        require(
            state["installed"] and state["active"] and state["subscribed"],
            "Check the VIPA Cloud Inbox event subscription and activation.",
        )

    def ping(self):
        key = "probe-" + secrets.token_hex(16)
        receipt = self.call(
            "/api/in", encode({"text": "VIPA ping"}), **{"X-Request-Id": key}
        )
        seq = receipt["seq"]
        start = time.monotonic()
        print("Probe accepted. Waiting for the matching reply.", flush=True)
        while time.monotonic() - start < 310:
            result = self.call(f"/api/wait?since={seq}&timeout=15")
            if result["messages"] or result.get("pending") is None:
                # Confirm by key, even when an alarm arrived during the probe.
                row = next(
                    (
                        m
                        for m in self.owner("export")["messages"]
                        if m[1] == "reply:" + key
                    ),
                    None,
                )
                if row:
                    require(row[4].strip() == "VIPA pong", "Unexpected reply.")
                    print(
                        "VIPA pong confirmed in %.1f seconds."
                        % (time.monotonic() - start)
                    )
                    return
                if result.get("pending") is None:
                    break
                seq = result["last"]
        raise SystemExit("No matching reply. Check Scheduled before retrying.")


def arguments():
    parser = argparse.ArgumentParser(prog="./vipa cloud", description=__doc__)
    parser.add_argument(
        "--local", action="store_true", help="Use local.json and local Wrangler"
    )
    commands = parser.add_subparsers(dest="command", required=True, metavar="COMMAND")
    for name, description in {
        "status": "Inspect installation and sync state",
        "check": "Check phone access and the active inbox",
        "backup": "Back up the local Mac service",
        "migrate": "Import and verify a frozen Mac database",
        "verify": "Compare a fresh import with the frozen source",
        "refresh": "Refresh calendar feeds",
        "start": "Verify and activate the new installation",
        "stop": "Pause the cloud backend",
        "resume": "Restart an installed backend",
        "approve": "Approve the plugin at a hidden prompt",
        "tasks-open": "Open a ten-minute Google Tasks pairing window",
        "tasks-approve": "Approve the private Google script",
        "tasks-revoke": "Remove Google Tasks pairing and cached tasks",
        "export": "Save a private cloud snapshot",
        "ping": "Send a test message through the inbox",
    }.items():
        commands.add_parser(name, help=description)
    pair = commands.add_parser("pair", help="Install and pair the USB handset")
    pair.add_argument(
        "apk", type=Path, nargs="?", help="Use a local build instead of app/vipa.apk"
    )
    init = commands.add_parser(
        "init", help="Create private secrets for a workers.dev origin"
    )
    init.add_argument("origin")
    photo = commands.add_parser("photo", help="Send a picture to the phone")
    photo.add_argument("file", type=Path)
    photo.add_argument("caption", nargs="?", default="")
    export = commands.add_parser(
        "export-photo", help="Save a photo without overwriting"
    )
    export.add_argument("photo_id")
    export.add_argument("file", type=Path)
    routine = commands.add_parser(
        "routine", help="Save a private copy of the live daily plan and quiet hours"
    )
    routine.add_argument(
        "--apply",
        type=Path,
        metavar="FILE",
        help="Apply an edited copy to the active worker",
    )
    review = commands.add_parser("reviews", help="Inspect or update review settings")
    sys.path.insert(0, str(ROOT / "server"))
    import review_cli

    review_cli.add_options(review)
    args = parser.parse_args()
    if args.command == "reviews" and args.link_check:
        args.link_check = review_cli.linked_ids(args, {})
    return args


def main():
    opts = arguments()
    cmd = opts.command
    os.umask(0o077)
    CLOUD.mkdir(parents=True, exist_ok=True)
    if cmd == "init":
        return init(opts.origin)
    if cmd == "backup":
        return backup()
    service = Admin(opts.local)
    if cmd == "reviews":
        payload = {}
        if opts.enable or opts.disable:
            payload["enabled"] = opts.enable
        if opts.link:
            payload["ids"] = opts.link
        if opts.link_check:
            payload["links"] = opts.link_check
        require(not payload or not opts.local, "Local development has no live timers.")
        print(service.owner("reviews", encode(payload)))
    elif cmd == "check":
        service.check()
    elif cmd == "migrate":
        service.migrate()
    elif cmd in ("verify", "start"):
        if cmd == "verify" or not service.owner("status")["active"]:
            service.verify(snapshot(HOME / "data"))
        if cmd == "start":
            print(service.owner("start"))
    elif cmd == "resume":
        print(service.owner("start"))
    elif cmd == "tasks-approve":
        print(
            service.owner(
                cmd,
                getpass.getpass("Code from your own Apps Script execution log: ")
                .strip()
                .encode(),
            )
        )
    elif cmd == "approve":
        service.owner(
            cmd, getpass.getpass("Code on your VIPA Cloud page: ").strip().encode()
        )
        print("Choose Continue on the same page within two minutes.")
    elif cmd == "ping":
        service.ping()
    elif cmd == "pair":
        require(not opts.local, "Use HTTPS on the phone.")
        service.pair(opts.apk)
    elif cmd == "routine":
        if opts.apply:
            data = read(opts.apply)
            require(
                isinstance(data, dict)
                and set(data) == {"revision", "items", "quiet_hours"},
                "Use a copy saved by ./vipa cloud routine.",
            )
            print("Updated routine", service.owner(cmd, encode(data)))
        else:
            data = service.owner(cmd, b"{}")
            path = CLOUD / f"routine-{time.time_ns()}.json"
            save(path, json.dumps(data, ensure_ascii=False, indent=2).encode())
            print("Saved private routine", path)
    elif cmd == "export":
        path = CLOUD / time.strftime("export-%Y%m%d-%H%M%S.json")
        save(path, encode(service.owner(cmd)))
        print("Saved private export", path)
    elif cmd == "export-photo":
        save(opts.file, service.owner(cmd, opts.photo_id.encode()))
    elif cmd == "photo":
        sys.path.insert(0, str(ROOT / "server"))
        from photos import compact

        data = compact(opts.file.read_bytes(), 480, 24000)
        print(
            service.owner(
                cmd,
                encode(
                    {
                        "caption": opts.caption,
                        "jpeg": base64.b64encode(data).decode(),
                    }
                ),
            )
        )
    else:
        print(service.owner(cmd))


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        KeyError,
        ValueError,
        sqlite3.Error,
        subprocess.CalledProcessError,
    ) as exc:
        raise SystemExit(
            f"{type(exc).__name__}. Check your private files and service status."
        ) from None
